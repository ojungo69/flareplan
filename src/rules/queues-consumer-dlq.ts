import { pathKey } from "../collect/config/read.ts";
import { makeAction } from "../core/actions.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { envDeployed } from "./binding-declared-vs-used.ts";
import { resourceIdentities } from "./env-resource-mapping.ts";
import { configScope, factRefs } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

export const queuesConsumerDlq: Rule = {
  id: "queues.consumer-dlq",
  version: 11,
  kind: "heuristic",
  maturity: "draft",
  products: ["queues"],
  sources: ["SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default", "SF-queues-dlq-4day"],
  limitations: [
    "Draft: a finding here does not count toward --strict.",
    "The result is always unknown, never fail: whether losing a message matters is the requirement's call, and the rule cannot tell which requirement belongs to which queue.",
    "A dead letter queue's consumer is exempt unless it configures its own dead letter queue or a configured producer may also send regular messages to it.",
    "Severity is high when any requirement says no_message_loss, otherwise low.",
  ],
  reads: ["config", "requirements", "settings", "account"],
  evaluate(m: Model): CheckResult[] {
    const rule = queuesConsumerDlq;
    if (!m.config) return [];
    const scope = configScope(m);
    const { sameAccount } = resourceIdentities(m.config, m.settings);
    const nameCounts = new Map<string, number>();
    for (const e of m.config.environments) nameCounts.set(e.name, (nameCounts.get(e.name) ?? 0) + 1);
    const duplicateNames = new Set([...nameCounts].filter(([, count]) => count > 1).map(([name]) => name));
    const envIsUndeployed = (other: EnvConfig): boolean => !duplicateNames.has(other.name) && envDeployed(m, other) === false;
    const crossEnvConsumerMatches = (other: EnvConfig, env: EnvConfig): boolean =>
      other === env || (sameAccount(other, env) === true && !envIsUndeployed(other));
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
    const UNRESOLVED_PRODUCERS = new Set(["*", "env", "queues", "queues.producers"]);
    for (const [envIndex, env] of m.config.environments.entries()) {
      const unresolvedProducers = m.config.environments
        .filter((other) => sameAccount(other, env) !== false)
        .flatMap((other) => other.unresolved.filter((u) => UNRESOLVED_PRODUCERS.has(u.key)));
      for (const [consumerIndex, c] of env.queue_consumers.entries()) {
        // The consumer of a dead letter queue is the last stop for failed messages; it is not asked for a DLQ of its own,
        // unless a producer binding may also send it normal messages or producer declarations in the account could not be read.
        const producedInto = producers.get(c.queue)?.some((producer) => sameAccount(producer, env) !== false);
        const isDlq = m.config.environments.some((other) =>
          crossEnvConsumerMatches(other, env) && other.queue_consumers.some((o) => o.dead_letter_queue === c.queue),
        );
        if (c.dead_letter_queue === null && !producedInto && isDlq && unresolvedProducers.length === 0) continue;
        const rawIndex = c.raw_index ?? consumerIndex;
        const consumerPath = envIndex === 0 && env.name === "default" ? `queues.consumers[${rawIndex}]` : `environments[${envIndex}].queues.consumers[${rawIndex}]`;
        const subject = consumerPath;
        const evidence = [{ type: "config" as const, file: m.config.file, path: "queues.consumers" }];
        const base = { subject, freshness: "current" as const, provenance: "documented" as const, severity, scope };
        const params = { env_index: envIndex, consumer_index: rawIndex, config_path: consumerPath };
        if (c.dead_letter_queue === null && !producedInto && isDlq && unresolvedProducers.length > 0) {
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              scope: {
                ...scope,
                not_examined: [
                  ...scope.not_examined,
                  ...unresolvedProducers.slice(0, 20).map((u) => ({ item: `${u.key}: ${u.reason}`.slice(0, 300), reason: "unsupported_syntax" as const })),
                ],
              },
              message: `The consumer at ${consumerPath} serves a dead letter queue, but some queue producer configuration in the account could not be read literally, so FlarePlan cannot rule out normal messages being sent to it.${noLoss ? " A requirement says no message may be lost." : ""}`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "dlq_producers_unresolved",
                  params,
                  argv: ["check"],
                  options: ["confirm-dlq-only", "add-dlq", "accept-loss"],
                  doneWhen: `literal queues.producers config confirms no producer sends regular messages to the queue at ${consumerPath}, or that consumer has a dead letter queue`,
                }),
              ],
            }),
          );
          continue;
        }
        if (c.dead_letter_queue === null) {
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: `The consumer at ${consumerPath} has no dead letter queue, so a message that fails more often than max_retries allows is deleted.${noLoss ? " A requirement says no message may be lost." : ""}`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "consumer_without_dlq",
                  params,
                  argv: ["check"],
                  options: ["add-dlq", "accept-loss"],
                  doneWhen: `the consumer at ${consumerPath} has a dead letter queue, or losing failed messages is accepted`,
                }),
              ],
            }),
          );
        } else if (
          !m.config.environments.some(
            (other) => crossEnvConsumerMatches(other, env) && other.queue_consumers.some((o) => o.queue === c.dead_letter_queue),
          )
        ) {
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: `No deployed consumer on the same confirmed account was found for the dead letter queue configured at ${consumerPath}. Failed messages left unread are deleted when the retention time ends.`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-4day")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "dlq_without_consumer",
                  params,
                  argv: ["check"],
                  options: ["add-dlq-consumer", "consumed-elsewhere"],
                  doneWhen: `something reads the dead letter queue configured at ${consumerPath}, or that is confirmed`,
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

const DLQ_ACTION_TEMPLATES = new Set(["dlq_producers_unresolved", "consumer_without_dlq", "dlq_without_consumer"]);

/** External environment/queue names and real Wrangler config paths for `queues.consumer-dlq` actions (spec §13.2). */
export function configQueueUntrusted(model: Model | null, actions: readonly Action[]): Untrusted[] {
  const cfg = model?.config;
  if (!cfg) return [];
  const seen = new Set<string>();
  const out: Untrusted[] = [];
  const push = (source: string, text: string | null) => {
    if (!text) return;
    const key = `${source}\0${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source, provenance: "observed", text });
  };
  for (const a of actions) {
    if (!DLQ_ACTION_TEMPLATES.has(a.why.template)) continue;
    const ei = a.why.params.env_index;
    const ci = a.why.params.consumer_index;
    const configPath = typeof a.why.params.config_path === "string" ? a.why.params.config_path : "queues.consumers";
    if (typeof ei !== "number" || typeof ci !== "number") continue;
    const env = cfg.environments[ei];
    const consumer = env?.queue_consumers.find((c, idx) => (c.raw_index ?? idx) === ci);
    if (!env || !consumer) continue;
    const isTopLevel = ei === 0 && env.name === "default";
    const wranglerPath = isTopLevel ? pathKey(["queues", "consumers", ci]) : pathKey(["env", env.name, "queues", "consumers", ci]);
    push(`config ${cfg.file}#${configPath}.wrangler_path`, wranglerPath);
    push(`config ${cfg.file}#${configPath}.env`, env.name);
    push(`config ${cfg.file}#${configPath}.queue`, consumer.queue);
    push(`config ${cfg.file}#${configPath}.dead_letter_queue`, consumer.dead_letter_queue);
  }
  return out;
}
