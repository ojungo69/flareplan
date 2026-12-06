import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { codeScope, factRefs, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

export const queuesBatchRedelivery: Rule = {
  id: "queues.batch-redelivery",
  version: 2,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["queues"],
  sources: ["SF-queues-batch-retry-whole", "SF-queues-at-least-once"],
  limitations: [
    "A consumer is flagged when it has side effects and no per-message ack(); the scanner does not prove the effects sit in a message loop.",
    "A consumer the scanner could not follow whole, with no side effects seen, is unknown whatever acks it shows: its effects are not known.",
    "Static analysis alone never gives pass: only a passing batch-failure test does.",
  ],
  reads: ["code", "decisions"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    return m.code.facts.flatMap((f) => {
      if (f.kind !== "queue.consumer") return [];
      // An empty list is "none" only from a consumer followed whole (pinned for wave 2); an ack in the part that was
      // followed says nothing about the effects of the part that was not.
      const hidden = f.side_effects.length === 0 && f.complete !== true;
      if (!hidden && (f.side_effects.length === 0 || f.per_message_ack)) return [];
      return [
        withProof(queuesBatchRedelivery, m, {
          kind: "batch-partial-failure",
          subject: f.key,
          status: "unknown",
          severity: "high",
          message: hidden
            ? "FlarePlan could not follow all of this queue consumer, so whether it has side effects is not known. If it has any and does not ack each message, one failure can make the whole batch be delivered again."
            : "This queue consumer has side effects and does not ack each message, so one failure can make the whole batch be delivered again and repeat the effects of the messages that worked.",
          evidence: [{ type: "code", key: f.key }, ...factRefs("SF-queues-batch-retry-whole", "SF-queues-at-least-once")],
          scope,
        }),
      ];
    });
  },
};
