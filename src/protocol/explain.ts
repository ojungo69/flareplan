import { evaluatePredicate, type PredicateStatus } from "../changes/predicates.ts";
import { type Digest, digest, digestText } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot } from "../core/paths.ts";
import { CodeKey } from "../core/schema/common.ts";
import type { Predicate } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { Decision, DecisionDeps, Obligation } from "../core/schema/records.ts";
import { ALL_RULES } from "../rules/index.ts";
import { isSecretsFile, testLabel } from "./attest.ts";

// flareplan explain DEC: why the decision was made, whether its reconsider-when conditions fired, and what is
// still unproven. It reads only; nothing here is a new judgement.

const MAX_DEP_BYTES = 1024 * 1024;

/** A code dependency is a code fact key (`<kind>:<path>#<fn>`) or a file path such as a registered test. */
const depFile = (key: string) => (CodeKey.safeParse(key).success ? key.slice(key.indexOf(":") + 1, key.lastIndexOf("#")) : key);

/**
 * The current value of each dependency the decision recorded, computed the way review records it. A dependency
 * that no longer exists is left out, so it reads as changed, never as unchanged.
 */
export function currentDeps(d: Decision, m: Model, files: ReadonlyMap<string, Digest>): DecisionDeps {
  const pick = (keys: string[], value: (k: string) => Digest | undefined) =>
    Object.fromEntries(keys.flatMap((k) => {
      const v = value(k);
      return v === undefined ? [] : [[k, v] as const];
    }));
  return {
    requirements: pick(Object.keys(d.deps.requirements), (id) => m.requirements.find((r) => r.id === id)?.digest),
    facts: pick(Object.keys(d.deps.facts), (id) => {
      const f = m.facts.get(id);
      // As review records it: a fact changes when its quote or context changes (spec §7.1).
      return f && digest({ quote: f.quote_digest, context: f.context_digest });
    }),
    code: pick(Object.keys(d.deps.code), (k) => files.get(depFile(k))),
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
  for (const key of Object.keys(d.deps.code)) {
    const path = depFile(key);
    // A record naming a secrets file never makes FlarePlan read it; left out, it reads as changed.
    if (files.has(path) || isSecretsFile(path)) continue;
    try {
      files.set(path, digestText(await readFileCapped(await safePath(root.repo, path), MAX_DEP_BYTES)));
    } catch (e) {
      // shortcut: a file that is gone, a symlink or too large is left out and so reads as changed; a symlink whose
      // target is unchanged would need following, which state reads never do.
      if (!(e instanceof FlareplanError)) throw e;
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
  /** null when it never ran. `where` says whether this machine has the run: one only in the repository ran elsewhere. */
  last_run: { at: string; exit_code: number; tests_counted: number; negative_control: string; reason: string | null; where: "here" | "elsewhere, not run here" | "unknown" } | null;
}

export interface Explanation {
  decision: { id: string; title: string; status: Decision["status"]; review: Decision["review"]; selected: string };
  why: string[];
  reconsider_when: { candidate: string; predicate: Predicate; status: PredicateStatus }[];
  /** Obligations of the selected candidate that are neither strongly passed nor waived by a person. */
  open_obligations: string[];
  obligations: ObligationView[];
}

const refs = (ev: { fact?: string; code?: string; observation?: string }[]) =>
  ev.length === 0 ? "" : ` [${ev.map((e) => e.fact ?? e.code ?? e.observation).join(", ")}]`;

/** What the stored counts say about a run; FlarePlan never keeps the output itself. */
function runReason(o: Obligation): string | null {
  const r = o.last_run;
  if (!r) return null;
  if (r.exit_code === -1) return "killed";
  if (r.tests_counted === 0) return "zero_tests";
  return r.exit_code === 0 ? null : "tests_failed";
}

export function explainDecision(d: Decision, m: Model, opts: { files?: ReadonlyMap<string, Digest>; localRuns?: ReadonlySet<string> } = {}): Explanation {
  const selected = d.candidates.find((c) => c.key === d.selected);
  // Claims and judgments are the agent's reasoning (provenance inferred), quoted as recorded, never re-judged here.
  const why = [
    `context: ${d.context}`,
    ...(d.drivers.length > 0 ? [`drivers: ${d.drivers.join("; ")}`] : []),
    `selected ${d.selected}: ${selected?.title ?? "(candidate missing from the decision)"}`,
    ...(selected?.claims ?? []).map((c) => `${c.verdict} ${c.about} (by ${c.by}, ${c.provenance}): ${c.text}${refs(c.evidence)}`),
    ...d.judgments
      .filter((j) => j.about.candidate === d.selected)
      .map((j) => `judgment ${j.verdict} ${j.about.requirement} (by agent, inferred; ${j.accepted ? "accepted" : `not accepted${j.reason ? `: ${j.reason}` : ""}`}): ${j.reasoning}`),
    ...d.not_selected.map((n) => `${n.state} ${n.candidate}: ${n.reason}`),
  ];
  const cur = currentDeps(d, m, opts.files ?? new Map(m.code.files.map((f) => [f.path, f.digest])));
  const reconsider = d.not_selected.flatMap((n) => n.reconsider_when.map((p) => ({ candidate: n.candidate, predicate: p, status: evaluatePredicate(p, d.deps, cur, m) })));
  const mine = d.obligations.filter((o) => o.candidate === d.selected);
  const where = (run: Digest): "here" | "elsewhere, not run here" | "unknown" => (opts.localRuns === undefined ? "unknown" : opts.localRuns.has(run) ? "here" : "elsewhere, not run here");
  return {
    decision: { id: d.id, title: d.title, status: d.status, review: d.review, selected: d.selected },
    why,
    reconsider_when: reconsider,
    open_obligations: mine.filter((o) => o.status !== "waived" && !(o.status === "passed" && o.strength === "strong")).map((o) => o.id),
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
        reason: runReason(o),
        where: where(o.last_run.run),
      },
    })),
  };
}
