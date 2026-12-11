import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { codeScope, factRefs, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

// A message ID read is a weak sign (spec §8.1): the scanner sets it on any read of the id, and a producer that sends the
// same notice twice gives it two IDs. Only the other signals show a duplicate key recorded or passed on before effects.
const WEAK: ReadonlySet<string> = new Set(["message_id_check"]);

export const queuesIdempotency: Rule = {
  id: "queues.idempotency",
  summary:
    "A queue consumer with side effects guards them with a deduplication key, because Queues delivers each message at least once.",
  version: 45,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["queues"],
  sources: ["SF-queues-at-least-once", "SF-queues-idempotency-key"],
  limitations: [
    "A dedup key written before the effects, ON CONFLICT or an Idempotency-Key header silences the finding; none of them is proof that duplicates are handled.",
    "A message ID read alone never silences it: the scanner cannot tell a check of the ID from a log line.",
    "A consumer the scanner could not follow whole, with no side effects seen, is unknown whatever signals it shows: its effects are not known.",
    "Static analysis alone never gives pass: only a passing duplicate-delivery test does.",
  ],
  reads: ["code", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    return m.code.facts.flatMap((f) => {
      if (f.kind !== "queue.consumer") return [];
      // An empty list is "none" only from a consumer followed whole (pinned for wave 2). A signal in the part that was
      // followed (`deliver(m.id)` into an import reads the id) says nothing about the effects of the part that was not.
      const hidden = f.side_effects.length === 0 && f.complete !== true;
      const strong = f.dedup_signals.some((s) => !WEAK.has(s));
      if (!hidden && (f.side_effects.length === 0 || strong)) return [];
      const weak = f.dedup_signals.length > 0;
      return [
        withProof(queuesIdempotency, m, {
          kind: "duplicate-delivery",
          subject: f.key,
          status: "unknown",
          severity: "medium",
          message: hidden
            ? "Queues deliver at least once. FlarePlan could not follow all of this consumer, so whether a repeated message repeats any side effects is not known."
            : weak
              ? "Queues deliver at least once. This consumer has side effects and reads the message ID, a weak sign of deduplication (a notice sent twice gets two IDs), but nothing shows it records a duplicate key before the effects, so a repeated message may repeat them."
              : "Queues deliver at least once. This consumer has side effects and no sign that it records a duplicate key before them, so a repeated message may repeat the effects.",
          evidence: [{ type: "code", key: f.key }, ...factRefs("SF-queues-at-least-once", "SF-queues-idempotency-key")],
          scope,
        }),
      ];
    });
  },
};
