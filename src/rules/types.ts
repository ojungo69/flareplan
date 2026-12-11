import type { Digest } from "../core/canonical.ts";
import type { Model } from "../core/schema/model.ts";
import { CheckResult } from "../core/schema/records.ts";

/** The parts of the Model a rule may read; the engine hashes exactly these to decide reuse. */
export type ModelPart = "settings" | "config" | "code" | "account" | "requirements" | "decisions" | "obligation_tests" | "facts" | "catalog" | "inheritance";

export interface Rule {
  id: string;
  /** What the rule checks, in one or two sentences, for docs/rules.md (scripts/rules-doc.ts). */
  summary: string;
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

/** Cuts text past the schema's limit, so a long name from the repo shortens a message instead of failing the check. */
export const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The most characters a result's subject keeps; a longer one is cut and marked. */
export const SUBJECT_MAX = 300;

/** Builds a result through the schema, so an unknown without an action or a heuristic pass without a test throws here. */
export function result(rule: Rule, r: Omit<CheckResult, "rule" | "rule_version" | "rule_kind" | "inputs_digest" | "reused">): CheckResult {
  const fitted = { ...r, subject: cut(r.subject, SUBJECT_MAX), message: cut(r.message, 500) };
  return CheckResult.parse({ ...fitted, rule: rule.id, rule_version: rule.version, rule_kind: rule.kind, inputs_digest: PENDING_DIGEST, reused: false });
}
