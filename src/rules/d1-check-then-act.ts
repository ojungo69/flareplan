import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { ATOMIC_CAPS, codeScope, factRefs, linkedButNotExamined, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

export const d1CheckThenAct: Rule = {
  id: "d1.check-then-act",
  summary:
    "A D1 SELECT followed by a write to the same table makes the check part of one atomic write (UPDATE … WHERE <the check>, with RETURNING or a changes check to see whether it won) or relies on a UNIQUE constraint, so two concurrent requests cannot both pass the check.",
  version: 54,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["d1"],
  sources: ["SF-d1-conditional-update", "SF-d1-batch-atomic", "SF-d1-no-interactive-tx"],
  limitations: [
    "A batch() call is not counted as protection: it runs fixed statements in order, and an UPDATE that hits 0 rows does not roll it back.",
    "Only a requirement linked with links.code to this fact turns the finding into a fail.",
    "Static analysis alone never gives pass: only a passing concurrent-claims test does.",
  ],
  reads: ["requirements", "code", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    const out: CheckResult[] = [];
    for (const f of m.code.facts) {
      if (f.kind !== "d1.check-then-act") continue;
      // A UNIQUE constraint counts only through the fact's own `unique_constraint`: the scanner adds it when the
      // constraint of the same database covers what the SELECT tested. Any UNIQUE column of the table is not enough.
      if (f.mitigations.length > 0) continue;
      const req = m.requirements.find((r) => r.input.capabilities.some((c) => ATOMIC_CAPS.has(c)) && r.input.links?.code?.includes(f.key));
      const unresolved = Boolean(f.conflict_default_unknown || f.conflict_trigger_unknown || f.intervening_clear_unknown);
      out.push(
        withProof(d1CheckThenAct, m, {
          kind: "concurrent-claims",
          subject: f.key,
          ...(req ? { forReq: req.id } : {}),
          status: req && !unresolved ? "fail" : "unknown",
          severity: "high",
          message: f.conflict_default_unknown
            ? "The checked D1 write can skip a duplicate only if a unique key or default value produces a conflict, which static analysis cannot establish here."
            : f.conflict_trigger_unknown
              ? "Static analysis could not rule out an INSERT trigger or unparsed constraint change affecting this table, so it cannot establish whether concurrent writes can both succeed."
              : f.intervening_clear_unknown
                ? "An intervening D1 DELETE or key UPDATE on this table could not be statically ruled out from overlapping the checked row, so static analysis cannot establish whether concurrent writes can both succeed."
                : req
                  ? "A requirement that needs a single winner is linked to a D1 check-then-act with no conditional write, changes() check, RETURNING or UNIQUE constraint, so two requests can both pass the check."
                  : "A D1 read is followed by a write on the same table with no conditional write, changes() check, RETURNING or UNIQUE constraint. If this needs a single winner, two requests can both pass the check.",
          evidence: [{ type: "code", key: f.key }, ...factRefs("SF-d1-conditional-update", "SF-d1-batch-atomic")],
          scope,
          ...(req
            ? {}
            : {
                actions: [
                  makeAction(`${d1CheckThenAct.id}:${f.key}`, {
                    kind: "link_code",
                    actor: "agent",
                    template: "code_unlinked",
                    argv: ["req", "link", "<requirement>", "--code", f.key],
                    doneWhen: "a requirement that needs a single winner links to this code, or none does",
                  }),
                ],
              }),
        }),
      );
    }
    return [
      ...out,
      ...linkedButNotExamined(d1CheckThenAct, m, "d1.check-then-act", "high",
        "A requirement links this D1 check-then-act, but the code scan did not fully examine its file, so FlarePlan cannot say whether two concurrent requests can both pass the check."),
    ];
  },
};
