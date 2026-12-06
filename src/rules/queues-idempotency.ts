import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { codeScope, factRefs, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

export const queuesIdempotency: Rule = {
  id: "queues.idempotency",
  version: 2,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["queues"],
  sources: ["SF-queues-at-least-once", "SF-queues-idempotency-key"],
  limitations: [
    "Any dedup signal the scanner found silences the finding; the signal itself is not proof that duplicates are handled.",
    "A consumer the scanner could not follow whole, with no side effects seen, is unknown whatever signals it shows: its effects are not known.",
    "Static analysis alone never gives pass: only a passing duplicate-delivery test does.",
  ],
  reads: ["code", "decisions"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    return m.code.facts.flatMap((f) => {
      if (f.kind !== "queue.consumer") return [];
      // An empty list is "none" only from a consumer followed whole (pinned for wave 2). A signal in the part that was
      // followed (`deliver(m.id)` into an import reads the id) says nothing about the effects of the part that was not.
      const hidden = f.side_effects.length === 0 && f.complete !== true;
      if (!hidden && (f.side_effects.length === 0 || f.dedup_signals.length > 0)) return [];
      return [
        withProof(queuesIdempotency, m, {
          kind: "duplicate-delivery",
          subject: f.key,
          status: "unknown",
          severity: "medium",
          message: hidden
            ? "Queues deliver at least once. FlarePlan could not follow all of this consumer, so whether a repeated message repeats any side effects is not known."
            : "Queues deliver at least once. This consumer has side effects and no sign that it records a duplicate key before them, so a repeated message may repeat the effects.",
          evidence: [{ type: "code", key: f.key }, ...factRefs("SF-queues-at-least-once", "SF-queues-idempotency-key")],
          scope,
        }),
      ];
    });
  },
};
