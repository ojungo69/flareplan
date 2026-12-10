import { describe, expect, it } from "vitest";
import type { EnvConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { heuristicModel } from "./heuristic-model.ts";

// Decision 15 (docs/superpowers/specs/2026-12-10-dogfood-decisions.md): the DLQ questions offered answers that change
// no config ("accept-loss", "consumed-elsewhere", "confirm-dlq-only") and had nowhere to record them, so the unknown
// could never be resolved by them. A person records the answer per environment and queue, as
// <environment>.<queue name>, under queue_answers in flareplan.yaml. The settings go through the schema here, so
// every key a test records is one flareplan.yaml accepts.
const withAnswers = (m: Model, queue_answers: Record<string, string>): Model => ({ ...m, settings: ProjectSettings.parse({ ...m.settings, queue_answers }) });
const withEnvs = (m: Model, envs: (env: EnvConfig) => EnvConfig[]): Model => ({ ...m, config: { ...m.config!, environments: envs(m.config!.environments[0]!) } });
const text = (r: object) => JSON.stringify(r);

describe("queues.consumer-dlq and queue_answers", () => {
  it("is not_applicable, with no Action, for a consumer without a DLQ whose queue a person accepted losing", () => {
    // Without a requirement that says no message may be lost.
    const m = { ...heuristicModel("notify-queue"), requirements: [] };
    const [r] = queuesConsumerDlq.evaluate(withAnswers(m, { "default.booking-notices": "accept-loss" }));
    expect(r).toMatchObject({ subject: "queues.consumers[0]", status: "not_applicable", severity: "info", actions: [] });
    expect(r!.message).toContain("for the queue of the consumer at queues.consumers[0] under queue_answers");
    // The queue name is a config string: it stays out of the result, as the unknown keeps it out (decision 10).
    expect(r!.message).not.toContain("booking-notices");
  });

  it("keeps the unknown, high, when a requirement says no message may be lost, and says accept-loss conflicts with it", () => {
    const m = heuristicModel("notify-queue");
    expect(m.requirements.some((q) => q.input.semantics.no_message_loss === true)).toBe(true);
    const [r] = queuesConsumerDlq.evaluate(withAnswers(m, { "default.booking-notices": "accept-loss" }));
    expect(r).toMatchObject({ status: "unknown", severity: "high", actions: [{ why: { template: "consumer_without_dlq" } }] });
    expect(r!.message).toContain("records accept-loss for this queue under queue_answers, but a requirement says no message may be lost");
    // The way out the Action names can become true: a DLQ, or no such requirement together with the recorded answer.
    expect(r!.actions[0]!.done_when).toContain("no requirement says no_message_loss and .flareplan/flareplan.yaml records accept-loss");
    // accept-loss alone settles nothing here, so it is not offered as an answer.
    expect(r!.actions[0]!.options).toEqual(["add-dlq"]);
  });

  it("keeps the unknown for an answer that does not fit the question, and says where the answer goes", () => {
    const m = heuristicModel("notify-queue");
    const [r] = queuesConsumerDlq.evaluate(withAnswers(m, { "default.booking-notices": "consumed-elsewhere" }));
    expect(r).toMatchObject({ status: "unknown", actions: [{ why: { template: "consumer_without_dlq" } }] });
    expect(r!.actions[0]!.done_when).toContain("queue_answers");
    expect(r!.actions[0]!.done_when).toContain("<environment>.<queue name>");
    expect(r!.actions[0]!.done_when).not.toContain("booking-notices");
  });

  it("is not_applicable for a dead letter queue a person said is consumed elsewhere, and says it is the dead letter queue's answer", () => {
    const m = heuristicModel("clean-queue-worker");
    const env = m.config!.environments[0]!;
    const orphan = { ...m, config: { ...m.config!, environments: [{ ...env, queue_consumers: env.queue_consumers.slice(0, 1) }] } };
    const dlq = env.queue_consumers[0]!.dead_letter_queue!;
    expect(queuesConsumerDlq.evaluate(orphan)[0]).toMatchObject({ status: "unknown", actions: [{ why: { template: "dlq_without_consumer" } }] });
    // The answer is looked up by the dead letter queue, in the environment of the consumer that names it.
    const [r] = queuesConsumerDlq.evaluate(withAnswers(orphan, { [`default.${dlq}`]: "consumed-elsewhere" }));
    expect(r).toMatchObject({ status: "not_applicable", actions: [] });
    expect(r!.message).toContain("for the dead letter queue configured by the consumer at queues.consumers[0]");
  });

  // An answer is about one environment's queue: the same name elsewhere may be another queue, in another account.
  it("does not let an answer for one environment settle a same-named queue in another", () => {
    const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => [env, { ...env, name: "staging-eu" }]);
    const statuses = (answers: Record<string, string>) => queuesConsumerDlq.evaluate(withAnswers(m, answers)).map((r) => [r.subject, r.status]);
    expect(statuses({ "default.booking-notices": "accept-loss" })).toEqual([["queues.consumers[0]", "not_applicable"], ["environments[1].queues.consumers[0]", "unknown"]]);
    expect(statuses({ "staging-eu.booking-notices": "accept-loss" })).toEqual([["queues.consumers[0]", "unknown"], ["environments[1].queues.consumers[0]", "not_applicable"]]);
    // The environment's name is a config string too: neither result carries it.
    for (const r of queuesConsumerDlq.evaluate(withAnswers(m, { "default.booking-notices": "accept-loss" }))) expect(text(r)).not.toContain("staging-eu");
  });

  // The top level and a named environment called default both have the name default, so one key would name the queues
  // of both, maybe in two accounts. No answer is read for either, and no done_when offers one it could never read.
  it("reads no answer, and offers none, when the top level and a named environment are both called default", () => {
    const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => [env, { ...env, name: "default" }]);
    const rs = queuesConsumerDlq.evaluate(withAnswers(m, { "default.booking-notices": "accept-loss" }));
    expect(rs.map((r) => [r.subject, r.status, r.actions[0]?.why.template])).toEqual([
      ["queues.consumers[0]", "unknown", "consumer_without_dlq"],
      ["environments[1].queues.consumers[0]", "unknown", "consumer_without_dlq"],
    ]);
    for (const r of rs) expect([r.actions[0]!.done_when.includes("queue_answers"), r.actions[0]!.options]).toEqual([false, ["add-dlq"]]);
    // The dead letter queue's question as well.
    const worker = heuristicModel("clean-queue-worker");
    const env = worker.config!.environments[0]!;
    const orphan = { ...env, queue_consumers: env.queue_consumers.slice(0, 1) };
    const dlq = env.queue_consumers[0]!.dead_letter_queue!;
    const twice = { ...worker, config: { ...worker.config!, environments: [orphan, { ...orphan, name: "default" }] } };
    const dlqs = queuesConsumerDlq.evaluate(withAnswers(twice, { [`default.${dlq}`]: "consumed-elsewhere" }));
    expect(dlqs.map((r) => [r.status, r.actions[0]?.why.template])).toEqual([["unknown", "dlq_without_consumer"], ["unknown", "dlq_without_consumer"]]);
    for (const r of dlqs) expect([r.actions[0]!.done_when.includes("queue_answers"), r.actions[0]!.options]).toEqual([false, ["add-dlq-consumer"]]);
    // The way out is the one the check counts: a consumer in the same environment's config, not one anywhere.
    for (const r of dlqs) expect(r.actions[0]!.done_when).toMatch(/^a consumer in this environment's config \(queues\.consumers\) reads the dead letter queue/);
  });

  // An answer offered where flareplan.yaml can hold none would be a way out that never settles anything.
  it("offers the settings file only where a key can name the queue alone", () => {
    const asked = (name: string, queue: string) => {
      const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => [
        { ...env, name, queue_consumers: [{ ...env.queue_consumers[0]!, queue, dead_letter_queue: null }] },
      ]);
      const [r] = queuesConsumerDlq.evaluate(m);
      return [r!.actions[0]!.options, r!.actions[0]!.done_when.includes("queue_answers")];
    };
    // Control: a key the schema takes is offered.
    expect(asked("default", "orders")).toEqual([["add-dlq", "accept-loss"], true]);
    // A queue name the config does not state literally (normalized to "") names no key either.
    expect(asked("default", "")).toEqual([["add-dlq"], false]);
    for (const [name, queue] of [["default", "b.orders"], ["", "orders"], ["default", "orders with space"], ["default", "x".repeat(64)]] as const) {
      expect(asked(name, queue), `${name} / ${queue}`).toEqual([["add-dlq"], false]);
    }
  });

  // One environment asks whether losing the queue's messages is accepted; another, whose consumer sends its failures to
  // the same queue name, asks whether something else reads it. Each gets its own answer.
  it("takes a different answer for each question asked about the same queue name in two environments", () => {
    const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => {
      const c = env.queue_consumers[0]!;
      return [
        { ...env, name: "a", queue_consumers: [{ ...c, queue: "orders", dead_letter_queue: null }] },
        { ...env, name: "b", queue_consumers: [{ ...c, queue: "intake", dead_letter_queue: "orders" }] },
      ];
    });
    expect(queuesConsumerDlq.evaluate(m).map((r) => r.actions[0]?.why.template)).toEqual(["consumer_without_dlq", "dlq_without_consumer"]);
    const settled = queuesConsumerDlq.evaluate(withAnswers(m, { "a.orders": "accept-loss", "b.orders": "consumed-elsewhere" }));
    expect(settled.map((r) => r.status)).toEqual(["not_applicable", "not_applicable"]);
  });

  // A key splits at its last dot. A queue name with a dot (not one Cloudflare allows) would read the answer of another
  // environment: "a.b.orders" is environment "a.b" with queue "orders", never environment "a" with queue "b.orders".
  it("never reads an answer for a queue name with a dot in it", () => {
    const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => {
      const c = env.queue_consumers[0]!;
      return [
        { ...env, name: "a", queue_consumers: [{ ...c, queue: "b.orders" }] },
        { ...env, name: "a.b", queue_consumers: [{ ...c, queue: "orders" }] },
      ];
    });
    expect(queuesConsumerDlq.evaluate(withAnswers(m, { "a.b.orders": "accept-loss" })).map((r) => r.status)).toEqual(["unknown", "not_applicable"]);
  });

  it("refuses an answer that is not one FlarePlan offers, and a key that is not <environment>.<queue name>", () => {
    const parses = (queue_answers: Record<string, string>) => ProjectSettings.safeParse({ project: "demo", queue_answers }).success;
    expect(parses({ "default.booking-notices": "ignore" })).toBe(false);
    // A bare queue name, the form before environments were part of the key, names no environment.
    for (const bad of ["booking-notices", "default.a queue", "default.", ".booking-notices", `default.${"q".repeat(64)}`]) expect(parses({ [bad]: "accept-loss" }), bad).toBe(false);
    // Any environment name the config can hold, dots included; the queue name follows the last dot.
    expect(parses({ "default.booking-notices": "accept-loss", "staging.dlq-1": "consumed-elsewhere", "prod.eu.q": "confirm-dlq-only" })).toBe(true);
  });

  // The config takes any environment name, a line break included, so the key has to take it too.
  // untrusted[] shows a name with its line breaks as spaces, without hidden characters, and clipped at 300 characters;
  // it redacts what looks like a secret or an account ID the run knows, and lists no home path. An answer is offered
  // only for names it shows as they are; an answer recorded under the exact key still counts.
  it("offers an answer only where untrusted[] shows the environment's and the queue's names as they are", () => {
    const asked = (name: string, queue = "orders") => {
      const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => [
        { ...env, name, queue_consumers: [{ ...env.queue_consumers[0]!, queue, dead_letter_queue: null }] },
      ]);
      const [r] = queuesConsumerDlq.evaluate(m);
      return [r!.actions[0]!.options, r!.actions[0]!.done_when.includes("queue_answers")];
    };
    // Control: a name of exactly 300 characters is shown whole. ("x", not "a": 32 a's may be an account ID's hex digits.)
    expect(asked("x".repeat(300))).toEqual([["add-dlq", "accept-loss"], true]);
    for (const name of ["prod\nblue", "prod\tblue", "prod\u202eblue", "x".repeat(301), "/Users/x", "preview-0123456789abcdef0123456789abcdef"]) {
      expect(asked(name), JSON.stringify(name)).toEqual([["add-dlq"], false]);
    }
    // A queue name the schema takes, but that output redacts as a secret.
    expect(asked("prod", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd")).toEqual([["add-dlq"], false]);
  });

  it("takes the answer for an environment whose name holds a line break", () => {
    const m = withEnvs({ ...heuristicModel("notify-queue"), requirements: [] }, (env) => [{ ...env, name: "prod\nblue" }]);
    expect(queuesConsumerDlq.evaluate(withAnswers(m, { "prod\nblue.booking-notices": "accept-loss" }))[0]).toMatchObject({ status: "not_applicable" });
  });
});
