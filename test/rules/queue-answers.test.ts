import { describe, expect, it } from "vitest";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { heuristicModel } from "./heuristic-model.ts";

// Decision 15 (docs/superpowers/specs/2026-12-10-dogfood-decisions.md): the DLQ questions offered answers that change
// no config ("accept-loss", "consumed-elsewhere", "confirm-dlq-only") and had nowhere to record them, so the unknown
// could never be resolved by them. A person records the answer per queue under queue_answers in flareplan.yaml.
const withAnswers = (m: Model, queue_answers: Record<string, string>): Model => ({ ...m, settings: { ...m.settings, queue_answers } as Model["settings"] });

describe("queues.consumer-dlq and queue_answers", () => {
  it("is not_applicable, with no Action, for a consumer without a DLQ whose queue a person accepted losing", () => {
    // Without a requirement that says no message may be lost.
    const m = { ...heuristicModel("notify-queue"), requirements: [] };
    const [r] = queuesConsumerDlq.evaluate(withAnswers(m, { "booking-notices": "accept-loss" }));
    expect(r).toMatchObject({ subject: "queues.consumers[0]", status: "not_applicable", severity: "info", actions: [] });
    expect(r!.message).toContain("queue_answers");
    // The queue name is a config string: it stays out of the result, as the unknown keeps it out (decision 10).
    expect(r!.message).not.toContain("booking-notices");
  });

  it("keeps the unknown, high, when a requirement says no message may be lost, and says accept-loss conflicts with it", () => {
    const m = heuristicModel("notify-queue");
    expect(m.requirements.some((q) => q.input.semantics.no_message_loss === true)).toBe(true);
    const [r] = queuesConsumerDlq.evaluate(withAnswers(m, { "booking-notices": "accept-loss" }));
    expect(r).toMatchObject({ status: "unknown", severity: "high", actions: [{ why: { template: "consumer_without_dlq" } }] });
    expect(r!.message).toContain("records accept-loss for this queue under queue_answers, but a requirement says no message may be lost");
    // The way out the Action names can become true: a DLQ, or no such requirement together with the recorded answer.
    expect(r!.actions[0]!.done_when).toContain("no requirement says no_message_loss and .flareplan/flareplan.yaml records accept-loss");
  });

  it("keeps the unknown for an answer that does not fit the question, and says where the answer goes", () => {
    const m = heuristicModel("notify-queue");
    const [r] = queuesConsumerDlq.evaluate(withAnswers(m, { "booking-notices": "consumed-elsewhere" }));
    expect(r).toMatchObject({ status: "unknown", actions: [{ why: { template: "consumer_without_dlq" } }] });
    expect(r!.actions[0]!.done_when).toContain("queue_answers");
    expect(r!.actions[0]!.done_when).not.toContain("booking-notices");
  });

  it("is not_applicable for a dead letter queue a person said is consumed elsewhere", () => {
    const m = heuristicModel("clean-queue-worker");
    const env = m.config!.environments[0]!;
    const orphan = { ...m, config: { ...m.config!, environments: [{ ...env, queue_consumers: env.queue_consumers.slice(0, 1) }] } };
    const dlq = env.queue_consumers[0]!.dead_letter_queue!;
    expect(queuesConsumerDlq.evaluate(orphan)[0]).toMatchObject({ status: "unknown", actions: [{ why: { template: "dlq_without_consumer" } }] });
    expect(queuesConsumerDlq.evaluate(withAnswers(orphan, { [dlq]: "consumed-elsewhere" }))[0]).toMatchObject({ status: "not_applicable", actions: [] });
  });

  it("refuses an answer that is not one FlarePlan offers, and a key that is not a queue name", () => {
    expect(ProjectSettings.safeParse({ project: "demo", queue_answers: { "booking-notices": "ignore" } }).success).toBe(false);
    expect(ProjectSettings.safeParse({ project: "demo", queue_answers: { "a queue": "accept-loss" } }).success).toBe(false);
    expect(ProjectSettings.safeParse({ project: "demo", queue_answers: { "booking-notices": "accept-loss", "dlq-1": "consumed-elsewhere", q: "confirm-dlq-only" } }).success).toBe(true);
  });
});
