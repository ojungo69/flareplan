import { realpath } from "node:fs/promises";
import { basename, relative, sep } from "node:path";
import { actionsOf } from "../core/actions.ts";
import { type Digest, digest, digestText, merkle } from "../core/canonical.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { makeId } from "../core/ids.ts";
import { openLedger, type RecordContent } from "../core/ledger.ts";
import { readFileCapped, safePath, type StateRoot } from "../core/paths.ts";
import type { Action, ErrorInfo } from "../core/schema/actions.ts";
import { ProposalInput } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import { parseInput } from "../core/schema/parse.ts";
import type { CheckResult, Decision, DecisionDeps, Obligation } from "../core/schema/records.ts";
import { ALL_RULES } from "../rules/index.ts";

const MAX_PROPOSAL_BYTES = 1024 * 1024;
const MAX_TEST_BYTES = 1024 * 1024;

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/** Reads the proposal only from inside the repo or the state root, and never a secrets file (spec §8.1). */
async function readProposal(root: StateRoot, file: string): Promise<{ value: unknown; rel: string }> {
  if (/^\.(?:dev\.vars|env)(?:\.|$)/.test(basename(file))) {
    throw new FlareplanError("E_NOT_ALLOWED", { path: basename(file), expected: "a proposal JSON file", got: "secrets_file" });
  }
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    throw new FlareplanError("E_NOT_FOUND", { path: file, expected: "a proposal JSON file" });
  }
  if (!inside(real, root.repo) && !inside(real, root.root)) {
    throw new FlareplanError("E_OUT_OF_ROOT", { path: file, expected: "a file inside the repository or the state root" });
  }
  const rel = relative(inside(real, root.root) ? root.root : root.repo, real);
  try {
    return { value: JSON.parse(await readFileCapped(real, MAX_PROPOSAL_BYTES)), rel };
  } catch (e) {
    if (e instanceof FlareplanError) throw e;
    throw new FlareplanError("E_VALIDATION", { path: rel, expected: "JSON", got: "invalid_json" });
  }
}

async function obligationsOf(root: StateRoot, p: ProposalInput, decisionId: string): Promise<Obligation[]> {
  const out: Obligation[] = [];
  for (const [i, c] of p.candidates.entries()) {
    for (const [j, o] of (c.obligations ?? []).entries()) {
      let text: string;
      try {
        text = await readFileCapped(await safePath(root.repo, o.test.file), MAX_TEST_BYTES);
      } catch (e) {
        if (!(e instanceof FlareplanError)) throw e;
        // An obligation names a test the agent has already written (spec §5 step 4); its digest is recorded.
        throw new FlareplanError(e.code, { path: `/candidates/${i}/obligations/${j}/test/file`, expected: "an existing test file inside the repository", got: o.test.file });
      }
      out.push({
        id: makeId("OBL", o.key, `${decisionId}\0${c.key}`),
        candidate: c.key,
        statement: o.statement,
        level: o.level,
        test: { runner: o.test.runner, file: o.test.file, file_digest: digestText(text), args: o.test.args ?? [] },
        negative_control: o.negative_control ?? null,
        status: "open",
        last_run: null,
        strength: "none",
        reviewed_by_human: false,
      });
    }
  }
  return out;
}

/** Records only the inputs the proposal actually cites (spec §6.7). Unknown references are left to evidence.integrity. */
function depsOf(p: ProposalInput, m: Model, obligations: Obligation[]): DecisionDeps {
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const codeKeys = new Set(m.code.facts.map((f) => f.key));
  const requirements: Record<string, Digest> = {};
  const facts: Record<string, Digest> = {};
  const code: Record<string, Digest> = {};
  for (const id of p.requirements) {
    const r = m.requirements.find((x) => x.id === id);
    if (r) requirements[id] = r.digest;
  }
  for (const ev of p.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence))) {
    if ("fact" in ev) {
      const f = m.facts.get(ev.fact);
      // A fact "changes" when its quote or context changes (spec §7.1), not when its review state does.
      if (f) facts[ev.fact] = digest({ quote: f.quote_digest, context: f.context_digest });
    } else if ("code" in ev && codeKeys.has(ev.code)) {
      const d = files.get(ev.code.slice(ev.code.indexOf(":") + 1, ev.code.lastIndexOf("#")));
      if (d) code[ev.code] = d;
    }
  }
  for (const o of obligations) code[o.test.file] = o.test.file_digest;
  return { requirements, facts, code, snapshot: m.account?.id ?? null, rules: Object.fromEntries(ALL_RULES.map((r) => [r.id, r.version])) };
}

/** Decision.inputs_digest: a Merkle hash over the proposal and every recorded dependency (spec §6.3). */
export function decisionInputsDigest(proposalDigest: Digest, deps: DecisionDeps): Digest {
  const entries = (prefix: string, rec: Record<string, Digest>) => Object.entries(rec).map(([k, v]) => [`${prefix}:${k}`, v] as const);
  return merkle([
    ["proposal", proposalDigest],
    ["snapshot", digest(deps.snapshot)],
    ["rules", digest(deps.rules)],
    ...entries("requirement", deps.requirements),
    ...entries("fact", deps.facts),
    ...entries("code", deps.code),
  ]);
}

/**
 * Validates a proposal, records it as a Decision and checks the result. Idempotent: the same proposal over the
 * same inputs writes nothing new. A new decision expects no record; an update must name the revision it is based on.
 */
export async function reviewProposal(
  root: StateRoot,
  file: string,
  opts: { now: string },
): Promise<{ decision: Decision; results: CheckResult[]; actions: Action[] }> {
  const { value, rel } = await readProposal(root, file);
  const p = parseInput(ProposalInput, value, rel);
  const model = await loadModel(root, { now: opts.now });
  const known = model.requirements.map((r) => r.id);
  const problems: ErrorInfo[] = p.requirements.flatMap((id, i) =>
    known.includes(id) ? [] : [{ code: "E_VALIDATION" as const, path: `/requirements/${i}`, expected: "an existing requirement ID", got: id, allowed: known, did_you_mean: didYouMean(id, known) }],
  );
  const { existing, expect_revision: expectRevision } = p.decision;
  if (existing && !expectRevision) {
    problems.push({ code: "E_VALIDATION", path: "/decision/expect_revision", expected: "the revision of the decision this update is based on", got: "missing" });
  }
  const [first, ...rest] = problems;
  if (first) throw new FlareplanError(first.code, first, rest);

  const proposalDigest = digest(p);
  const id = existing ?? makeId("DEC", p.decision.key, proposalDigest);
  const obligations = await obligationsOf(root, p, id);
  const deps = depsOf(p, model, obligations);
  const inputsDigest = decisionInputsDigest(proposalDigest, deps);
  const ledger = await openLedger(root);
  const current = await ledger.read("Decision", id);
  let decision: Decision;
  // The proposal and what it cites are unchanged. A newer rule set alone is not a reason to refuse or rewrite:
  // check evaluates the current rules anyway.
  if (current && current.inputs_digest === decisionInputsDigest(proposalDigest, { ...deps, rules: current.deps.rules })) {
    decision = current;
  } else {
    const content: RecordContent<"Decision"> = {
      id,
      key: p.decision.key,
      title: p.title,
      status: "proposed",
      review: "draft",
      requirements: p.requirements,
      context: p.context,
      drivers: p.drivers,
      candidates: p.candidates.map((c) => ({ ...c, claims: c.claims.map((cl) => ({ ...cl, by: "agent" as const, provenance: "inferred" as const })) })),
      selected: p.selected,
      not_selected: p.not_selected,
      obligations,
      deps,
      inputs_digest: inputsDigest,
      judgments: [],
    };
    decision = await ledger.write("Decision", content, { expectRevision: existing ? expectRevision! : null, actor: "agent", now: opts.now });
  }
  const decisions = [...model.decisions.filter((d) => d.id !== decision.id), decision];
  const results = await runChecks({ ...model, decisions }, ALL_RULES, fileCheckCache(root));
  return { decision, results, actions: actionsOf(results) };
}
