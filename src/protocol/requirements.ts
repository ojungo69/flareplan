import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { parseDocument } from "yaml";
import * as z from "zod";
import { makeAction } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { buildCodeSnapshot } from "../collect/code/snapshot.ts";
import { loadModel, loadSettings } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId, KEY_RE, makeId } from "../core/ids.ts";
import { acquireLock } from "../core/lock.ts";
import { readFileCapped, rootModes, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import { CodeKey } from "../core/schema/common.ts";
import type { CodeSnapshot } from "../core/schema/code.ts";
import { RequirementInput } from "../core/schema/inputs.ts";
import { parseInput, readYaml } from "../core/schema/parse.ts";
import type { Requirement } from "../core/schema/records.ts";
import { isProjectCapability, loadCatalog } from "../discover/catalog.ts";
import { ATOMIC_CAPS } from "../rules/heuristic-support.ts";
import { factProduct } from "../discover/discover.ts";

const MAX_INPUT_BYTES = 256 * 1024;
type Semantics = RequirementInput["semantics"];

/** Not semantics fields: the agent confirms the capabilities (spec §10), the user the priority, both drafted by start. */
const CAPABILITIES = "Q-capabilities";
const PRIORITY = "Q-priority";
const PRIORITIES = ["must", "should", "could"];
type Drafted = "capabilities" | "priority";
// Beside the requirement, in the shared state root: every checkout of it sees what is still a guess. loadRequirements reads only *.yaml.
const guessFile = (key: string, field: Drafted) => `inputs/requirements/${key}.${field}.guess.json`;
// Where earlier versions of start kept a draft (per machine); still read, so such a draft is not shown as confirmed.
const legacyGuessFile = (key: string, field: Drafted) => `requirements/${key}.${field}.guess.json`;

export interface Question {
  key: string;
  field: keyof Semantics;
  /** Closed answers; without them `placeholder` says what to write. */
  options?: string[];
  placeholder?: string;
  /** The capabilities that make this question matter (spec §13.4: questions per capability). */
  capabilities: string[];
}

export const QUESTIONS: readonly Question[] = [
  { key: "slot-model", field: "slot_model", options: ["fixed", "arbitrary-overlap", "unknown"], capabilities: ["single-winner", "atomic-conditional-write"] },
  {
    key: "source-of-truth",
    field: "source_of_truth",
    options: ["d1", "durable-object", "kv", "r2", "external", "unknown"],
    capabilities: ["single-winner", "atomic-conditional-write", "strong-consistency", "multi-statement-transaction"],
  },
  { key: "external-writers", field: "external_writers", placeholder: "<comma-separated system names, or none>", capabilities: ["single-winner", "atomic-conditional-write", "strong-consistency"] },
  { key: "max-propagation-seconds", field: "max_propagation_seconds", placeholder: "<seconds, or none>", capabilities: ["key-value", "strong-consistency"] },
  { key: "no-message-loss", field: "no_message_loss", options: ["true", "false"], capabilities: ["async-messaging", "at-least-once-delivery", "dead-letter"] },
];

export const requirementFile = (key: string) => `inputs/requirements/${key}.yaml`;

/** One ask_user Action per unanswered question that the requirement's capabilities make relevant. */
export function requirementQuestions(req: Requirement): Action[] {
  return QUESTIONS.filter((q) => req.input.semantics[q.field] === undefined && q.capabilities.some((c) => req.input.capabilities.includes(c))).map((q) => askQuestion(req, q));
}

/** The ask_user Action for one question; `req answer` takes any question, whatever the requirement's capabilities. */
export function askQuestion(req: Requirement, q: Question): Action {
  return makeAction(`${req.id}:${q.key}`, {
    kind: "ask_user",
    actor: "user",
    blocking: [req.id],
    template: "requirement_semantics_missing",
    params: { requirement: req.id, field: q.field },
    argv: ["req", "answer", req.id, `Q-${q.key}`, "--value", q.options ? `<${q.options.join("|")}>` : q.placeholder!],
    ...(q.options ? { options: q.options } : {}),
    doneWhen: `requirement ${req.id} has semantics.${q.field}`,
  });
}

/** Asks the agent to confirm the capabilities start guessed, or to name them when nothing matched (spec §10). */
export function capabilitiesAction(req: Requirement, capabilities: readonly string[]): Action {
  return makeAction(`${req.id}:capabilities`, {
    kind: "fill_requirement",
    actor: "agent",
    blocking: [req.id],
    template: capabilities.length > 0 ? "requirement_capabilities_guessed" : "requirement_capabilities_missing",
    params: { requirement: req.id, capabilities: capabilities.join(",") },
    argv: ["req", "answer", req.id, CAPABILITIES, "--value", "<capability ids, comma-separated>"],
    // The catalog's IDs, so the agent can name them without first sending a wrong one.
    options: loadCatalog().capabilities.map((c) => c.id),
    doneWhen: `requirement ${req.id} lists capabilities the agent confirmed`,
  });
}

/** Asks the user to confirm the priority start drafted, or to change it (spec §13.4: must | should | could). */
function priorityAction(req: Requirement): Action {
  return makeAction(`${req.id}:priority`, {
    kind: "ask_user",
    actor: "user",
    blocking: [req.id],
    template: "requirement_priority_guessed",
    params: { requirement: req.id, priority: req.input.priority },
    argv: ["req", "answer", req.id, PRIORITY, "--value", `<${PRIORITIES.join("|")}>`],
    options: PRIORITIES,
    doneWhen: `requirement ${req.id} has a priority the user confirmed`,
  });
}

const MAX_LINK_OPTIONS = 25;
const LINK_READ_KINDS: ReadonlySet<string> = new Set(["kv.read-then-write", "d1.check-then-act", "kv.flag-read"]);
/**
 * The fact kinds a rule compares with THIS requirement through links.code, by the rules' own predicates
 * (kv-atomic-requirement and d1-check-then-act: an ATOMIC_CAPS capability; kv-flag-propagation: a numeric limit):
 * listed first, before patterns that may matter once the capabilities or semantics change.
 */
function judgedKinds(req: Requirement): ReadonlySet<string> {
  const kinds: string[] = [];
  if (req.input.capabilities.some((c) => ATOMIC_CAPS.has(c))) kinds.push("kv.read-then-write", "d1.check-then-act");
  // kv-flag-propagation judges a numeric limit; an unanswered Q-max-propagation-seconds is one that may become it.
  const max = req.input.semantics.max_propagation_seconds;
  if (typeof max === "number" || (max === undefined && QUESTIONS.find((q) => q.key === "max-propagation-seconds")!.capabilities.some((c) => req.input.capabilities.includes(c)))) kinds.push("kv.flag-read");
  return new Set(kinds);
}
/** `path#symbol` of a code key, without its `~n` suffix: the same place under another kind. */
const placeOf = (key: string) => key.slice(key.indexOf(":") + 1).replace(/~\d+$/, "");

/**
 * Asks the agent to link a requirement to the code it is about, so the rules that compare code with a requirement
 * run. null once all linked keys are in the snapshot. Candidates: facts of a product the capabilities point to (as claims
 * or as documented gaps: KV's tie to single-winner is a gap), else every fact but env.use. The judged kinds
 * (counted in params.judged) lead, followed by other patterns that rules read, then raw keys. A pattern hides raw
 * keys at the same place even before the requirement names its capabilities. Each tier is sorted before capping.
 * A scan that did not examine everything (or failed: code null) never says "none found" and never says a
 * linked key is gone: only a complete scan does. Nothing in a complete snapshot: says so and lists no key.
 */
export function linkCodeAction(req: Requirement, code: Pick<CodeSnapshot, "facts" | "scope" | "config"> | null): Action | null {
  const linked = req.input.links?.code ?? [];
  const known = code ? new Set(code.facts.map((f) => f.key)) : new Set<string>();
  const missingPositions = linked.flatMap((key, index) => known.has(key) ? [] : [index + 1]);
  const missing = missingPositions.length;
  if (linked.length > 0 && missing === 0) return null;
  const partial = code !== null && (code.config === null || code.scope.not_examined.length > 0);
  // Gone only when nothing was left unexamined: a note anywhere (a call into a helper, a renamed binding, the caller's file) can hide the key.
  const stale = missing > 0 && !partial;
  const base = { kind: "link_code" as const, actor: "agent" as const, blocking: [req.id], argv: ["req", "link", req.id, "--code", "<code key>"], doneWhen: `requirement ${req.id} links to the code it is about` };
  if (!code) return makeAction(`${req.id}:link-code`, { ...base, argv: ["inspect"], template: "requirement_unlinked_scan_failed", params: { requirement: req.id }, doneWhen: `Inspect can scan the code and the links in ${req.file} are verified against the snapshot.` });
  const products = new Set(
    loadCatalog()
      .products.filter((p) => [...p.capabilities, ...(p.gaps ?? [])].some((c) => req.input.capabilities.includes(c.capability)))
      .map((p) => p.id),
  );
  const judgedForReq = judgedKinds(req);
  const isProduct = (f: { kind: string }) => products.has(factProduct(f.kind) ?? "");
  const hasProduct = code.facts.some(isProduct);
  const pool = code.facts.filter((f) => hasProduct ? isProduct(f) || judgedForReq.has(f.kind) : f.kind !== "env.use");
  const rank = (f: { kind: string }) => (judgedForReq.has(f.kind) ? 0 : LINK_READ_KINDS.has(f.kind) ? 1 : 2);
  const patternPlaces = new Set(pool.filter((f) => rank(f) < 2).map((f) => placeOf(f.key)));
  const candidates = pool.filter((f) => rank(f) < 2 || !patternPlaces.has(placeOf(f.key)));
  candidates.sort((a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const keys = [...new Set(candidates.map((f) => f.key))];
  const judged = new Set(candidates.filter((f) => judgedForReq.has(f.kind)).map((f) => f.key)).size;
  const shown = keys.slice(0, MAX_LINK_OPTIONS);
  const template = stale ? "requirement_link_stale" : missing > 0 ? "requirement_link_unverified" : keys.length > 0 ? "requirement_unlinked" : partial ? "requirement_unlinked_partial_scan" : "requirement_unlinked_no_candidate";
  return makeAction(`${req.id}:link-code`, {
    ...base,
    template,
    params: { requirement: req.id, candidates: keys.length, judged, more: keys.length - shown.length, from: hasProduct ? "capability products" : "all code facts", scan: partial ? "partial" : "complete", ...(missing > 0 ? { missing, missing_link_positions: missingPositions.join(",") } : {}) },
    ...(stale ? { argv: ["inspect"], doneWhen: `Use inspect to find replacements, link them if applicable, and remove obsolete entries from links.code in ${req.file} with req unlink.` }
      : partial && (missing > 0 || keys.length === 0) ? { argv: ["inspect"], doneWhen: `Resolve the unexamined code reported by inspect and verify the links in ${req.file} against a complete scan.` }
      : keys.length === 0 ? { argv: ["inspect"], doneWhen: `Add or expose Worker code so inspect finds linkable facts for ${req.id}, then link ${req.id} to its code.` } : {}),
    ...(shown.length > 0 ? { options: shown } : {}),
  });
}

/**
 * The Action that removes linked keys a complete scan no longer finds (decision 14), next to linkCodeAction's request
 * to link their replacement. The keys come from the repository, so they fill the <code key> slot as options and are
 * never written into do.argv (decision 10). A partial or failed scan never calls a key gone, so it gives none.
 */
export function unlinkGoneAction(req: Requirement, code: Pick<CodeSnapshot, "facts" | "scope" | "config"> | null): Action | null {
  if (!code || code.config === null || code.scope.not_examined.length > 0) return null;
  const known = new Set(code.facts.map((f) => f.key));
  // Once each: a hand-edited links.code may repeat a key, and req unlink removes every copy.
  const gone = [...new Set(req.input.links?.code ?? [])].filter((key) => !known.has(key));
  if (gone.length === 0) return null;
  // Capped as linkCodeAction caps its candidates; the rest come up once the shown ones are unlinked.
  const shown = gone.slice(0, MAX_LINK_OPTIONS);
  // Seeded by the keys still gone: each unlink that removes one asks a new question, so next counts progress as no
  // stalled attempt; an unlink that leaves them all linked keeps the same Action and counts.
  return makeAction(`${req.id}:unlink-code:${JSON.stringify([...gone].sort((a, b) => (a < b ? -1 : 1)))}`, {
    kind: "link_code",
    actor: "agent",
    blocking: [req.id],
    template: "requirement_link_gone",
    params: { requirement: req.id, gone: gone.length, more: gone.length - shown.length },
    argv: ["req", "unlink", req.id, "--code", "<code key>"],
    options: shown,
    doneWhen: `links.code in ${req.file} lists only code keys the scan finds`,
  });
}

/**
 * Every question still open on a requirement: unanswered semantics, then start's drafts (the priority, the
 * capabilities) until they are confirmed. Every command that returns a requirement's questions should take them here.
 */
export async function openQuestions(root: StateRoot, req: Requirement, code?: Pick<CodeSnapshot, "facts" | "scope" | "config">, now = new Date().toISOString()): Promise<Action[]> {
  const out = requirementQuestions(req);
  if ((await prioritySource(root, req)) === "guessed") out.push(priorityAction(req));
  if ((await capabilitiesSource(root, req)) === "guessed") out.push(capabilitiesAction(req, req.input.capabilities));
  // Scan only the code when the caller has no model: an unrelated bad input must not turn an answer into an error.
  const snapshot = code ?? (await scanCode(root, now));
  const link = linkCodeAction(req, snapshot);
  if (link) out.push(link);
  const unlink = unlinkGoneAction(req, snapshot);
  if (unlink) out.push(unlink);
  return out;
}

async function scanCode(root: StateRoot, now: string): Promise<CodeSnapshot | null> {
  try {
    return await buildCodeSnapshot(root.repo, await loadSettings(root), now);
  } catch {
    return null;
  }
}

/** Shared marker persisted beside the requirement once confirmed, suppressing legacy private-dir fallback across checkouts. */
const CONFIRMED_MARKER = { confirmed: true } as const;

const isConfirmedMarker = (value: unknown): boolean =>
  value !== null && typeof value === "object" && !Array.isArray(value) && (value as { confirmed?: unknown }).confirmed === true;

/** start's drafts, kept beside the requirement and never in the file the agent edits. */
export async function writeGuess(root: StateRoot, key: string, field: Drafted, value: unknown): Promise<void> {
  await writeInput(root, guessFile(key, field), `${JSON.stringify(value)}\n`);
}

/** The draft of one field: undefined when there is none (never drafted, or confirmed), null when it cannot be read. */
async function readGuess(root: StateRoot, key: string, field: Drafted): Promise<unknown> {
  let text: string | undefined;
  let fromShared = false;
  for (const [base, rel, shared] of [[root.root, guessFile(key, field), true], [root.privateDir, legacyGuessFile(key, field), false]] as const) {
    try {
      text = await readFileCapped(await safePath(base, rel), 64 * 1024);
      fromShared = shared;
      break;
    } catch (e) {
      if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
    }
  }
  if (text === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (fromShared && isConfirmedMarker(parsed)) return undefined;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * "guessed" while the requirement lists no capabilities (discover then guesses from the text) or still exactly the ones
 * start guessed; "declared" once the agent edits the list or keeps it with req answer Q-capabilities. Every command
 * that reports capabilities_source should take it from here. The guess is kept beside the requirement, so every
 * checkout of the shared state root sees the same drafts.
 */
export async function capabilitiesSource(root: StateRoot, req: Requirement): Promise<"declared" | "guessed"> {
  if (req.input.capabilities.length === 0) return "guessed";
  const value = await readGuess(root, req.input.key, "capabilities");
  if (value === undefined) return "declared";
  const guess = z.array(z.string()).safeParse(value);
  // A record that cannot be read cannot show that the guess was replaced: it stays a guess until confirmed.
  if (!guess.success) return "guessed";
  const listed = new Set(req.input.capabilities);
  const guessed = new Set(guess.data);
  return guessed.size === listed.size && [...guessed].every((c) => listed.has(c)) ? "guessed" : "declared";
}

/** "guessed" while the priority is still the one start drafted (or its record cannot be read); "declared" once changed or confirmed. */
export async function prioritySource(root: StateRoot, req: Requirement): Promise<"declared" | "guessed"> {
  const value = await readGuess(root, req.input.key, "priority");
  return value === undefined || (typeof value === "string" && value !== req.input.priority) ? "declared" : "guessed";
}

function parseCapabilities(value: string): string[] {
  const known = loadCatalog().capabilities.map((c) => c.id);
  const list = [...new Set(value.split(",").map((s) => s.trim()).filter((s) => s !== ""))];
  const bad = list.find((c) => !known.includes(c) && !isProjectCapability(c));
  if (list.length === 0 || bad !== undefined) {
    const got = bad?.slice(0, 80) ?? "none";
    throw new FlareplanError("E_VALIDATION", { path: "--value", expected: "catalog IDs or project-prefixed capability IDs, comma-separated", got, allowed: known, did_you_mean: didYouMean(got, known) });
  }
  return list;
}

function parsePriority(value: string): string {
  const v = value.trim();
  if (!PRIORITIES.includes(v)) {
    throw new FlareplanError("E_VALIDATION", { path: "--value", expected: `one of ${PRIORITIES.join(", ")}`, got: v.slice(0, 80), allowed: PRIORITIES, did_you_mean: didYouMean(v, PRIORITIES) });
  }
  return v;
}

function parseAnswer(q: Question, value: string): Semantics[keyof Semantics] {
  const v = value.trim();
  const bad = (expected: string): never => {
    throw new FlareplanError("E_VALIDATION", { path: "--value", expected, got: v.slice(0, 80), ...(q.options ? { allowed: q.options, did_you_mean: didYouMean(v, q.options) } : {}) });
  };
  if (q.options) {
    if (!q.options.includes(v)) bad(`one of ${q.options.join(", ")}`);
    return q.field === "no_message_loss" ? v === "true" : (v as Semantics[keyof Semantics]);
  }
  const none = v === "" || v === "none" || v === "null";
  if (q.field === "external_writers") return none ? [] : v.split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (none) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) bad("a number of seconds, or none");
  return n;
}

async function knownRequirementIds(root: StateRoot): Promise<string[]> {
  const dir = await safePath(root.root, "inputs/requirements");
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".yaml") && KEY_RE.test(n.slice(0, -5))).map((n) => `REQ-${n.slice(0, -5)}`);
}

const EDIT_LOCK = "inputs/.edit.lock";
const LOCK_WAIT_MS = 5000;

/**
 * One input edit at a time in the state root. Requirement edits and scaffold creation share this lock, including
 * when two checkouts use the same state root.
 */
export async function withEditLock<T>(root: StateRoot, edit: () => Promise<T>): Promise<T> {
  const path = await safePath(root.root, EDIT_LOCK);
  await mkdir(dirname(path), { recursive: true, ...rootModes(root).dir });
  const release = await acquireLock(path, LOCK_WAIT_MS, EDIT_LOCK);
  try {
    return await edit();
  } finally {
    await release();
  }
}

/**
 * Writes one value into a requirement file through the YAML document, so comments and layout survive. The file must
 * be valid as it is (an edit cannot go through `semantics: null`), and the result is validated before it is written;
 * `valueOf` returns undefined to leave the file as it is. The read and the write happen under one lock.
 */
async function editRequirement(root: StateRoot, reqId: string, path: readonly [string, ...string[]], valueOf: (input: RequirementInput) => unknown): Promise<Requirement> {
  assertId(reqId, "REQ");
  const key = reqId.slice("REQ-".length);
  const rel = requirementFile(key);
  return withEditLock(root, async () => {
    const text = await readInputOrNull(root, rel);
    if (text === null) {
      const known = await knownRequirementIds(root);
      throw new FlareplanError("E_NOT_FOUND", { path: reqId, expected: "an existing requirement ID", allowed: known, did_you_mean: didYouMean(reqId, known) });
    }
    // Syntax and shape errors with positions, never the parser's own text.
    const read = readYaml(text, rel);
    const before = parseInput(RequirementInput, read.value, rel, read.positions);
    const value = valueOf(before);
    // Nothing to write: the file stays as the agent wrote it (no re-layout, no new mtime).
    if (value === undefined) return { id: makeId("REQ", before.key), digest: digest(before), input: before, file: rel };
    const doc = parseDocument(text, { uniqueKeys: true });
    try {
      doc.setIn(path, value);
    } catch {
      // Valid as data, but the mapping on the way is an alias (`semantics: *a`), which an edit cannot write into.
      const pos = read.positions([path[0]]);
      throw new FlareplanError("E_VALIDATION", { path: `/${path[0]}${pos ? ` (${rel}:${pos.line}:${pos.col})` : ""}`, expected: "the mapping written out, not an alias", got: "alias" });
    }
    const out = doc.toString({ lineWidth: 0 });
    // Every read caps the file: one that is too big would fail every later command.
    if (Buffer.byteLength(out) > MAX_INPUT_BYTES) throw new FlareplanError("E_VALIDATION", { path: rel, expected: `a requirement file of at most ${MAX_INPUT_BYTES} bytes`, got: "too_large" });
    const after = readYaml(out, rel);
    const input = parseInput(RequirementInput, after.value, rel, after.positions);
    await writeInput(root, rel, out);
    return { id: makeId("REQ", input.key), digest: digest(input), input, file: rel };
  });
}

/**
 * flareplan req answer REQ Q-… --value <v>: records the user's answer in the requirement's semantics; Q-capabilities
 * and Q-priority confirm or replace what start drafted, which ends the draft.
 */
export async function answerRequirement(root: StateRoot, req: string, question: string, value: string): Promise<Requirement> {
  if (question === CAPABILITIES || question === PRIORITY) {
    const field: Drafted = question === CAPABILITIES ? "capabilities" : "priority";
    const answer = field === "capabilities" ? parseCapabilities(value) : parsePriority(value);
    const r = await editRequirement(root, req, [field], () => answer);
    // After the write, so a failed write leaves the draft unconfirmed. A shared confirmation marker suppresses
    // any stale legacy guess file left in another machine's privateDir.
    await writeGuess(root, r.input.key, field, CONFIRMED_MARKER);
    await rm(await safePath(root.privateDir, legacyGuessFile(r.input.key, field)), { force: true });
    return r;
  }
  const ids = [...QUESTIONS.map((q) => `Q-${q.key}`), PRIORITY, CAPABILITIES];
  const q = QUESTIONS.find((x) => `Q-${x.key}` === question);
  if (!q) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a question ID", got: question.slice(0, 80), allowed: ids, did_you_mean: didYouMean(question, ids) });
  const answer = parseAnswer(q, value);
  return editRequirement(root, req, ["semantics", q.field], () => answer);
}

/** flareplan req link REQ --code <key>: the key must name a fact in the current code snapshot (spec §6.4). */
export async function linkRequirement(root: StateRoot, req: string, code: string, now = new Date().toISOString()): Promise<Requirement> {
  if (!CodeKey.safeParse(code).success) throw new FlareplanError("E_VALIDATION", { path: "--code", expected: "a code key like kv.read-then-write:src/booking.ts#claimSlot", got: code.slice(0, 80) });
  const m = await loadModel(root, { now });
  const keys = m.code.facts.map((f) => f.key);
  if (!keys.includes(code)) {
    throw new FlareplanError("E_VALIDATION", { path: "--code", expected: "a code key from the current snapshot", got: code, did_you_mean: didYouMean(code, keys) });
  }
  return editRequirement(root, req, ["links", "code"], (input) => {
    const links = input.links?.code ?? [];
    return links.includes(code) ? undefined : [...links, code];
  });
}

/**
 * flareplan req unlink REQ --code <key>: removes one key from links.code, for instance one the code no longer has after
 * a decision was implemented (decision 14 of docs/superpowers/specs/2026-12-10-dogfood-decisions.md).
 */
export async function unlinkRequirement(root: StateRoot, req: string, code: string): Promise<Requirement> {
  if (!CodeKey.safeParse(code).success) throw new FlareplanError("E_VALIDATION", { path: "--code", expected: "a code key like kv.read-then-write:src/booking.ts#claimSlot", got: code.slice(0, 80) });
  return editRequirement(root, req, ["links", "code"], (input) => {
    const links = input.links?.code ?? [];
    if (!links.includes(code)) {
      throw new FlareplanError("E_NOT_FOUND", { path: "--code", expected: `a code key ${req} links`, got: code, did_you_mean: didYouMean(code, links) });
    }
    return links.filter((k) => k !== code);
  });
}

/** The text of an input file under the state root, or null when there is none. */
export async function readInputOrNull(root: StateRoot, rel: string): Promise<string | null> {
  try {
    const opts = rel === "flareplan.yaml" || rel.startsWith("inputs/proposals/") ? { retryTransientHardLink: true } : undefined;
    return await readFileCapped(await safePath(root.root, rel), MAX_INPUT_BYTES, opts);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
}

/** Writes an input file the agent will edit next (requirement draft, proposal scaffold). */
export async function writeInput(root: StateRoot, rel: string, text: string): Promise<void> {
  const path = await safePath(root.root, rel);
  const modes = rootModes(root);
  await mkdir(dirname(path), { recursive: true, ...modes.dir });
  await writeFileAtomic(path, text, modes.file);
}
