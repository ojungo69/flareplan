import type { DecisionDeps } from "../core/schema/records.ts";
import type { Predicate } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";

// Owner: plan Task 15 (wave 2, changes). The signature is the contract that explain (wave 2, obligations and
// human verbs) and check --full call. shortcut: until the owner lands, every predicate is not_evaluated.
export type PredicateStatus = "fired" | "not_fired" | "not_evaluated";

export function evaluatePredicate(_p: Predicate, _prev: DecisionDeps, _cur: DecisionDeps, _m: Model): PredicateStatus {
  return "not_evaluated";
}
