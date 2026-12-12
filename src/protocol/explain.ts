import { evaluateCondition, type PredicateStatus } from "../changes/predicates.ts";
import { type Digest, digest, digestText } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot } from "../core/paths.ts";
import { CodeKey } from "../core/schema/common.ts";
import type { Predicate } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { Decision, DecisionDeps, DecisionJudgment, Obligation } from "../core/schema/records.ts";
import { obligationCurrent } from "../rules/heuristic-support.ts";
import { ALL_RULES } from "../rules/index.ts";
import { isSecretsFile, runLocation, shownRemoteAllowed, testLabel } from "./attest.ts";
import { normalizeCodeGlob, normalizeCodePath } from "./code-watch.ts";
import { currentAcceptance } from "./acceptance.ts";

// flareplan explain DEC: why the decision was made, whether its reconsider-when conditions fired, and what is
// still unproven. It reads only; nothing here is a new judgement.

const MAX_DEP_BYTES = 1024 * 1024;
const DEAD: ReadonlySet<Decision["status"]> = new Set(["rejected", "deprecated", "superseded"]);

/** A code dependency is a code fact key (`<kind>:<path>#<fn>`) or a file path such as a registered test. */
const depFile = (key: string, registeredTests?: ReadonlySet<string>) =>
  !registeredTests?.has(key) && CodeKey.safeParse(key).success ? key.slice(key.indexOf(":") + 1, key.lastIndexOf("#")) : key;

/**
 * The current value of each dependency the decision recorded, computed the way review records it. A dependency
 * that no longer exists is left out, so it reads as changed, never as unchanged: a code key counts only while the
 * snapshot still has it, as in changes/predicates.ts.
 */
export function currentDeps(d: Decision, m: Model, files: ReadonlyMap<string, Digest>): DecisionDeps {
  const pick = (keys: string[], value: (k: string) => Digest | undefined) =>
    Object.fromEntries(keys.flatMap((k) => {
      const v = value(k);
      return v === undefined ? [] : [[k, v] as const];
    }));
  const codeKeys = new Set(m.code.facts.map((f) => f.key));
  const registeredTests = new Set((d.obligations ?? []).map((o) => o.test.file));
  return {
    requirements: pick(Object.keys(d.deps.requirements), (id) => m.requirements.find((r) => r.id === id)?.digest),
    facts: pick(Object.keys(d.deps.facts), (id) => {
      const f = m.facts.get(id);
      // As review records it: a fact changes when its quote or context changes (spec §7.1).
      return f && digest({ quote: f.quote_digest, context: f.context_digest });
    }),
    code: pick(Object.keys(d.deps.code), (k) => {
      if (!registeredTests.has(k) && CodeKey.safeParse(k).success && !codeKeys.has(k)) return undefined;
      const f = depFile(k, registeredTests);
      return files.get(f) ?? files.get(normalizeCodePath(f) ?? f);
    }),
    snapshot: m.account?.id ?? null,
    rules: Object.fromEntries(ALL_RULES.map((r) => [r.id, r.version])),
  };
}

/**
 * File digests for the decision's code dependencies: the code snapshot's, plus files it does not cover (such as
 * registered tests) read from the repository.
 */
export async function depFiles(root: StateRoot, d: Decision, m: Model): Promise<Map<string, Digest>> {
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const registeredTests = new Set((d.obligations ?? []).map((o) => o.test.file));
  for (const key of Object.keys(d.deps.code)) {
    const path = depFile(key, registeredTests);
    // A record naming a secrets file never makes FlarePlan read it; left out, it reads as changed.
    if (files.has(path) || files.has(normalizeCodePath(path) ?? path) || isSecretsFile(path)) continue;
    try {
      files.set(path, digestText(await readFileCapped(await safePath(root.repo, path), MAX_DEP_BYTES)));
    } catch (e) {
      if (!(e instanceof FlareplanError) && typeof (e as NodeJS.ErrnoException | null)?.code !== "string") throw e;
      // File gone, unreadable, symlink or too large: omitted here so evaluatePredicate checks absentWatchedPaths.
    }
  }
  return files;
}

export interface ObligationView {
  id: string;
  statement: string;
  level: number;
  status: Obligation["status"];
  strength: Obligation["strength"];
  test: { runner: string; file: string; label: string };
  waived_reason?: string;
  /**
   * null when it never ran. `where` says whether this machine has the run: one only in the repository ran elsewhere.
   * `remote_allowed`: what the user let it reach with --allow-remote (none: FlarePlan saw nothing that needs it, which
   * is not "touched nothing remote"); null for a run recorded before FlarePlan kept this.
   */
  last_run: {
    at: string;
    exit_code: number;
    tests_counted: number;
    negative_control: string;
    reason: string | null;
    where: "here" | "elsewhere, not run here" | "unknown";
    remote_allowed: string[] | null;
  } | null;
}

export interface Explanation {
  decision: { id: string; revision: Decision["revision"]; title: string; status: Decision["status"]; review: Decision["review"]; selected: string };
  why: string[];
  reconsider_when: { candidate: string; predicate: Predicate; status: PredicateStatus }[];
  /** Obligations of the selected candidate that are neither strongly passed nor waived by a person. */
  open_obligations: string[];
  obligations: ObligationView[];
}

const refs = (ev: { fact?: string; code?: string; observation?: string }[]) =>
  ev.length === 0 ? "" : ` [${ev.map((e) => e.fact ?? e.code ?? e.observation).join(", ")}]`;

/**
 * `localRuns`: the runs this machine recorded, each with its recorded reason (null: it passed). The reason of a run
 * made elsewhere is not in the repository, and guessing it from the counts would mislabel it.
 */
export function explainDecision(d: Decision, m: Model, opts: { files?: ReadonlyMap<string, Digest>; absent?: ReadonlySet<string>; localRuns?: ReadonlyMap<string, string | null> } = {}): Explanation {
  const selected = d.candidates.find((c) => c.key === d.selected);
  // FlarePlan's acceptance was judged against the facts as they were then; a cited fact may have gone stale since.
  const accepted = (j: DecisionJudgment) => {
    if (!j.accepted) return `not accepted${j.reason ? `: ${j.reason}` : ""}`;
    const now = currentAcceptance(j, d, m);
    return now.accepted ? "accepted" : `accepted when recorded, not accepted now: ${now.reason}`;
  };
  // Claims and judgments are the agent's reasoning (provenance inferred), quoted as recorded, never re-judged here.
  const why = [
    `context: ${d.context}`,
    ...(d.drivers.length > 0 ? [`drivers: ${d.drivers.join("; ")}`] : []),
    `selected ${d.selected}: ${selected?.title ?? "(candidate missing from the decision)"}`,
    ...(selected?.claims ?? []).map((c) => `${c.verdict} ${c.about} (by ${c.by}, ${c.provenance}): ${c.text}${refs(c.evidence)}`),
    ...d.judgments
      .filter((j) => j.about.candidate === d.selected)
      .map((j) => `judgment ${j.verdict} ${j.about.requirement} (by agent, inferred; ${accepted(j)}): ${j.reasoning}`),
    ...d.not_selected.map((n) => `${n.state} ${n.candidate}: ${n.reason}`),
  ];
  const cur = currentDeps(d, m, opts.files ?? new Map(m.code.files.map((f) => [f.path, f.digest])));
  const obligationTests = new Set(d.obligations.flatMap((o) => (o.test?.file ? [normalizeCodeGlob(o.test.file) ?? o.test.file] : [])));
  const reconsider = d.not_selected.flatMap((n) =>
    n.reconsider_when.map((p) => ({ candidate: n.candidate, predicate: p, status: evaluateCondition(d, n.candidate, p, d.deps, cur, m, opts.absent, obligationTests) })),
  );
  const mine = d.obligations.filter((o) => o.candidate === d.selected);
  const isDead = DEAD.has(d.status);
  const where = (run: Digest) => runLocation(opts.localRuns, run);
  return {
    decision: { id: d.id, revision: d.revision, title: d.title, status: d.status, review: d.review, selected: d.selected },
    why,
    reconsider_when: reconsider,
    open_obligations: mine.filter((o) =>
      o.status !== "waived" && (isDead ? !(o.status === "passed" && o.strength === "strong") : !obligationCurrent(m, d, o, opts.files).current),
    ).map((o) => o.id),
    obligations: mine.map((o) => ({
      id: o.id,
      statement: o.statement,
      level: o.level,
      status: o.status,
      strength: o.strength,
      test: { runner: o.test.runner, file: o.test.file, label: testLabel(o) },
      ...(o.waived_reason === undefined ? {} : { waived_reason: o.waived_reason }),
      last_run: o.last_run && {
        at: o.last_run.at,
        exit_code: o.last_run.exit_code,
        tests_counted: o.last_run.tests_counted,
        negative_control: o.last_run.negative_control,
        reason: opts.localRuns?.has(o.last_run.run) ? (opts.localRuns.get(o.last_run.run) ?? null) : "not recorded here",
        where: where(o.last_run.run),
        remote_allowed: o.last_run.remote_allowed ? shownRemoteAllowed(o.last_run.remote_allowed) : null,
      },
    })),
  };
}
