import { randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseDocument } from "yaml";
import * as z from "zod";
import { makeAction } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { buildCodeSnapshot } from "../collect/code/snapshot.ts";
import { loadModel, loadSettings } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId, KEY_RE, makeId } from "../core/ids.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import { CodeKey } from "../core/schema/common.ts";
import type { CodeSnapshot } from "../core/schema/code.ts";
import { RequirementInput } from "../core/schema/inputs.ts";
import { parseInput, readYaml } from "../core/schema/parse.ts";
import type { Requirement } from "../core/schema/records.ts";
import { loadCatalog } from "../discover/catalog.ts";
import { factProduct } from "../discover/discover.ts";

const MAX_INPUT_BYTES = 256 * 1024;
type Semantics = RequirementInput["semantics"];

/** Not semantics fields: the agent confirms the capabilities (spec §10), the user the priority, both drafted by start. */
const CAPABILITIES = "Q-capabilities";
const PRIORITY = "Q-priority";
const PRIORITIES = ["must", "should", "could"];
type Drafted = "capabilities" | "priority";
const guessFile = (key: string, field: Drafted) => `requirements/${key}.${field}.guess.json`;

interface Question {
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
  return QUESTIONS.filter((q) => req.input.semantics[q.field] === undefined && q.capabilities.some((c) => req.input.capabilities.includes(c))).map((q) =>
    makeAction(`${req.id}:${q.key}`, {
      kind: "ask_user",
      actor: "user",
      blocking: [req.id],
      template: "requirement_semantics_missing",
      params: { requirement: req.id, field: q.field },
      argv: ["req", "answer", req.id, `Q-${q.key}`, "--value", q.options ? `<${q.options.join("|")}>` : q.placeholder!],
      ...(q.options ? { options: q.options } : {}),
      doneWhen: `requirement ${req.id} has semantics.${q.field}`,
    }),
  );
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
/** The fact kinds the requirement-vs-code rules judge (kv.atomic-requirement, kv.flag-propagation, ...): listed first, so the cap never cuts them. */
const JUDGED_KINDS: ReadonlySet<string> = new Set(["kv.read-then-write", "d1.check-then-act", "kv.flag-read", "queue.consumer", "do.class"]);

/**
 * Asks the agent to link a requirement to the code it is about, so the rules that compare code with a requirement
 * run. null once a linked key is in the snapshot. Candidates: facts of a product the capabilities point to (as claims
 * or as documented gaps: KV's tie to single-winner is a gap), else every fact but env.use; the judged kinds first,
 * then sorted, capped, the rest counted. A scan that did not examine everything (or failed: code null) never says
 * "none found". Nothing in a complete snapshot: says so and lists no key.
 */
export function linkCodeAction(req: Requirement, code: Pick<CodeSnapshot, "facts" | "scope" | "config"> | null): Action | null {
  const linked = req.input.links?.code ?? [];
  const known = code ? new Set(code.facts.map((f) => f.key)) : new Set<string>();
  // A linked key that no longer exists (renamed, moved, fixed away) judges nothing; only a snapshot can tell.
  const stale = linked.length > 0 && code !== null && !linked.some((k) => known.has(k));
  if (linked.length > 0 && !stale) return null;
  const base = { kind: "link_code" as const, actor: "agent" as const, blocking: [req.id], argv: ["req", "link", req.id, "--code", "<code key>"], doneWhen: `requirement ${req.id} links to the code it is about` };
  if (!code) return makeAction(`${req.id}:link-code`, { ...base, template: "requirement_unlinked_scan_failed", params: { requirement: req.id } });
  const products = new Set(
    loadCatalog()
      .products.filter((p) => [...p.capabilities, ...(p.gaps ?? [])].some((c) => req.input.capabilities.includes(c.capability)))
      .map((p) => p.id),
  );
  const byProduct = code.facts.filter((f) => products.has(factProduct(f.kind) ?? ""));
  const pool = byProduct.length > 0 ? byProduct : code.facts.filter((f) => f.kind !== "env.use");
  const rank = (f: { kind: string }) => (JUDGED_KINDS.has(f.kind) ? 0 : 1);
  const keys = [...new Map([...pool].sort((a, b) => rank(a) - rank(b) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((f) => [f.key, f])).keys()];
  const shown = keys.slice(0, MAX_LINK_OPTIONS);
  const partial = code.config === null || code.scope.not_examined.length > 0;
  const template = stale ? "requirement_link_stale" : keys.length > 0 ? "requirement_unlinked" : partial ? "requirement_unlinked_partial_scan" : "requirement_unlinked_no_candidate";
  return makeAction(`${req.id}:link-code`, {
    ...base,
    template,
    params: { requirement: req.id, candidates: keys.length, more: keys.length - shown.length, from: byProduct.length > 0 ? "capability products" : "all code facts", scan: partial ? "partial" : "complete" },
    ...(shown.length > 0 ? { options: shown } : {}),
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
  // A caller that has the model passes its snapshot; one that does not (req) scans only while nothing is linked, and
  // only the code: an unrelated bad file must not turn a recorded answer into an error.
  if ((req.input.links?.code ?? []).length > 0 && !code) return out;
  const link = linkCodeAction(req, code ?? (await scanCode(root, now)));
  if (link) out.push(link);
  return out;
}

async function scanCode(root: StateRoot, now: string): Promise<CodeSnapshot | null> {
  try {
    return await buildCodeSnapshot(root.repo, await loadSettings(root), now);
  } catch {
    return null;
  }
}

/** start's drafts, kept in privateDir and never in the requirement file the agent edits. */
export async function writeGuess(root: StateRoot, key: string, field: Drafted, value: unknown): Promise<void> {
  const path = await safePath(root.privateDir, guessFile(key, field));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(value)}\n`, 0o600);
}

/** The draft of one field: undefined when there is none (never drafted, or confirmed), null when it cannot be read. */
async function readGuess(root: StateRoot, key: string, field: Drafted): Promise<unknown> {
  let text: string;
  try {
    text = await readFileCapped(await safePath(root.privateDir, guessFile(key, field)), 64 * 1024);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return undefined;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * "guessed" while the requirement lists no capabilities (discover then guesses from the text) or still exactly the ones
 * start guessed; "declared" once the agent edits the list or keeps it with req answer Q-capabilities. Every command
 * that reports capabilities_source should take it from here. shortcut: the guess lives in privateDir, so on another
 * machine a drafted list reads as declared; keep the guess beside the requirement if teams share unconfirmed drafts.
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
  const bad = list.find((c) => !known.includes(c));
  if (list.length === 0 || bad !== undefined) {
    const got = bad?.slice(0, 80) ?? "none";
    throw new FlareplanError("E_VALIDATION", { path: "--value", expected: "one or more capability ids from the catalog, comma-separated", got, allowed: known, did_you_mean: didYouMean(got, known) });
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

const EDIT_LOCK = "requirements/.edit.lock";
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 60_000;

/** Like the ledger's lock: stale once its process is gone, or once it is older than any edit takes. */
async function isStale(path: string, held: string): Promise<boolean> {
  let info: { pid?: unknown; at?: unknown } = {};
  try {
    info = JSON.parse(held) ?? {};
  } catch {
    // Created but not yet written, or garbled: it ages by its file time.
  }
  const at = typeof info.at === "number" ? info.at : ((await lstat(path).catch(() => null))?.mtimeMs ?? Date.now());
  if (Date.now() - at > LOCK_STALE_MS) return true;
  if (!("pid" in info)) return false;
  if (typeof info.pid !== "number" || !Number.isInteger(info.pid) || info.pid <= 0) return true;
  try {
    process.kill(info.pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "EPERM";
  }
}

/**
 * One requirement edit at a time per repository (Review Focus 3): parallel req answer and req link calls wait for each
 * other, so each reads what the one before wrote and no answer is lost. shortcut: unlike the ledger's lock (private to
 * src/core/ledger.ts), taking over a stale lock is not serialized, so two waiters that find the same stale lock can
 * both go ahead; reuse the ledger's lock once core exports it.
 */
async function withEditLock<T>(root: StateRoot, edit: () => Promise<T>): Promise<T> {
  const path = await safePath(root.privateDir, EDIT_LOCK);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const mine = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: randomUUID() });
  const held = () => readFileCapped(path, 4096).catch(() => null);
  for (const deadline = Date.now() + LOCK_WAIT_MS; ; ) {
    try {
      // wx: created only when absent, and never through a link.
      await writeFile(path, mine, { flag: "wx", mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    const other = await held();
    if (other !== null && (await isStale(path, other))) await rm(path, { force: true });
    else if (Date.now() >= deadline) throw new FlareplanError("E_LOCKED", { path: EDIT_LOCK, expected: "the requirement edit lock to be released", got: "held" });
    else await sleep(20);
  }
  try {
    return await edit();
  } finally {
    // Only our own: once stale, another writer may have taken it over.
    if ((await held()) === mine) await rm(path, { force: true });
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
    const value = valueOf(parseInput(RequirementInput, read.value, rel, read.positions));
    const doc = parseDocument(text, { uniqueKeys: true });
    if (value !== undefined) {
      try {
        doc.setIn(path, value);
      } catch {
        // Valid as data, but the mapping on the way is an alias (`semantics: *a`), which an edit cannot write into.
        const pos = read.positions([path[0]]);
        throw new FlareplanError("E_VALIDATION", { path: `/${path[0]}${pos ? ` (${rel}:${pos.line}:${pos.col})` : ""}`, expected: "the mapping written out, not an alias", got: "alias" });
      }
    }
    const out = doc.toString({ lineWidth: 0 });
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
    // After the write, so a failed write leaves the draft unconfirmed.
    await rm(await safePath(root.privateDir, guessFile(r.input.key, field)), { force: true });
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

/** The text of an input file under the state root, or null when there is none. */
export async function readInputOrNull(root: StateRoot, rel: string): Promise<string | null> {
  try {
    return await readFileCapped(await safePath(root.root, rel), MAX_INPUT_BYTES);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
}

/** Writes an input file the agent will edit next (requirement draft, proposal scaffold). */
export async function writeInput(root: StateRoot, rel: string, text: string): Promise<void> {
  const path = await safePath(root.root, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, text);
}
