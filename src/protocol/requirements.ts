import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { parseDocument } from "yaml";
import * as z from "zod";
import { makeAction } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId, KEY_RE, makeId } from "../core/ids.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import { CodeKey } from "../core/schema/common.ts";
import { RequirementInput } from "../core/schema/inputs.ts";
import { parseInput, readYaml } from "../core/schema/parse.ts";
import type { Requirement } from "../core/schema/records.ts";
import { loadCatalog } from "../discover/catalog.ts";

const MAX_INPUT_BYTES = 256 * 1024;
type Semantics = RequirementInput["semantics"];

/** Not a semantics field: the agent confirms the capabilities with it (spec §10). */
const CAPABILITIES = "Q-capabilities";
const guessFile = (key: string) => `requirements/${key}.guess.json`;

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
    doneWhen: `requirement ${req.id} lists capabilities the agent confirmed`,
  });
}

/** start's lexicon guess, kept in privateDir and never in the requirement file the agent edits. */
export async function writeGuess(root: StateRoot, key: string, capabilities: readonly string[]): Promise<void> {
  const path = await safePath(root.privateDir, guessFile(key));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(capabilities)}\n`, 0o600);
}

/**
 * "guessed" while the requirement lists no capabilities (discover then guesses from the text) or still exactly the ones
 * start guessed; "declared" once the agent edits the list or keeps it with req answer Q-capabilities. Every command
 * that reports capabilities_source should take it from here. shortcut: the guess lives in privateDir, so on another
 * machine a drafted list reads as declared; keep the guess beside the requirement if teams share unconfirmed drafts.
 */
export async function capabilitiesSource(root: StateRoot, req: Requirement): Promise<"declared" | "guessed"> {
  if (req.input.capabilities.length === 0) return "guessed";
  let text: string;
  try {
    text = await readFileCapped(await safePath(root.privateDir, guessFile(req.input.key)), 64 * 1024);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return "declared";
    throw e;
  }
  let value: unknown = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Read as no list below.
  }
  const guess = z.array(z.string()).safeParse(value);
  // A record that cannot be read cannot show that the guess was replaced: it stays a guess until confirmed.
  if (!guess.success) return "guessed";
  const listed = new Set(req.input.capabilities);
  const guessed = new Set(guess.data);
  return guessed.size === listed.size && [...guessed].every((c) => listed.has(c)) ? "guessed" : "declared";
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

/**
 * Writes one value into a requirement file through the YAML document, so comments and layout survive. The file must
 * be valid as it is (an edit cannot go through `semantics: null`), and the result is validated before it is written;
 * `valueOf` returns undefined to leave the file as it is. shortcut: no lock around read-edit-write of an input file,
 * so two agents answering at the same moment can lose one answer; take a lock like the ledger's if parallel agents
 * edit one requirement.
 */
async function editRequirement(root: StateRoot, reqId: string, path: readonly [string, ...string[]], valueOf: (input: RequirementInput) => unknown): Promise<Requirement> {
  assertId(reqId, "REQ");
  const key = reqId.slice("REQ-".length);
  const rel = requirementFile(key);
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
}

/**
 * flareplan req answer REQ Q-… --value <v>: records the user's answer in the requirement's semantics, or with
 * Q-capabilities the capabilities the agent confirms, which ends start's guess.
 */
export async function answerRequirement(root: StateRoot, req: string, question: string, value: string): Promise<Requirement> {
  if (question === CAPABILITIES) {
    const list = parseCapabilities(value);
    const r = await editRequirement(root, req, ["capabilities"], () => list);
    // After the write, so a failed write leaves the capabilities guessed.
    await rm(await safePath(root.privateDir, guessFile(r.input.key)), { force: true });
    return r;
  }
  const ids = [...QUESTIONS.map((q) => `Q-${q.key}`), CAPABILITIES];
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
