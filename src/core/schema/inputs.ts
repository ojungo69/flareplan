import * as z from "zod";
import { CodeKey, DecId, Digest, Key, PktId, RelPath, ReqId, SfId } from "./common.ts";

// Agent-authored inputs are strict: an unknown key is an error, and parseInput reports
// id/revision/parent_revision/updated_at/updated_by/digest as E_DERIVED_FIELD.

export const Level = z.literal([0, 1, 2, 3]);
export type Level = z.infer<typeof Level>;

export const RequirementInput = z.strictObject({
  key: Key,
  title: z.string().max(200),
  statement: z.string().max(2000),
  priority: z.enum(["must", "should", "could"]),
  /** The model checks catalog IDs and the project-specific namespace when loading the requirement. */
  capabilities: z.array(z.string()),
  semantics: z.strictObject({
    slot_model: z.enum(["fixed", "arbitrary-overlap", "unknown"]).optional(),
    source_of_truth: z.enum(["d1", "durable-object", "kv", "r2", "external", "unknown"]).optional(),
    external_writers: z.array(z.string()).optional(),
    max_propagation_seconds: z.number().nullable().optional(),
    no_message_loss: z.boolean().optional(),
  }),
  links: z.strictObject({ code: z.array(CodeKey).optional() }).optional(),
  assumptions: z.array(z.string()).optional(),
  verification: z.array(z.strictObject({ level: Level, description: z.string() })).optional(),
});
export type RequirementInput = z.infer<typeof RequirementInput>;

export const Verdict = z.enum(["supports", "contradicts", "insufficient"]);
export type Verdict = z.infer<typeof Verdict>;

export const ClaimEvidence = z.union([
  z.strictObject({ fact: SfId }),
  z.strictObject({ code: CodeKey }),
  z.strictObject({ observation: z.string() }),
]);
export type ClaimEvidence = z.infer<typeof ClaimEvidence>;

export const ClaimInput = z.strictObject({
  about: ReqId,
  verdict: Verdict,
  text: z.string().max(1000),
  evidence: z.array(ClaimEvidence),
});
export type ClaimInput = z.infer<typeof ClaimInput>;

export const NegativeControl = z.strictObject({ env: z.record(z.string(), z.string()), expect: z.literal("fail") });
export type NegativeControl = z.infer<typeof NegativeControl>;

export const ObligationInput = z.strictObject({
  key: Key,
  level: Level,
  statement: z.string().max(500),
  test: z.strictObject({ runner: z.string(), file: RelPath, args: z.array(z.string()).optional() }),
  negative_control: NegativeControl.optional(),
});
export type ObligationInput = z.infer<typeof ObligationInput>;

/** Reconsider-when conditions (spec §7.1): exactly one key per object. */
export const Predicate = z.union([
  z.strictObject({ fact_changed: SfId }),
  z.strictObject({ requirement_changed: ReqId }),
  z.strictObject({ code_changed: z.string().max(200) }),
  z.strictObject({
    product_status: z.strictObject({ product: z.string(), is: z.enum(["beta", "generally-available", "deprecated"]) }),
  }),
  z.strictObject({ after: z.iso.date() }),
  z.strictObject({
    usage_over: z.strictObject({ metric: z.string(), per: z.enum(["day", "billing_cycle"]), value: z.number() }),
  }),
  z.strictObject({ plan_is: z.enum(["free", "paid"]) }),
  z.strictObject({ manual: z.string().max(300) }),
]);
export type Predicate = z.infer<typeof Predicate>;

export const CandidateKind = z.enum(["status-quo", "minimal-change", "new-service", "keep-external"]);
export type CandidateKind = z.infer<typeof CandidateKind>;

export const CandidateInput = z.strictObject({
  key: Key,
  kind: CandidateKind,
  title: z.string(),
  products: z.array(z.string()),
  claims: z.array(ClaimInput),
  obligations: z.array(ObligationInput).optional(),
});
export type CandidateInput = z.infer<typeof CandidateInput>;

export const NotSelected = z.strictObject({
  candidate: Key,
  state: z.enum(["rejected", "deferred"]),
  reason: z.string().max(1000),
  reconsider_when: z.array(Predicate),
});
export type NotSelected = z.infer<typeof NotSelected>;

export const ProposalInput = z
  .strictObject({
    proposal_version: z.literal(1),
    decision: z.strictObject({ key: Key, existing: DecId.nullable(), expect_revision: Digest.optional() }),
    title: z.string(),
    requirements: z.array(ReqId).min(1),
    context: z.string().max(4000),
    drivers: z.array(z.string()),
    candidates: z.array(CandidateInput).min(1),
    selected: Key,
    not_selected: z.array(NotSelected),
  })
  .refine((p) => p.candidates.some((c) => c.key === p.selected), {
    message: "selected must be the key of one of the candidates",
    path: ["selected"],
  });
export type ProposalInput = z.infer<typeof ProposalInput>;

export const JudgmentEvidence = z.union([
  z.strictObject({ fact: SfId, quote_used: z.string().optional() }),
  z.strictObject({ code: CodeKey }),
]);
export type JudgmentEvidence = z.infer<typeof JudgmentEvidence>;

export const Judgment = z
  .strictObject({
    about: z.strictObject({ requirement: ReqId, candidate: Key }),
    verdict: Verdict,
    reasoning: z.string().max(2000),
    evidence: z.array(JudgmentEvidence),
  })
  .refine((j) => j.verdict === "insufficient" || j.evidence.length >= 1, {
    message: "supports and contradicts need at least one evidence reference",
    path: ["evidence"],
  });
export type Judgment = z.infer<typeof Judgment>;

export const JudgmentsInput = z.strictObject({ packet: PktId, judgments: z.array(Judgment) });
export type JudgmentsInput = z.infer<typeof JudgmentsInput>;

export const EnvironmentSetting = z.strictObject({
  account: z.string(),
  deployed: z.boolean(),
  production: z.boolean().optional(),
  worker: z.string().optional(),
});
export type EnvironmentSetting = z.infer<typeof EnvironmentSetting>;

/**
 * A plain_vars entry: config.plaintext-secret's subject, <environment>.<NAME>. Either name may hold any character, dots
 * and line breaks included; neither may be empty. That is a dot with a character before and after it: the first dot
 * after the first character, then one more character (no overlapping parts, so no backtracking).
 */
export const PLAIN_VAR_KEY = /^.[^.]*\../s;
/** A queue_answers key: <environment>.<queue name>, an environment as plain_vars has it and a queue name after the last dot. */
export const QUEUE_ANSWER_KEY = /^.+\.[A-Za-z0-9_-]{1,63}$/s;

/** .flareplan/flareplan.yaml (spec §6.6). Account labels only; raw account IDs never appear here. */
export const ProjectSettings = z.strictObject({
  project: Key,
  config: RelPath.optional(),
  environments: z.record(z.string(), EnvironmentSetting).optional(),
  accounts: z.record(z.string(), z.strictObject({ cf_profile: z.string() })).optional(),
  shared_resources: z
    .array(z.strictObject({ binding: z.string(), envs: z.array(z.string()), reason: z.string() }))
    .optional(),
  // Vars a person confirmed are not secrets, as <environment>.<NAME> (decision 12).
  plain_vars: z.array(z.string().regex(PLAIN_VAR_KEY)).optional(),
  // A person's answers to the queues.consumer-dlq questions that no config change expresses (decision 15).
  queue_answers: z.record(z.string().regex(QUEUE_ANSWER_KEY), z.enum(["accept-loss", "consumed-elsewhere", "confirm-dlq-only"])).optional(),
});
export type ProjectSettings = z.infer<typeof ProjectSettings>;

export const MetricId = z.enum([
  "workers.requests",
  "workers.cpu_ms",
  "kv.reads",
  "kv.writes",
  "d1.rows_read",
  "d1.rows_written",
  "d1.storage_gb",
  "r2.class_a",
  "r2.class_b",
  "r2.storage_gb",
  "queues.operations",
  "do.requests",
  "do.duration_gb_s",
]);
export type MetricId = z.infer<typeof MetricId>;

export const Scenario = z.enum(["low", "mid", "high"]);
export type Scenario = z.infer<typeof Scenario>;

export const UsageInput = z.strictObject({
  version: z.literal(1),
  plan: z.enum(["free", "paid"]),
  // Every scenario is required; within one, only the metrics the project uses (a missing metric is not 0).
  scenarios: z.record(Scenario, z.partialRecord(MetricId, z.number())),
  provenance: z.enum(["estimated", "observed"]),
});
export type UsageInput = z.infer<typeof UsageInput>;
