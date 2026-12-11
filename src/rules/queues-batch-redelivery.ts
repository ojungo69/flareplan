import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { codeScope, factRefs, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

export const queuesBatchRedelivery: Rule = {
  id: "queues.batch-redelivery",
  summary:
    "A queue consumer with side effects acknowledges messages one by one, so one failing message does not redeliver the whole batch.",
  version: 54,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["queues"],
  sources: ["SF-queues-batch-retry-whole", "SF-queues-at-least-once"],
  limitations: [
    "A consumer is flagged when it has side effects and no per-message ack(); the scanner does not prove the effects sit in a message loop.",
    "A consumer is not flagged when every normal path of each side-effecting message loop is statically established to ack its message (or explicitly retry it on failure paths while at least one path acks); thrown exceptions or unfollowed control flow can still leave messages unacked.",
    "A consumer the scanner could not follow whole, with no side effects seen and no per-message ack, is unknown: its effects are not known.",
    "Static analysis alone never gives pass: only a passing batch-failure test does.",
  ],
  reads: ["code", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    return m.code.facts.flatMap((f) => {
      if (f.kind !== "queue.consumer") return [];
      // Spec §9.3: the hazard is side effects with no per-message ack(). With an ack in the loop the condition fails
      // whatever the effects are. Without one, an empty list is "none" only from a consumer followed whole.
      if (f.per_message_ack) return [];
      const hidden = f.side_effects.length === 0 && f.complete !== true;
      if (!hidden && f.side_effects.length === 0) return [];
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
