import * as z from "zod";
import { Action } from "./actions.ts";
import {
  AnyId,
  CodeKey,
  DecId,
  Digest,
  EvidenceRef,
  Freshness,
  ImpId,
  IsoDateTime,
  Key,
  OblId,
  Provenance,
  RelPath,
  ReqId,
  Scope,
  Severity,
  SfId,
  SnapId,
  Status,
} from "./common.ts";
import { CandidateInput, ClaimInput, Judgment, Level, NegativeControl, NotSelected, Predicate, RequirementInput } from "./inputs.ts";

export const UpdatedBy = z.enum(["agent", "human", "flareplan"]);
export type UpdatedBy = z.infer<typeof UpdatedBy>;

export const RecordKind = z.enum(["SourceFact", "Decision", "ChangeImpact"]);
export type RecordKind = z.infer<typeof RecordKind>;

/** Common frame of every tool-written ledger record. `revision` hashes the record without `revision` itself. */
export const RecordEnvelope = z.object({
  kind: RecordKind,
  schema_version: z.literal(1),
  id: AnyId,
  revision: Digest,
  parent_revision: Digest.nullable(),
  updated_at: IsoDateTime,
  updated_by: UpdatedBy,
});
export type RecordEnvelope = z.infer<typeof RecordEnvelope>;

export const SourceFact = RecordEnvelope.extend({
  kind: z.literal("SourceFact"),
  id: SfId,
  url: z.string(),
  section: z.string(),
  quote: z.string().max(600),
  context: z.string().max(1500),
  claim: z.string().max(400),
  applies_to: z.string(),
  fetched_at: IsoDateTime,
  context_digest: Digest,
  quote_digest: Digest,
  freshness: Freshness,
  /** Tracks confirmed recoveries across syncs, even when nobody ran changes while the fact was current. */
  freshness_episode: z.strictObject({ regressed: z.boolean(), recoveries: z.int().nonnegative() }).optional(),
  needs_review: z.boolean(),
  suspicious_content: z.boolean(),
  review: z.enum(["unreviewed", "reviewed"]),
  origin: z.enum(["seed", "added"]),
  /** A person's resolution of a conflict (`facts resolve`, spec §8.3): this fact lost to `kept` and no longer counts. */
  set_aside: z.object({ at: IsoDateTime, kept: SfId, reason: z.string().min(1).max(300) }).optional(),
  /** A person's retirement of a stale or unavailable fact (`facts retire`). */
  retired: z.object({ at: IsoDateTime, reason: z.string().min(1).max(300) }).optional(),
});
export type SourceFact = z.infer<typeof SourceFact>;

/** Computed from inputs/requirements/*.yaml; never stored in the ledger. */
export const Requirement = z.object({ id: ReqId, digest: Digest, input: RequirementInput, file: RelPath });
export type Requirement = z.infer<typeof Requirement>;

export const Claim = ClaimInput.extend({ by: z.enum(["agent", "flareplan"]), provenance: Provenance });
export type Claim = z.infer<typeof Claim>;

export const ObligationRun = z.object({
  run: Digest,
  at: IsoDateTime,
  exit_code: z.int(),
  tests_counted: z.int(),
  output_digest: Digest,
  inputs_digest: Digest,
  negative_control: z.enum(["failed_as_expected", "passed_unexpectedly", "not_run"]),
  /** The run happened on this machine (attest records only such runs). It says where, not that nothing remote was touched. */
  local: z.boolean(),
  /** The content of every file the decision's recorded code deps name, when the test ran; a run without it is not tied to any code. */
  code_digest: Digest.optional(),
  /** The limit claimed by a legacy run or the bound checked for a passing propagation test. */
  max_seconds: z.number().nonnegative().nullable().optional(),
  /** The passed test reached the matching propagation assertion. Earlier declaration-only runs lack this. */
  bound_checked: z.literal(true).optional(),
  /** How the bound was checked. Earlier native checks did not require an immutable measurement. */
  bound_check: z.enum(["native_comparison", "immutable_native_comparison"]).optional(),
  /**
   * What the user let the run reach with --allow-remote: binding names and, for a level-2 or level-3 obligation, the
   * obligation itself. Empty when FlarePlan saw nothing that needs it; a test's own cf or fetch call is not visible to
   * it. Absent in runs recorded before FlarePlan kept this.
   */
  remote_allowed: z.array(z.string()).optional(),
});
export type ObligationRun = z.infer<typeof ObligationRun>;

export const Obligation = z.object({
  id: OblId,
  candidate: Key,
  statement: z.string(),
  level: Level,
  /** A structured test reference; a command string is never stored (spec §9.5). */
  test: z.object({ runner: z.string(), file: RelPath, file_digest: Digest, args: z.array(z.string()) }),
  negative_control: NegativeControl.nullable(),
  status: z.enum(["open", "passed", "failed", "waived"]),
  last_run: ObligationRun.nullable(),
  strength: z.enum(["none", "weak", "strong"]),
  reviewed_by_human: z.boolean(),
  /** Why a person waived it (`obligation waive --reason`); a waiver is never a proof. */
  waived_reason: z.string().min(1).max(500).optional(),
});
export type Obligation = z.infer<typeof Obligation>;

export const DecisionDeps = z.object({
  requirements: z.record(ReqId, Digest),
  facts: z.record(SfId, Digest),
  code: z.record(z.union([CodeKey, RelPath]), Digest),
  code_globs: z.record(z.string().max(200), Digest.nullable()).optional(),
  /** Version of the `code_globs` matcher (2 = normalized globs); absent on legacy records written before normalization. */
  code_globs_version: z.literal(2).optional(),
  /** Paths in `code` matching a watched glob that were outside the code snapshot's scanned files when recorded. */
  unscanned_code: z.array(RelPath).optional(),
  snapshot: SnapId.nullable(),
  rules: z.record(z.string(), z.int()),
});
export type DecisionDeps = z.infer<typeof DecisionDeps>;

export const DecisionCandidate = CandidateInput.extend({ claims: z.array(Claim) });
export type DecisionCandidate = z.infer<typeof DecisionCandidate>;

export const DecisionJudgment = Judgment.extend({ accepted: z.boolean(), reason: z.string().nullable() });
export type DecisionJudgment = z.infer<typeof DecisionJudgment>;

/** A judgment of a manual condition lasts at most this many days, like a suppression: nothing is permanent (spec §12). */
export const MAX_CONDITION_REVIEW_DAYS = 90;

/** The last day (UTC, YYYY-MM-DD) a judgment made on `day` may hold. */
export const conditionReviewCap = (day: string): string =>
  new Date(Date.parse(day.slice(0, 10)) + MAX_CONDITION_REVIEW_DAYS * 86_400_000).toISOString().slice(0, 10);

/**
 * A person's judgment of one manual reconsider-when condition of a not-selected candidate (`decision judge`; decision 1
 * of docs/superpowers/specs/2026-12-10-decisions.md). It is keyed by the condition's text digest, so an edited
 * condition is judged again, and it holds through `valid_until`.
 */
export const ConditionReview = z
  .strictObject({
    candidate: Key,
    condition_digest: Digest,
    verdict: z.enum(["holds", "does_not_hold"]),
    judged_at: IsoDateTime,
    valid_until: z.iso.date(),
  })
  .refine((r) => r.valid_until <= conditionReviewCap(r.judged_at), { message: `a valid_until within ${MAX_CONDITION_REVIEW_DAYS} days of judged_at` });
export type ConditionReview = z.infer<typeof ConditionReview>;

export const Decision = RecordEnvelope.extend({
  kind: z.literal("Decision"),
  id: DecId,
  key: Key,
  title: z.string(),
  status: z.enum(["proposed", "accepted", "rejected", "deprecated", "superseded"]),
  review: z.enum(["draft", "reviewed"]),
  requirements: z.array(ReqId),
  context: z.string(),
  drivers: z.array(z.string()),
  candidates: z.array(DecisionCandidate),
  selected: Key,
  not_selected: z.array(NotSelected),
  obligations: z.array(Obligation),
  deps: DecisionDeps,
  inputs_digest: Digest,
  judgments: z.array(DecisionJudgment),
  /** Written only by `decision judge`; absent on every other decision, which reads as none. */
  condition_reviews: z.array(ConditionReview).optional(),
});
export type Decision = z.infer<typeof Decision>;

export const CheckResult = z
  .object({
    rule: z.string(),
    rule_version: z.int(),
    rule_kind: z.enum(["deterministic", "heuristic"]),
    subject: z.string().max(300),
    status: Status,
    freshness: Freshness,
    provenance: Provenance,
    severity: Severity,
    message: z.string().max(500),
    evidence: z.array(EvidenceRef),
    scope: Scope,
    actions: z.array(Action),
    inputs_digest: Digest,
    reused: z.boolean(),
  })
  .refine((r) => r.status !== "unknown" || r.actions.length >= 1, {
    message: "an unknown result must carry at least one action",
    path: ["actions"],
  })
  .refine((r) => !(r.rule_kind === "heuristic" && r.status === "pass") || r.provenance === "tested", {
    message: "a heuristic rule may pass only with provenance tested",
    path: ["provenance"],
  });
export type CheckResult = z.infer<typeof CheckResult>;

export const RuleStatusChanged = z.strictObject({
  // Older impacts recorded only rule and statuses. Keep those records readable.
  rule_status_changed: z.strictObject({ rule: z.string(), from: Status, to: Status, subject: z.string().max(300).optional() }),
});
export type RuleStatusChanged = z.infer<typeof RuleStatusChanged>;

export const ChangeImpact = RecordEnvelope.extend({
  kind: z.literal("ChangeImpact"),
  id: ImpId,
  decision: DecId,
  trigger: z.union([Predicate, RuleStatusChanged]),
  before: Digest.nullable(),
  after: Digest.nullable(),
  previous_reason: z.string(),
  remaining_concerns: z.array(z.string()),
  verify_with: z.array(z.string()),
  notify: z.boolean(),
  triage: z.enum(["open", "still-valid", "needs-redecision", "dismissed"]),
});
export type ChangeImpact = z.infer<typeof ChangeImpact>;

/** One line of ledger/events.jsonl. `kind` is the record kind written. */
export const LedgerEvent = z.object({
  at: IsoDateTime,
  actor: UpdatedBy,
  kind: z.string(),
  id: z.string(),
  from: Digest.nullable(),
  to: Digest.nullable(),
});
export type LedgerEvent = z.infer<typeof LedgerEvent>;
