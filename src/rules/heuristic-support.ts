import { makeAction } from "../core/actions.ts";
import type { Action } from "../core/schema/actions.ts";
import type { EvidenceRef, Scope } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision, Obligation } from "../core/schema/records.ts";
import { type ObligationKind, obligationFile, obligationKey } from "./templates.ts";
import { result, type Rule } from "./types.ts";

/** Capability IDs that mean "exactly one writer wins" (catalog/capabilities.json). */
export const ATOMIC_CAPS: ReadonlySet<string> = new Set(["single-winner", "atomic-conditional-write"]);

export const MAX_REFS = 5;

export const factRefs = (...ids: string[]): EvidenceRef[] => ids.map((id) => ({ type: "fact", id }) as EvidenceRef);

/** The file part of a code fact key (`<kind>:<path>#<fn>`). */
export const fileOfKey = (key: string): string => key.slice(key.indexOf(":") + 1, key.lastIndexOf("#"));

export function codeScope(m: Model): Scope {
  return { examined: [`code snapshot ${m.code.id}`], not_examined: m.code.scope.not_examined };
}

/** A non-literal part of the config was not read, so a rule must not treat it as absent. */
export function configScope(m: Model): Scope {
  return {
    examined: m.config ? [m.config.file] : [],
    not_examined: (m.config?.dynamic ?? []).map((d) => ({ item: d.path.slice(0, 300), reason: "unsupported_syntax" as const })),
  };
}

type Proof =
  | { s: "none" }
  | { s: "open" | "weak" | "stale"; d: Decision; o: Obligation }
  | { s: "passed" | "failed"; d: Decision; o: Obligation; run: NonNullable<Obligation["last_run"]> };

const DEAD: ReadonlySet<Decision["status"]> = new Set(["rejected", "deprecated", "superseded"]);
const ORDER = ["passed", "failed", "weak", "stale", "open"] as const;

/** The state of the proof obligation for (kind, subject): the best one among the selected candidates' obligations. */
function findProof(m: Model, kind: ObligationKind, subject: string): Proof {
  const key = `OBL-${obligationKey(kind, subject)}-`;
  const file = obligationFile(kind, subject);
  const codeFile = fileOfKey(subject);
  const found: Proof[] = [];
  for (const d of m.decisions) {
    if (DEAD.has(d.status)) continue;
    for (const o of d.obligations) {
      if (o.candidate !== d.selected || !(o.id.startsWith(key) || o.test.file === file)) continue;
      const run = o.last_run;
      if (o.status === "failed" && run && run.exit_code !== 0 && run.tests_counted >= 1) {
        found.push({ s: "failed", d, o, run });
      } else if (o.status === "passed" && run && run.exit_code === 0 && run.tests_counted >= 1) {
        // A pass counts only for the code it ran on: the decision must record this file's digest and it must still match.
        const now = m.code.files.find((f) => f.path === codeFile)?.digest;
        if (now === undefined || d.deps.code[codeFile] !== now) found.push({ s: "stale", d, o });
        else if (o.strength === "strong" && run.negative_control === "failed_as_expected") found.push({ s: "passed", d, o, run });
        else found.push({ s: "weak", d, o });
      } else {
        found.push({ s: "open", d, o });
      }
    }
  }
  return ORDER.map((s) => found.find((p) => p.s === s)).find((p) => p !== undefined) ?? { s: "none" };
}

export interface Finding {
  kind: ObligationKind;
  /** A code fact key; it names the obligation file. */
  subject: string;
  /** `next --for <REQ>` fetches the template for this requirement. */
  forReq?: string;
  /** Static-match outcome. It is `unknown` or `fail`, never `pass`. */
  status: "unknown" | "fail";
  severity: CheckResult["severity"];
  message: string;
  evidence: EvidenceRef[];
  scope: Scope;
  /** Actions that belong to the finding itself, e.g. link_code. */
  actions?: Action[];
  /** false: a passing test cannot overturn this finding (it rests on a documented limit, not on a pattern). */
  canPass?: boolean;
}

/**
 * Turns a static finding into a result. The only way to `pass` is a strong, current, passing obligation run
 * (provenance tested); a failed run is a tested fail; anything weaker stays at the static status with an action.
 */
export function withProof(rule: Rule, m: Model, f: Finding): CheckResult {
  const proof = findProof(m, f.kind, f.subject);
  const base = { subject: f.subject, freshness: "current" as const, scope: f.scope };
  const attest = (p: Exclude<Proof, { s: "none" }>, template: string) =>
    makeAction(`${rule.id}:${f.subject}`, {
      kind: "run_obligation",
      actor: "agent",
      blocking: [p.d.id],
      template,
      params: { kind: f.kind },
      argv: ["attest", p.o.id],
      doneWhen: `${p.o.id} has a current passing run whose negative control fails as expected`,
    });
  if (proof.s === "passed" && f.canPass !== false) {
    return result(rule, {
      ...base,
      status: "pass",
      provenance: "tested",
      severity: "info",
      message: `${f.message} A registered test of this code passed, and its negative control failed as expected.`,
      evidence: [...f.evidence, { type: "test", obligation: proof.o.id, run: proof.run.run }],
      actions: [],
    });
  }
  if (proof.s === "failed") {
    return result(rule, {
      ...base,
      status: "fail",
      provenance: "tested",
      severity: f.severity,
      message: `${f.message} A registered test of this code failed.`,
      evidence: [...f.evidence, { type: "test", obligation: proof.o.id, run: proof.run.run }],
      actions: [attest(proof, "obligation_failed")],
    });
  }
  const proofAction: Action[] =
    proof.s === "none"
      ? [
          makeAction(`${rule.id}:${f.subject}`, {
            kind: "run_obligation",
            actor: "agent",
            template: "obligation_missing",
            params: { kind: f.kind },
            argv: f.forReq ? ["next", "--for", f.forReq] : ["next"],
            doneWhen: `an obligation of kind ${f.kind} for this code has a current passing run with a failing negative control`,
          }),
        ]
      : proof.s === "passed"
        ? [] // canPass is false: the finding stands, and the test adds nothing to act on.
        : [attest(proof, proof.s === "open" ? "obligation_not_run" : proof.s === "weak" ? "obligation_weak" : "obligation_stale")];
  const note = proof.s === "weak" ? " A test passed but its negative control did not fail as expected, so it proves nothing." : proof.s === "stale" ? " A test passed on an earlier version of this code." : "";
  const actions = [...(f.actions ?? []), ...proofAction];
  return result(rule, {
    ...base,
    status: f.status,
    freshness: proof.s === "stale" ? "stale" : "current",
    provenance: "inferred",
    severity: f.severity,
    message: f.message + note,
    evidence: f.evidence,
    actions,
  });
}
