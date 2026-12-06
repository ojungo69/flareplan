import { makeAction } from "../core/actions.ts";
import { type Digest, digest } from "../core/canonical.ts";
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

/** The file of a code key when the code scan skipped it, or a directory above it: the key's absence says nothing then. */
export function notExaminedFile(m: Model, key: string): string | null {
  const file = fileOfKey(key);
  return m.code.scope.not_examined.some(({ item }) => file === item || file.startsWith(`${item}/`)) ? file : null;
}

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
  | { s: "open" | "weak"; d: Decision; o: Obligation }
  /** `failed`: how the run on the earlier code ended, so the note does not call a failure a pass. */
  | { s: "stale"; d: Decision; o: Obligation; failed: boolean; /** the decision no longer records the code or test as they are: attest cannot clear it, a review can */ rereview: boolean }
  | { s: "passed" | "failed"; d: Decision; o: Obligation; run: NonNullable<Obligation["last_run"]> };

const DEAD: ReadonlySet<Decision["status"]> = new Set(["rejected", "deprecated", "superseded"]);
// A current failure outranks any pass: two live obligations for one subject must not hide the failing one.
const ORDER = ["failed", "passed", "weak", "stale", "open"] as const;

// review records each cited code key with the digest of the file that holds it (protocol/review.ts depsOf), and a
// plain path may be recorded too. Any of them names the file content the decision was made on.
function recordedFileDigest(d: Decision, subject: string, codeFile: string): string | undefined {
  const code = d.deps.code;
  if (code[subject] !== undefined) return code[subject];
  if (code[codeFile] !== undefined) return code[codeFile];
  return Object.entries(code).find(([k]) => k.includes(":") && k.includes("#") && fileOfKey(k) === codeFile)?.[1];
}

/**
 * The content of every file the code scan sees now, or undefined when a file the decision's recorded code deps cite by
 * key is gone or was not scanned. attest records it on the run, and findProof compares it, so a run counts only for the
 * code it ran on: reverting a file to the recorded version does not bring back a run made on another one, and an edit
 * to a helper the decision does not cite is seen too (the scan has no import edges to narrow it to the subject's).
 */
export function depsDigest(m: Model, d: Decision): Digest | undefined {
  for (const k of Object.keys(d.deps.code)) {
    // a plain path outside the scan (a registered test) cannot be seen here
    if (k.includes(":") && k.includes("#") && !m.code.files.some((f) => f.path === fileOfKey(k))) return undefined;
  }
  return digest(m.code.files.map((f) => [f.path, f.digest]).sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)));
}

/** The test file is in the scan and differs from the one the obligation registered. */
const testChanged = (m: Model, o: Obligation) => {
  const now = m.code.files.find((f) => f.path === o.test.file)?.digest;
  return now !== undefined && now !== o.test.file_digest;
};

/** The state of the proof obligation for (kind, subject): the most telling one among the selected candidates' obligations. */
function findProof(m: Model, kind: ObligationKind, subject: string): Proof {
  const key = `OBL-${obligationKey(kind, subject)}-`;
  const file = obligationFile(kind, subject);
  const codeFile = fileOfKey(subject);
  const now = m.code.files.find((f) => f.path === codeFile)?.digest;
  const found: Proof[] = [];
  for (const d of m.decisions) {
    if (DEAD.has(d.status)) continue;
    for (const o of d.obligations) {
      if (o.candidate !== d.selected || !(o.id.startsWith(key) || o.test.file === file)) continue;
      const run = o.last_run;
      const failed = o.status === "failed" && run && run.exit_code !== 0 && run.tests_counted >= 1;
      const passed = o.status === "passed" && run && run.exit_code === 0 && run.tests_counted >= 1;
      if (!run || !(failed || passed)) found.push({ s: "open", d, o });
      // A run counts only for the code it ran on: the decision must record this file's digest and it must still match,
      // the run must be of the files the decision records, and the registered test must be the one now in the repository.
      else if (now === undefined || recordedFileDigest(d, subject, codeFile) !== now || testChanged(m, o)) found.push({ s: "stale", d, o, failed: !!failed, rereview: true });
      else {
        // A cited file that is gone can only be cleared by a review, which records the deps again; any other change is cleared by running the test again.
        const ran = depsDigest(m, d);
        if (run.code_digest === undefined || run.code_digest !== ran) found.push({ s: "stale", d, o, failed: !!failed, rereview: ran === undefined });
        else if (failed) found.push({ s: "failed", d, o, run });
        else if (o.strength === "strong" && run.negative_control === "failed_as_expected") found.push({ s: "passed", d, o, run });
        else found.push({ s: "weak", d, o });
      }
    }
  }
  return ORDER.map((s) => found.find((p) => p.s === s)).find((p) => p !== undefined) ?? { s: "none" };
}

/** What a passing obligation of each kind showed, for the pass message (never the hazard the rule looks for). */
const SHOWN: Record<ObligationKind, string> = {
  "concurrent-claims": "exactly one of many concurrent claims for the same thing wins",
  "duplicate-delivery": "a message delivered twice has the effect of one",
  "batch-partial-failure": "a failing message makes only that message be delivered again",
  "propagation-measure": "a flag change was seen from another location within the time the test allows",
};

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
  /** The tightest requirement limit in seconds; a test passes it only when it declares a limit at most this long. */
  maxSeconds?: number;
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
  // A stale proof whose decision records other code or another test is cleared by a review that records the current
  // ones; running the test again would only be stale again.
  const rereview = (p: Extract<Proof, { s: "stale" }>) =>
    makeAction(`${rule.id}:${f.subject}`, {
      kind: "resolve_conflict",
      actor: "agent",
      blocking: [p.d.id],
      template: "obligation_stale_decision",
      params: { existing: p.d.id, expect_revision: p.d.revision },
      argv: ["review", "<proposal.json>"],
      doneWhen: `the proposal names decision.existing ${p.d.id} with expect_revision, and the decision records the current digest of ${fileOfKey(f.subject)}${testChanged(m, p.o) ? ` and the registered test ${p.o.test.file}` : ""}`,
    });
  // A test written for a longer limit than the requirement's says nothing about the requirement's.
  const limitNotCovered = proof.s === "passed" && f.maxSeconds !== undefined && !(proof.run.bound_checked && typeof proof.run.max_seconds === "number" && proof.run.max_seconds <= f.maxSeconds);
  if (proof.s === "passed" && f.canPass !== false && !limitNotCovered) {
    return result(rule, {
      ...base,
      status: "pass",
      provenance: "tested",
      severity: "info",
      message: `A registered test showed that ${SHOWN[f.kind]}, and its negative control failed as expected.`,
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
    proof.s === "none" || limitNotCovered
      ? [
          makeAction(`${rule.id}:${f.subject}`, {
            kind: "run_obligation",
            actor: "agent",
            template: "obligation_missing",
            params: { kind: f.kind },
            argv: f.forReq ? ["next", "--for", f.forReq] : ["next"],
            doneWhen: `an obligation of kind ${f.kind} for this code has a current passing run with a failing negative control${f.maxSeconds === undefined ? "" : ` and a passing propagation assertion with a bound of at most ${f.maxSeconds} seconds`}`,
          }),
        ]
      : proof.s === "passed"
        ? [] // canPass is false: the finding stands, and the test adds nothing to act on.
        : [proof.s === "stale" && proof.rereview ? rereview(proof) : attest(proof, proof.s === "open" ? "obligation_not_run" : proof.s === "weak" ? "obligation_weak" : "obligation_stale")];
  const note =
    limitNotCovered ? " A test passed, but the run did not establish an assertion with a limit as short as the requirement's."
    : proof.s === "weak" ? " A test passed but its negative control did not fail as expected, so it proves nothing."
    : proof.s === "stale" ? ` A test ${proof.failed ? "failed" : "passed"} on an earlier version of this code.`
    : "";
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
