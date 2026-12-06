import type { CheckResult } from "../core/schema/records.ts";
import { bindingDeclaredVsUsed } from "./binding-declared-vs-used.ts";
import { evidenceIntegrity } from "./evidence-integrity.ts";
import { snapshotCoverage } from "./snapshot-coverage.ts";
import type { Rule } from "./types.ts";

export const ALL_RULES: readonly Rule[] = [bindingDeclaredVsUsed, snapshotCoverage, evidenceIntegrity];

const MATURITY = new Map(ALL_RULES.map((r) => [r.id, r.maturity]));

/** Whether exit code 1 applies: any fail, or under --strict only fails from reviewed rules (spec §9.1, §13.2). */
export function hasCountedFail(results: readonly CheckResult[], strict: boolean): boolean {
  return results.some((r) => r.status === "fail" && (!strict || MATURITY.get(r.rule) === "reviewed"));
}
