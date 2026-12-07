import { makeAction } from "../core/actions.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { resourceIdentities } from "./env-resource-mapping.ts";
import { configScope, factRefs } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

export const queuesConsumerDlq: Rule = {
  id: "queues.consumer-dlq",
  version: 4,
  kind: "heuristic",
  maturity: "draft",
  products: ["queues"],
  sources: ["SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default", "SF-queues-dlq-4day"],
  limitations: [
    "Draft: a finding here does not count toward --strict.",
    "The result is always unknown, never fail: whether losing a message matters is the requirement's call, and the rule cannot tell which requirement belongs to which queue.",
    "A dead letter queue's consumer is exempt unless a configured producer may also send regular messages to it.",
    "Severity is high when any requirement says no_message_loss, otherwise low.",
  ],
  reads: ["config", "requirements", "settings"],
  evaluate(m: Model): CheckResult[] {
    const rule = queuesConsumerDlq;
    if (!m.config) return [];
    const scope = configScope(m);
    const { sameAccount } = resourceIdentities(m.config, m.settings);
    const noLoss = m.requirements.some((r) => r.input.semantics.no_message_loss === true);
    const severity = noLoss ? ("high" as const) : ("low" as const);
    const out: CheckResult[] = [];
    const producers = new Map<string, EnvConfig[]>();
    for (const env of m.config.environments) {
      for (const b of env.bindings) {
        if (b.type !== "queue_producer" || !b.queue) continue;
        const envs = producers.get(b.queue) ?? [];
        envs.push(env);
        producers.set(b.queue, envs);
      }
    }
    for (const env of m.config.environments) {
      for (const c of env.queue_consumers) {
        // The consumer of a dead letter queue is the last stop for failed messages; it is not asked for a DLQ of its own,
        // unless a producer binding also sends it normal messages: those fail and are deleted without a report.
        const producedInto = producers.get(c.queue)?.some((producer) => sameAccount(producer, env) !== false);
        const isDlq = m.config.environments.some((other) =>
          sameAccount(other, env) === true && other.queue_consumers.some((o) => o.dead_letter_queue === c.queue),
        );
        if (!producedInto && isDlq) continue;
        const subject = `${env.name}.${c.queue}`;
        const evidence = [{ type: "config" as const, file: m.config.file, path: "queues.consumers" }];
        const base = { subject, freshness: "current" as const, provenance: "documented" as const, severity, scope };
        if (c.dead_letter_queue === null) {
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: `The consumer of ${c.queue} has no dead letter queue, so a message that fails more often than max_retries allows is deleted.${noLoss ? " A requirement says no message may be lost." : ""}`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default")],
              actions: [
                makeAction(`${rule.id}:${subject}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "consumer_without_dlq",
                  params: { queue: c.queue, env: env.name },
                  argv: ["check"],
                  options: ["add-dlq", "accept-loss"],
                  doneWhen: `the consumer of ${c.queue} has a dead letter queue, or losing failed messages is accepted`,
                }),
              ],
            }),
          );
        } else if (!env.queue_consumers.some((o) => o.queue === c.dead_letter_queue)) {
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: "This environment has no consumer for the configured dead letter queue. Failed messages left unread are deleted when the retention time ends.",
              evidence: [...evidence, ...factRefs("SF-queues-dlq-4day")],
              actions: [
                makeAction(`${rule.id}:${subject}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "dlq_without_consumer",
                  params: { queue: c.queue, env: env.name },
                  argv: ["check"],
                  options: ["add-dlq-consumer", "consumed-elsewhere"],
                  doneWhen: `something reads the dead letter queue of ${c.queue}, or that is confirmed`,
                }),
              ],
            }),
          );
        }
      }
    }
    return out;
  },
};
