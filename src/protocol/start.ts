import { stringify } from "yaml";
import { makeAction } from "../core/actions.ts";
import { sha256Hex } from "../core/canonical.ts";
import { loadModel, loadRequirements } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { makeId } from "../core/ids.ts";
import { cleanOrphanPublishLink, readOrNull, safePath, type StateRoot } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import type { DiscoverResult, Model } from "../core/schema/model.ts";
import { readYaml } from "../core/schema/parse.ts";
import { discover } from "../discover/discover.ts";
import { goalQuery } from "../discover/goal.ts";
import { ensureInitialized } from "./init.ts";
import { fileExists, MAX_PROPOSAL_BYTES, proposalFile, readBase, writeScaffoldLocked } from "./proposal.ts";
import { capabilitiesSource, openQuestions, readInputOrNull, requirementFile, withEditLock, writeGuess, writeInput } from "./requirements.ts";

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
  "# Drafted by flareplan start. The capabilities are guessed from the text and the priority defaults to must.",
  "# Confirm or replace both: flareplan req answer <REQ> Q-capabilities --value <ids>, and",
  "# flareplan req answer <REQ> Q-priority --value <must|should|could>. Then answer the open questions the same way.",
].join("\n");

async function verifyExistingProposal(root: StateRoot, key: string, text: string, id: string): Promise<boolean> {
  let jsonReqs: unknown[] | null = null;
  try {
    const reqs = (JSON.parse(text) as { requirements?: unknown } | null)?.requirements;
    if (Array.isArray(reqs)) jsonReqs = reqs;
  } catch {
    // A draft being edited may not be valid JSON yet. Its local base still records who it was created for.
  }
  // If JSON explicitly names other requirements without `id`, report occupied rather than asking to rebase another requirement's proposal.
  if (jsonReqs !== null && !jsonReqs.includes(id)) return false;
  // Always inspect base publication state before reusing, so a leftover `.pending` marker surfaces its recovery error.
  const base = await readBase(root, key);
  return jsonReqs !== null ? true : base?.requirement === id;
}

/**
 * Reuses the requirement whose statement is this text, else writes a new draft under a free key: no requirement file
 * and no proposal under it. The caller holds the input edit lock through scaffold creation.
 */
async function draftRequirement(root: StateRoot, statement: string): Promise<{ key: string; created: boolean }> {
  const base = keyFromText(statement);
  for (const key of [base, `${base}-${sha256Hex(statement).slice(0, 4)}`]) {
    const rel = requirementFile(key);
    const existing = await readInputOrNull(root, rel);
    if (existing === null) {
      if (await fileExists(await safePath(root.root, proposalFile(key)))) continue;
      const capabilities = [...goalQuery(statement).capabilities];
      const draft = { key, title: titleOf(statement), statement, priority: "must", capabilities, semantics: {} };
      // The drafts first: a requirement file without them would read as declared.
      await writeGuess(root, key, "capabilities", capabilities);
      await writeGuess(root, key, "priority", draft.priority);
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
  const draft = await withEditLock(root, () => draftRequirement(root, statement));
  const m = await loadModel(root, { now });
  return withEditLock(root, () => finishStart(root, statement, draft, m, now));
}

async function finishStart(root: StateRoot, statement: string, { key, created }: { key: string; created: boolean }, m: Model, now: string): Promise<StartResult> {
  const id = makeId("REQ", key);
  // A requirement edit can finish during the scan. Use the latest draft and verify the key still belongs to this request.
  const req = (await loadRequirements(root, m.catalog)).find((r) => r.id === id);
  if (req?.input.statement !== statement) {
    throw new FlareplanError("E_REVISION_CONFLICT", {
      path: requirementFile(key),
      expected: "the requirement still exists with the statement given to start",
      got: "changed_or_missing",
      fix: makeAction(`${id}:start-draft-changed`, {
        kind: "resolve_conflict", actor: "agent", blocking: [id], template: "start_draft_changed",
        argv: ["start", "<requirement>"], doneWhen: "start drafts or reuses a requirement for the original statement and returns its proposal",
      }),
    });
  }
  const found = discover(req, m);
  // The file lists them, but until the agent confirms or changes them they are the lexicon's guess.
  const result: DiscoverResult = { ...found, capabilities_source: await capabilitiesSource(root, req) };
  const scaffold = proposalFile(key);
  const scaffoldPath = await safePath(root.root, scaffold);
  await cleanOrphanPublishLink(scaffoldPath, await safePath(root.privateDir, "publish").catch(() => undefined));
  const existing = await readOrNull(scaffoldPath, MAX_PROPOSAL_BYTES);
  if (existing === null) await writeScaffoldLocked(root, m, req, found, key, now);
  else if (!(await verifyExistingProposal(root, key, existing, id))) {
    throw new FlareplanError("E_VALIDATION", { path: scaffold, expected: `a proposal for ${id}. Move the existing proposal to its own key, then retry start.`, got: "proposal_key_occupied" });
  }

  const questions = await openQuestions(root, req, m.code);
  // start stays offline, so the Directory was not read: an empty unclassified list means "not checked" here.
  questions.push(makeAction(`${id}:directory`, { kind: "fetch_source", actor: "agent", template: "start.directory-not-checked", params: { requirement: id }, argv: ["discover", id], doneWhen: "discover has read the Docs directory for unclassified products" }));
  return { requirement: id, requirementFile: req.file, created, questions, discover: result, scaffold };
}
