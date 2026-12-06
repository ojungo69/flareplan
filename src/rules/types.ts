import type { Digest } from "../core/canonical.ts";
import type { Model } from "../core/schema/model.ts";
import { CheckResult } from "../core/schema/records.ts";

/** The parts of the Model a rule may read; the engine hashes exactly these to decide reuse. */
export type ModelPart = "settings" | "config" | "code" | "account" | "requirements" | "decisions" | "facts" | "catalog" | "inheritance";

export interface Rule {
  id: string;
  version: number;
  kind: "deterministic" | "heuristic";
  /** A draft rule's fail does not count toward exit 1 under --strict (spec §9.1). */
  maturity: "draft" | "reviewed";
  products: string[];
  /** Fact IDs behind the rule; each must exist in catalog/facts.seed.json. */
  sources: string[];
  limitations: string[];
  reads: ModelPart[];
  evaluate(m: Model): CheckResult[];
}

// The engine replaces both before a result leaves runChecks.
const PENDING_DIGEST: Digest = `sha256:${"0".repeat(64)}`;

/** Builds a result through the schema, so an unknown without an action or a heuristic pass without a test throws here. */
export function result(rule: Rule, r: Omit<CheckResult, "rule" | "rule_version" | "rule_kind" | "inputs_digest" | "reused">): CheckResult {
  return CheckResult.parse({ ...r, rule: rule.id, rule_version: rule.version, rule_kind: rule.kind, inputs_digest: PENDING_DIGEST, reused: false });
}
