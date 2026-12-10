import { HOME_PATH_REASON } from "../collect/config/normalize.ts";
import { pathKey } from "../collect/config/read.ts";
import { makeAction } from "../core/actions.ts";
import { shownAsIs } from "../core/output.ts";
import { containsHomePath } from "../core/paths.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import { QUEUE_ANSWER_KEY } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { resourceIdentities } from "./env-resource-mapping.ts";
import { configScope, factRefs, sharesEnvName } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

// Where a person's answer goes, without the config's names (decision 15).
const ANSWER_KEY = "keyed <environment>.<queue name>";
/** A producer left unread because it holds a home path is outside the repository's text (decision 21), not syntax. */
const gapReason = (reason: string) => (reason === HOME_PATH_REASON ? ("outside_root" as const) : ("unsupported_syntax" as const));

export const queuesConsumerDlq: Rule = {
  id: "queues.consumer-dlq",
  summary:
    "A queue consumer has a dead letter queue, so a message that exhausts its retries is kept instead of deleted.",
  version: 23,
  kind: "heuristic",
  maturity: "draft",
  products: ["queues"],
  sources: ["SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default", "SF-queues-dlq-4day"],
  limitations: [
    "Draft: a finding here does not count toward --strict.",
    "The result is always unknown, never fail: whether losing a message matters is the requirement's call, and the rule cannot tell which requirement belongs to which queue.",
    "A dead letter queue's consumer is exempt unless it configures its own dead letter queue or a configured producer may also send regular messages to it.",
    "A queue or dead letter queue that is not written literally or holds a home-directory path is not read: it matches no other queue, and a consumer whose dead letter queue is one is unknown.",
    "Consumers in another environment are not treated as confirming a deployed subscription because environments deploy independently and FlarePlan does not inspect remote queue consumer subscriptions.",
    "Severity is high when any requirement says no_message_loss, otherwise low.",
    "An answer a person records under queue_answers in .flareplan/flareplan.yaml, keyed <environment>.<queue name> (accept-loss, consumed-elsewhere or confirm-dlq-only, where the question offers it), makes the result not_applicable. It settles only that environment's queue: a queue of the same name in another environment, maybe another account, needs its own answer.",
    "queue_answers is not read, and no Action offers it, where no key can name the queue alone: in an environment whose name another one shares (the top level and a named environment called default; one key would name the queues of both, maybe in two accounts) or whose name is empty, and for a queue name outside [A-Za-z0-9_-]{1,63}. Such a question is settled only by a change to the config.",
    "No Action offers queue_answers where untrusted[] does not show the environment's or the queue's name as it is (a line break, a hidden character, more than 300 characters, or what output redacts or hides: a secret-shaped string, a run of 32 hex digits, a home path): the key could not be copied. An answer recorded under the exact key still counts.",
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
    // `queues.queue`: a producer whose queue holds a home path is read, but may send to any queue (decision 21).
    const UNRESOLVED_PRODUCERS = new Set(["*", "env", "queues", "queues.producers", "queues.queue"]);
    for (const [envIndex, env] of m.config.environments.entries()) {
      // The top level and a named environment called default share a name, so one key would name the queues of both: no
      // answer is read for either, and no done_when offers one (resourceIdentities reads no account label for them either).
      const sharedName = sharesEnvName(m.config.environments, env);
      // An environment that is not read (`env`) may set any account, so it may hold a producer in this one's.
      const unresolvedProducers = m.config.environments.flatMap((other) =>
        other.unresolved.filter((u) => UNRESOLVED_PRODUCERS.has(u.key) && (u.key === "env" || sameAccount(other, env) !== false)),
      );
      // A producer that holds a home path is literal but not read (decision 21): only config without one confirms anything.
      const homeProducers = unresolvedProducers.some((u) => u.reason === HOME_PATH_REASON);
      // The answer flareplan.yaml records for a queue in this consumer's environment (decision 15): the same name in
      // another environment may be another queue. Queue and environment names are config strings: they stay out of the
      // result. accept-loss settles nothing while a requirement says no message may be lost.
      // The key an answer is kept under, or null when no key can name this queue alone: a shared environment name, an
      // empty one, or a queue name the schema refuses. A key splits at its last dot, so a dot in the queue name (never a
      // valid one) would read another environment's answer. Without a key, no Action offers the settings file.
      const keyOf = (queue: string | null) => {
        if (sharedName || queue === null || queue.includes(".")) return null;
        const key = `${env.name}.${queue}`;
        return QUEUE_ANSWER_KEY.test(key) ? key : null;
      };
      const answerOf = (queue: string | null) => {
        const key = keyOf(queue);
        return key === null ? undefined : m.settings.queue_answers?.[key];
      };
      const conflict = (queue: string | null) =>
        noLoss && answerOf(queue) === "accept-loss" ? " .flareplan/flareplan.yaml records accept-loss for this queue under queue_answers, but a requirement says no message may be lost." : "";
      // An answer is offered only where untrusted[] lists the environment's and the queue's names as they are, so the
      // key a person copies from it is the one read. A recorded exact key still counts.
      const offerable = (queue: string | null) => queue !== null && keyOf(queue) !== null && shownAsIs(env.name) && shownAsIs(queue);
      const recordable = (queue: string | null, answers: readonly string[]) => {
        if (!offerable(queue)) return "";
        const record = (a: string) => `.flareplan/flareplan.yaml records ${a} for this consumer's queue under queue_answers, ${ANSWER_KEY}`;
        const settling = answers.filter((a) => a !== "accept-loss" || !noLoss);
        return [
          ...(settling.length > 0 ? [record(settling.join(" or "))] : []),
          ...(noLoss && answers.includes("accept-loss") ? [`no requirement says no_message_loss and ${record("accept-loss")}`] : []),
        ].map((p) => `, or ${p}`).join("");
      };
      for (const [consumerIndex, c] of env.queue_consumers.entries()) {
        // The consumer of a dead letter queue is the last stop for failed messages; it is not asked for a DLQ of its own,
        // unless a producer binding may also send it normal messages or producer declarations in the account could not be read.
        const producedInto = producers.get(c.queue)?.some((producer) => sameAccount(producer, env) !== false);
        // "" is a queue not read (not written literally, or one that holds a home path): it matches none.
        const isDlq = c.queue !== "" && env.queue_consumers.some((o) => o.dead_letter_queue === c.queue);
        if (c.dead_letter_queue === null && !producedInto && isDlq && unresolvedProducers.length === 0) continue;
        const rawIndex = c.raw_index ?? consumerIndex;
        const consumerPath = envIndex === 0 && env.name === "default" ? `queues.consumers[${rawIndex}]` : `environments[${envIndex}].queues.consumers[${rawIndex}]`;
        const subject = consumerPath;
        const evidence = [{ type: "config" as const, file: m.config.file, path: "queues.consumers" }];
        const base = { subject, freshness: "current" as const, provenance: "documented" as const, severity, scope };
        const params = { env_index: envIndex, consumer_index: rawIndex, config_path: consumerPath };
        const answered = (queue: string | null, fits: readonly string[], which: string) => {
          const answer = answerOf(queue);
          if (answer === undefined || !fits.includes(answer) || (answer === "accept-loss" && noLoss)) return false;
          out.push(
            result(rule, {
              ...base,
              status: "not_applicable",
              provenance: "observed",
              severity: "info",
              message: `.flareplan/flareplan.yaml records ${answer} for ${which} at ${consumerPath} under queue_answers.`,
              evidence,
              actions: [],
            }),
          );
          return true;
        };
        if (c.dead_letter_queue === null && !producedInto && isDlq && unresolvedProducers.length > 0) {
          if (answered(c.queue, ["confirm-dlq-only", "accept-loss"], "the queue of the consumer")) continue;
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              scope: {
                ...scope,
                not_examined: [
                  ...scope.not_examined,
                  ...unresolvedProducers.slice(0, 20).map((u) => ({ item: `${u.key}: ${u.reason}`.slice(0, 300), reason: gapReason(u.reason) })),
                ],
              },
              message: `The consumer at ${consumerPath} serves a dead letter queue, but some queue producer configuration in the account could not be read literally${homeProducers ? " or holds a home-directory path" : ""}, so FlarePlan cannot rule out normal messages being sent to it.${noLoss ? " A requirement says no message may be lost." : ""}${conflict(c.queue)}`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "dlq_producers_unresolved",
                  params,
                  argv: ["check"],
                  options: offerable(c.queue) ? ["confirm-dlq-only", "add-dlq", ...(noLoss ? [] : ["accept-loss"])] : ["add-dlq"],
                  doneWhen: `literal queues.producers config${homeProducers ? " that holds no home-directory path" : ""} confirms no producer sends regular messages to the queue at ${consumerPath}, or that consumer has a dead letter queue${recordable(c.queue, ["confirm-dlq-only", "accept-loss"])}`,
                }),
              ],
            }),
          );
          continue;
        }
        if (c.dead_letter_queue === null) {
          if (answered(c.queue, ["accept-loss"], "the queue of the consumer")) continue;
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: `The consumer at ${consumerPath} has no dead letter queue, so a message that fails more often than max_retries allows is deleted.${noLoss ? " A requirement says no message may be lost." : ""}${conflict(c.queue)}`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-no-dlq-deleted", "SF-queues-max-retries-default")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "consumer_without_dlq",
                  params,
                  argv: ["check"],
                  options: offerable(c.queue) && !noLoss ? ["add-dlq", "accept-loss"] : ["add-dlq"],
                  doneWhen: `the consumer at ${consumerPath} has a dead letter queue${recordable(c.queue, ["accept-loss"])}`,
                }),
              ],
            }),
          );
        } else if (c.dead_letter_queue === "") {
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: `The dead letter queue configured at ${consumerPath} is empty or holds a home-directory path, so it is not read: which queue keeps the failed messages, and whether anything reads it, is not known.`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-no-dlq-deleted")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "dlq_unresolved",
                  params,
                  argv: ["check"],
                  doneWhen: `the consumer at ${consumerPath} names its dead letter queue as a non-empty string that holds no home-directory path`,
                }),
              ],
            }),
          );
        } else if (!env.queue_consumers.some((o) => o.queue === c.dead_letter_queue)) {
          if (answered(c.dead_letter_queue, ["consumed-elsewhere"], "the dead letter queue configured by the consumer")) continue;
          const unreadQueue = env.queue_consumers.some((o) => o.queue === "");
          out.push(
            result(rule, {
              ...base,
              status: "unknown",
              message: `No consumer in this environment was found for the dead letter queue configured at ${consumerPath}.${unreadQueue ? " The queue of a consumer here is not written literally or holds a home-directory path, and it may be this one." : ""} Failed messages left unread are deleted when the retention time ends.`,
              evidence: [...evidence, ...factRefs("SF-queues-dlq-4day")],
              actions: [
                makeAction(`${rule.id}:${consumerPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "dlq_without_consumer",
                  params,
                  argv: ["check"],
                  options: offerable(c.dead_letter_queue) ? ["add-dlq-consumer", "consumed-elsewhere"] : ["add-dlq-consumer"],
                  doneWhen: `a consumer in this environment's config (queues.consumers) reads the dead letter queue configured at ${consumerPath}${!offerable(c.dead_letter_queue) ? "" : `, or .flareplan/flareplan.yaml records consumed-elsewhere for that dead letter queue under queue_answers, ${ANSWER_KEY} with this consumer's environment`}`,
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

const DLQ_ACTION_TEMPLATES = new Set(["dlq_producers_unresolved", "consumer_without_dlq", "dlq_without_consumer", "dlq_unresolved"]);

/** External environment/queue names and real Wrangler config paths for `queues.consumer-dlq` actions (spec §13.2). */
export function configQueueUntrusted(model: Model | null, actions: readonly Action[]): Untrusted[] {
  const cfg = model?.config;
  if (!cfg) return [];
  const seen = new Set<string>();
  const out: Untrusted[] = [];
  const push = (source: string, text: string | null) => {
    if (!text || containsHomePath(text)) return;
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
