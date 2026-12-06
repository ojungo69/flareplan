import { bindingDeclaredVsUsed } from "./binding-declared-vs-used.ts";
import { evidenceIntegrity } from "./evidence-integrity.ts";
import { snapshotCoverage } from "./snapshot-coverage.ts";
import type { Rule } from "./types.ts";

// Owner: plan Task 11 (deterministic rules, spec §9.2). Heuristic rules register in ./heuristic.ts (Task 12).
export const DETERMINISTIC_RULES: readonly Rule[] = [bindingDeclaredVsUsed, snapshotCoverage, evidenceIntegrity];
