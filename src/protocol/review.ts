import { mkdir, readdir, realpath } from "node:fs/promises";
import { basename, relative, sep } from "node:path";
import { actionsOf, makeAction } from "../core/actions.ts";
import { type Digest, digest, digestText, merkle } from "../core/canonical.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { KEY_RE, makeId } from "../core/ids.ts";
import { openLedger, type RecordContent } from "../core/ledger.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action, ErrorInfo } from "../core/schema/actions.ts";
import { ProposalInput } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision, DecisionDeps, Obligation } from "../core/schema/records.ts";
import { type MadrLang, renderMadr } from "../report/madr.ts";
import { ALL_RULES } from "../rules/index.ts";
import { codeFile, currentBase, factDigest, type ProposalBase, readBase, validateProposal, writeBase } from "./proposal.ts";

const MAX_PROPOSAL_BYTES = 1024 * 1024;
const MAX_TEST_BYTES = 1024 * 1024;

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

/**
 * Reads agent-written JSON (a proposal, judgments) only from inside the repo or the state root, and never a secrets
 * file (spec §8.1). `arg` names the file for a follow-up command: relative to the repo when it is inside it.
 */
export async function readAgentJson(root: StateRoot, file: string, expected: string): Promise<{ value: unknown; rel: string; arg: string }> {
  if (/^\.(?:dev\.vars|env)(?:\.|$)/.test(basename(file))) {
    throw new FlareplanError("E_NOT_ALLOWED", { path: basename(file), expected, got: "secrets_file" });
  }
  let real: string;
  try {
    real = await realpath(file);
  } catch {
    throw new FlareplanError("E_NOT_FOUND", { path: file, expected });
  }
  if (!inside(real, root.repo) && !inside(real, root.root)) {
    throw new FlareplanError("E_OUT_OF_ROOT", { path: file, expected: "a file inside the repository or the state root" });
  }
  const rel = relative(inside(real, root.root) ? root.root : root.repo, real);
  const arg = inside(real, root.repo) ? relative(root.repo, real) : real;
  try {
    return { value: JSON.parse(await readFileCapped(real, MAX_PROPOSAL_BYTES)), rel, arg };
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
      if (f) facts[ev.fact] = factDigest(f);
    } else if ("code" in ev && codeKeys.has(ev.code)) {
      const d = files.get(codeFile(ev.code));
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
 * The cited facts and files that changed since the scaffold's base (spec §6.7): one error per fact or file, naming
 * it and what changed. Deps the proposal does not cite, and cited ones the base does not hold, are not compared.
 */
function changesSince(base: ProposalBase, p: ProposalInput, m: Model): ErrorInfo[] {
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const out = new Map<string, ErrorInfo>();
  for (const ev of p.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence))) {
    if ("fact" in ev && Object.hasOwn(base.facts, ev.fact)) {
      const was = base.facts[ev.fact]!;
      const f = m.facts.get(ev.fact);
      const got = !f ? "removed" : f.quote_digest !== was.quote ? "quote_changed" : f.context_digest !== was.context ? "context_changed" : null;
      if (got) out.set(ev.fact, { code: "E_REVISION_CONFLICT", path: ev.fact, expected: "the fact as it was when the proposal was scaffolded", got });
    } else if ("code" in ev && Object.hasOwn(base.code, ev.code)) {
      const file = codeFile(ev.code);
      const now = files.get(file);
      if (now !== base.code[ev.code]) out.set(file, { code: "E_REVISION_CONFLICT", path: file, expected: "the file as it was when the proposal was scaffolded", got: now ? "content_changed" : "removed" });
    }
  }
  return [...out.values()];
}

/** One ADR per decision key: an existing adr/<YYYYMMDD>-<key>.md keeps its name, so a later update does not add a second file. */
export async function writeAdr(root: StateRoot, d: Decision, m: Model, lang: MadrLang, results: readonly CheckResult[]): Promise<string> {
  const dir = await safePath(root.root, "adr");
  await mkdir(dir, { recursive: true });
  const own = new RegExp(`^\\d{8}-${d.key}\\.md$`); // keys are [a-z0-9-], safe in a pattern
  const name = (await readdir(dir)).sort().find((n) => own.test(n)) ?? `${d.updated_at.slice(0, 10).replaceAll("-", "")}-${d.key}.md`;
  const rel = `adr/${name}`;
  const path = await safePath(root.root, rel);
  const text = renderMadr(d, m, lang, results);
  const old = await readFileCapped(path, MAX_PROPOSAL_BYTES).catch(() => null);
  if (old !== text) await writeFileAtomic(path, text);
  return rel;
}

/**
 * Validates a proposal, records it as a Decision, checks the result and writes the ADR. Idempotent: the same proposal
 * over the same inputs writes nothing new. A new decision expects no record; an update must name the revision it is
 * based on. A proposal from `proposal new` is refused when a fact or file its claims cite changed since the scaffold,
 * unless `rebase` accepts the current inputs (which then become the new base).
 */
export async function reviewProposal(
  root: StateRoot,
  file: string,
  opts: { now: string; rebase?: boolean; lang?: MadrLang },
): Promise<{ decision: Decision; results: CheckResult[]; actions: Action[]; adr: string }> {
  const { value, arg } = await readAgentJson(root, file, "a proposal JSON file");
  const model = await loadModel(root, { now: opts.now });
  const [first, ...rest] = validateProposal(value, model);
  if (first) throw new FlareplanError(first.code, first, rest);
  const p = ProposalInput.parse(value);
  const { existing, expect_revision: expectRevision } = p.decision;

  // The base is keyed by the scaffold's file name (inputs/proposals/<key>.json); a hand-written proposal has none.
  const key = basename(file, ".json");
  const hasKey = KEY_RE.test(key);
  if (hasKey && !opts.rebase) {
    const base = await readBase(root, key);
    const [change, ...more] = base ? changesSince(base, p, model) : [];
    if (change) {
      const fix = makeAction(`${key}:rebase`, {
        kind: "resolve_conflict",
        actor: "agent",
        blocking: existing ? [existing] : [],
        template: "proposal_inputs_changed",
        params: { proposal: key, changed: 1 + more.length },
        argv: ["review", arg, "--rebase"],
        doneWhen: `proposal ${key} is reviewed against the current facts and code`,
      });
      const { code: _code, ...info } = change;
      throw new FlareplanError("E_REVISION_CONFLICT", { ...info, fix }, more);
    }
  }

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
  if (hasKey && opts.rebase) {
    const cited = p.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence));
    const now = currentBase({ facts: cited.flatMap((ev) => ("fact" in ev ? [ev.fact] : [])), code: cited.flatMap((ev) => ("code" in ev ? [ev.code] : [])) }, model);
    await writeBase(root, key, { version: 1, requirement: p.requirements[0]!, created_at: opts.now, ...now });
  }
  return { decision, ...(await checkAndWriteAdr(root, model, decision, opts.lang ?? "en")) };
}

/** Checks the model with this decision in it and writes the decision's ADR from the same results. */
export async function checkAndWriteAdr(root: StateRoot, model: Model, decision: Decision, lang: MadrLang): Promise<{ results: CheckResult[]; actions: Action[]; adr: string }> {
  const m = { ...model, decisions: [...model.decisions.filter((d) => d.id !== decision.id), decision] };
  const results = await runChecks(m, ALL_RULES, fileCheckCache(root));
  return { results, actions: actionsOf(results), adr: await writeAdr(root, decision, m, lang, results) };
}
