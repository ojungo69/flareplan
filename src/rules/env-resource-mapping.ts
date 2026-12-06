import { makeAction } from "../core/actions.ts";
import type { Binding } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { result, type Rule } from "./types.ts";

/** Identity of the KV, D1 or R2 resource a binding points to; null for every other binding. */
export function resourceKey(b: Binding): string | null {
  switch (b.type) {
    case "kv":
      return b.id && `kv:${b.id}`;
    case "d1": {
      const ref = b.database_id ?? b.database_name;
      return ref && `d1:${ref}`;
    }
    case "r2":
      return b.bucket_name && `r2:${b.bucket_name}`;
    default:
      return null;
  }
}

export const envResourceMapping: Rule = {
  id: "env.resource-mapping",
  version: 2,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // The facts say only that bindings are per environment and not inherited; that a shared resource is wrong is the project's policy.
  sources: ["SF-env-bindings-vars-per-env", "SF-env-non-inheritable-def"],
  limitations: [
    "Whether sharing a resource between environments is intended is read from shared_resources in flareplan.yaml; no document says it is wrong.",
    "Only KV, D1 and R2 resources are compared, by the ID or name written in the config. Names such as production never decide a result.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const config = m.config;
    if (!config || config.environments.length < 2) return [];
    // resource -> env name -> binding names
    const groups = new Map<string, Map<string, Set<string>>>();
    for (const env of config.environments) {
      for (const b of env.bindings) {
        const key = resourceKey(b);
        if (!key || b.name === null) continue;
        const envs = groups.get(key) ?? new Map<string, Set<string>>();
        envs.set(env.name, (envs.get(env.name) ?? new Set()).add(b.name));
        groups.set(key, envs);
      }
    }
    const mapped = Object.keys(m.settings.environments ?? {}).length > 0;
    const scope = { examined: [config.file, "flareplan.yaml"], not_examined: [] };
    const out: CheckResult[] = [];
    for (const [key, envs] of groups) {
      if (envs.size < 2) continue;
      const names = [...envs.keys()];
      const bindings = new Set([...envs.values()].flatMap((s) => [...s]));
      const kind = key.slice(0, key.indexOf(":")).toUpperCase();
      const subject = `${kind}:${[...bindings].sort().join("+")}@${names.join("+")}`.slice(0, 300);
      // One config entry per environment that uses the resource: the top level's own key, a named one's under env.<name>.
      const evidence = config.environments.flatMap((e) => {
        const b = e.bindings.find((x) => resourceKey(x) === key);
        return b ? [{ type: "config" as const, file: config.file, path: (e.name === "default" ? configKeyOf(b) : `env.${e.name}.${configKeyOf(b)}`).slice(0, 200) }] : [];
      });
      const listed = (m.settings.shared_resources ?? []).some((s) => bindings.has(s.binding) && names.every((n) => s.envs.includes(n)));
      const base = { subject, provenance: "observed" as const, freshness: "current" as const, severity: "high" as const, evidence, scope };
      const shared = `${kind} resource is used by the environments ${names.join(", ")}`;
      if (!mapped) {
        out.push(
          result(envResourceMapping, {
            ...base,
            status: "unknown",
            message: `${shared}. Without environments in flareplan.yaml it is not known whether that is intended; the intent is read from shared_resources there.`.slice(0, 500),
            actions: [
              makeAction(`env.resource-mapping:${subject}`, {
                kind: "ask_user",
                actor: "user",
                template: "env_mapping_missing",
                params: { resources: kind },
                argv: ["check"],
                doneWhen: "flareplan.yaml has environments, and shared_resources lists the resources that are meant to be shared",
              }),
            ],
          }),
        );
      } else if (listed) {
        out.push(result(envResourceMapping, { ...base, status: "pass", severity: "info", message: `${shared}, and shared_resources in flareplan.yaml lists it as shared.`.slice(0, 500), actions: [] }));
      } else {
        out.push(
          result(envResourceMapping, {
            ...base,
            status: "fail",
            message: `${shared}, and shared_resources in flareplan.yaml does not list it. If the sharing is intended, add it there; the intent is read only from shared_resources.`.slice(0, 500),
            actions: [],
          }),
        );
      }
    }
    return out;
  },
};
