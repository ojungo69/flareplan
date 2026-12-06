import { stringify } from "yaml";
import { makeAction } from "../core/actions.ts";
import { sha256Hex } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { makeId } from "../core/ids.ts";
import type { StateRoot } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import type { DiscoverResult } from "../core/schema/model.ts";
import { readYaml } from "../core/schema/parse.ts";
import { discover, guessCapabilities } from "../discover/discover.ts";
import { ensureInitialized } from "./init.ts";
import { proposalFile, writeScaffold } from "./proposal.ts";
import { readInputOrNull, requirementFile, requirementQuestions, writeInput } from "./requirements.ts";

const STOP = new Set(["a", "an", "and", "are", "as", "at", "be", "by", "can", "for", "from", "if", "in", "is", "it", "its", "may", "must", "of", "on", "or", "should", "so", "that", "the", "them", "then", "they", "this", "to", "we", "when", "will", "with"]);

/** An ASCII key from the first words of the text; text with too few ASCII words (Japanese) gets a stable hash key. */
export function keyFromText(text: string): string {
  const words = (text.normalize("NFKC").toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !STOP.has(w));
  let key = "";
  for (const w of words.slice(0, 5)) {
    if (`${key}-${w}`.length > 40) break;
    key = key ? `${key}-${w}` : w;
  }
  return key.includes("-") ? key : `req-${sha256Hex(text).slice(0, 8)}`;
}

/** The first line, at most 80 characters (code points, so no surrogate pair is cut). */
function titleOf(statement: string): string {
  const chars = [...(statement.split(/\r?\n/)[0] ?? "")];
  return chars.length > 80 ? `${chars.slice(0, 79).join("")}…` : chars.join("");
}

const HEADER = [
  "# Drafted by flareplan start. The capabilities are guessed from the text and the priority defaults to must:",
  "# confirm both, then answer the open questions with flareplan req answer.",
].join("\n");

/** Reuses the requirement whose statement is this text, else writes a new draft under a free key. */
async function draftRequirement(root: StateRoot, statement: string): Promise<{ key: string; created: boolean }> {
  const base = keyFromText(statement);
  for (const key of [base, `${base}-${sha256Hex(statement).slice(0, 4)}`]) {
    const rel = requirementFile(key);
    const existing = await readInputOrNull(root, rel);
    if (existing === null) {
      const draft = {
        key,
        title: titleOf(statement),
        statement,
        priority: "must",
        capabilities: [...new Set(guessCapabilities(statement).map((g) => g.capability))],
        semantics: {},
      };
      await writeInput(root, rel, `${HEADER}\n${stringify(draft, { lineWidth: 0 })}`);
      return { key, created: true };
    }
    if ((readYaml(existing, rel).value as { statement?: unknown } | null)?.statement === statement) return { key, created: false };
  }
  throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a requirement whose key is free", got: base });
}

export interface StartResult {
  requirement: string;
  /** Relative to the state root. */
  requirementFile: string;
  created: boolean;
  questions: Action[];
  discover: DiscoverResult;
  /** The proposal scaffold, relative to the state root. */
  scaffold: string;
}

/**
 * flareplan start "<text>" (spec §5, §13.1): initializes if needed, drafts the requirement with guessed capabilities,
 * runs discover, writes a proposal scaffold and returns the questions. Running it again with the same text reuses
 * the requirement and the scaffold, so the agent's edits survive.
 */
export async function start(root: StateRoot, text: string, now: string): Promise<StartResult> {
  const statement = text.trim();
  // Checked before init, so a bad call leaves no .flareplan/ behind.
  if (statement.length === 0 || statement.length > 2000) {
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "the requirement in 1 to 2000 characters", got: `${statement.length} characters` });
  }
  await ensureInitialized(root, { now });
  const { key, created } = await draftRequirement(root, statement);
  const m = await loadModel(root, { now });
  const id = makeId("REQ", key);
  const req = m.requirements.find((r) => r.id === id);
  if (!req) throw new FlareplanError("E_INTERNAL", { expected: "the drafted requirement", got: id });
  const found = discover(req, m);
  // The file lists them now, but until the agent confirms them they are the lexicon's guess.
  const result: DiscoverResult = created ? { ...found, capabilities_source: "guessed" } : found;
  const scaffold = proposalFile(key);
  if ((await readInputOrNull(root, scaffold)) === null) await writeScaffold(root, m, req, found, key, now);

  const questions = requirementQuestions(req);
  if (result.capabilities.length === 0) {
    questions.push(makeAction(`${id}:capabilities`, { kind: "fill_requirement", actor: "agent", blocking: [id], template: "start.no-capabilities", params: { requirement: id }, argv: ["discover", id], doneWhen: `requirement ${id} lists at least one capability` }));
  } else if (result.capabilities_source === "guessed") {
    questions.push(makeAction(`${id}:capabilities`, { kind: "fill_requirement", actor: "agent", template: "start.confirm-capabilities", params: { requirement: id, capabilities: result.capabilities.join(",") }, argv: ["discover", id], doneWhen: `requirement ${id} lists the confirmed capabilities` }));
  }
  // start stays offline, so the Directory was not read: an empty unclassified list means "not checked" here.
  questions.push(makeAction(`${id}:directory`, { kind: "fetch_source", actor: "agent", template: "start.directory-not-checked", params: { requirement: id }, argv: ["discover", id], doneWhen: "discover has read the Docs directory for unclassified products" }));
  return { requirement: id, requirementFile: req.file, created, questions, discover: result, scaffold };
}
