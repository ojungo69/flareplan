import { mkdir, readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { parseDocument } from "yaml";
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

const MAX_INPUT_BYTES = 256 * 1024;
type Semantics = RequirementInput["semantics"];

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
 * Edits a requirement file through the YAML document, so comments and layout survive; the result is validated before
 * it is written. shortcut: no lock around read-edit-write of an input file, so two agents answering at the same moment
 * can lose one answer; take a lock like the ledger's if parallel agents edit one requirement.
 */
async function editRequirement(root: StateRoot, reqId: string, edit: (doc: ReturnType<typeof parseDocument>) => void): Promise<Requirement> {
  assertId(reqId, "REQ");
  const key = reqId.slice("REQ-".length);
  const rel = requirementFile(key);
  const text = await readInputOrNull(root, rel);
  if (text === null) {
    const known = await knownRequirementIds(root);
    throw new FlareplanError("E_NOT_FOUND", { path: reqId, expected: "an existing requirement ID", allowed: known, did_you_mean: didYouMean(reqId, known) });
  }
  readYaml(text, rel); // syntax errors with positions, never the parser's own text
  const doc = parseDocument(text, { uniqueKeys: true });
  edit(doc);
  const out = doc.toString({ lineWidth: 0 });
  const { value, positions } = readYaml(out, rel);
  const input = parseInput(RequirementInput, value, rel, positions);
  await writeInput(root, rel, out);
  return { id: makeId("REQ", input.key), digest: digest(input), input, file: rel };
}

/** flareplan req answer REQ Q-… --value <v>: records the user's answer in the requirement's semantics. */
export async function answerRequirement(root: StateRoot, req: string, question: string, value: string): Promise<Requirement> {
  const ids = QUESTIONS.map((q) => `Q-${q.key}`);
  const q = QUESTIONS.find((x) => `Q-${x.key}` === question);
  if (!q) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a question ID", got: question.slice(0, 80), allowed: ids, did_you_mean: didYouMean(question, ids) });
  const answer = parseAnswer(q, value);
  return editRequirement(root, req, (doc) => doc.setIn(["semantics", q.field], answer));
}

/** flareplan req link REQ --code <key>: the key must name a fact in the current code snapshot (spec §6.4). */
export async function linkRequirement(root: StateRoot, req: string, code: string, now = new Date().toISOString()): Promise<Requirement> {
  if (!CodeKey.safeParse(code).success) throw new FlareplanError("E_VALIDATION", { path: "--code", expected: "a code key like kv.read-then-write:src/booking.ts#claimSlot", got: code.slice(0, 80) });
  const m = await loadModel(root, { now });
  const keys = m.code.facts.map((f) => f.key);
  if (!keys.includes(code)) {
    throw new FlareplanError("E_VALIDATION", { path: "--code", expected: "a code key from the current snapshot", got: code, did_you_mean: didYouMean(code, keys) });
  }
  return editRequirement(root, req, (doc) => {
    const links = (doc.getIn(["links", "code"]) as { toJSON(): string[] } | undefined)?.toJSON() ?? [];
    if (!links.includes(code)) doc.setIn(["links", "code"], [...links, code]);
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
