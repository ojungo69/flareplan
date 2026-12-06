import { makeAction } from "../core/actions.ts";
import type { EvidenceRef } from "../core/schema/common.ts";
import type { Binding } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { result, type Rule } from "./types.ts";

// Where each binding kind is declared, for config evidence.
const CONFIG_KEY: Record<Exclude<Binding["type"], "other">, string> = {
  kv: "kv_namespaces",
  d1: "d1_databases",
  r2: "r2_buckets",
  queue_producer: "queues.producers",
  durable_object: "durable_objects.bindings",
  service: "services",
  var: "vars",
};

const MAX_REFS = 5;

export const bindingDeclaredVsUsed: Rule = {
  id: "binding.declared-vs-used",
  version: 1,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  sources: ["SF-env-non-inheritable-def", "SF-env-bindings-vars-per-env", "SF-env-secrets-non-inheritable"],
  limitations: [
    "Task 6 slice: only the default (top-level) environment is compared.",
    "Secret names are not collected yet, so a binding used but not declared is unknown, never fail.",
  ],
  reads: ["config", "code"],
  evaluate(m: Model): CheckResult[] {
    const rule = bindingDeclaredVsUsed;
    const uses = m.code.facts.filter((f) => f.kind === "env.use");
    const scope = { examined: [...(m.config ? [m.config.file] : []), `code snapshot ${m.code.id}`], not_examined: m.code.scope.not_examined };
    const env = m.config?.environments[0];
    if (!env) {
      if (uses.length === 0) return [];
      return [
        result(rule, {
          subject: "default",
          status: "unknown",
          freshness: "current",
          provenance: "observed",
          severity: "high",
          message: "The code uses bindings, but no Wrangler config could be read, so they cannot be compared with declarations.",
          evidence: uses.slice(0, MAX_REFS).map((f): EvidenceRef => ({ type: "code", key: f.key })),
          scope,
          actions: [
            makeAction("binding.declared-vs-used:config", {
              kind: "ask_user",
              actor: "user",
              template: "config_unreadable",
              argv: ["check"],
              doneWhen: "flareplan.yaml names one readable Wrangler config file",
            }),
          ],
        }),
      ];
    }
    const used = Map.groupBy(uses, (f) => f.binding);
    const out: CheckResult[] = [];
    for (const [name, facts] of used) {
      const subject = `${env.name}.${name}`;
      const codeRefs = facts.slice(0, MAX_REFS).map((f): EvidenceRef => ({ type: "code", key: f.key }));
      const declared = env.bindings.find((b) => b.name === name);
      if (declared) {
        const path = declared.type === "other" ? declared.config_key : CONFIG_KEY[declared.type];
        out.push(
          result(rule, {
            subject,
            status: "pass",
            freshness: "current",
            provenance: "observed",
            severity: "info",
            message: `${name} is used in code and declared in the ${env.name} environment.`,
            evidence: [...codeRefs, { type: "config", file: m.config!.file, path }],
            scope,
            actions: [],
          }),
        );
        continue;
      }
      out.push(
        result(rule, {
          subject,
          status: "unknown",
          freshness: "current",
          provenance: "observed",
          severity: "high",
          message: `${name} is used in code but not declared in the ${env.name} environment; it may be a secret set outside the config.`,
          evidence: codeRefs,
          scope,
          actions: [
            makeAction(`binding.declared-vs-used:${subject}`, {
              kind: "ask_user",
              actor: "user",
              template: "binding_undeclared",
              params: { binding: name, env: env.name },
              argv: ["check"],
              options: ["secret", "missing-binding"],
              doneWhen: `${name} is declared in the config or listed as a required secret`,
            }),
          ],
        }),
      );
    }
    for (const b of env.bindings) {
      if (b.name === null || used.has(b.name)) continue;
      out.push(
        result(rule, {
          subject: `${env.name}.${b.name}`,
          status: "pass",
          freshness: "current",
          provenance: "observed",
          severity: "info",
          message: `${b.name} is declared in the ${env.name} environment but not used in the examined code.`,
          evidence: [{ type: "config", file: m.config!.file, path: b.type === "other" ? b.config_key : CONFIG_KEY[b.type] }],
          scope,
          actions: [],
        }),
      );
    }
    return out;
  },
};
