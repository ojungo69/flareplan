import { makeAction } from "../core/actions.ts";
import type { Binding, ProjectConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { result, type Rule } from "./types.ts";

type D1Binding = Extract<Binding, { type: "d1" }>;

/**
 * Identity of the KV, D1 or R2 resource each binding of the config points to, by the IDs and names the config writes;
 * null for every other binding, and when the config does not tell. A D1 database written by name only is the one the
 * config gives that name an ID for (Wrangler finds a database by its name when the ID is left out), else that name;
 * null when two IDs carry the name or an ID without a name may be it. An R2 bucket is a name within a jurisdiction.
 */
export function resourceKeys(config: ProjectConfig): (b: Binding) => string | null {
  const d1 = config.environments.flatMap((e) => e.bindings.filter((b): b is D1Binding => b.type === "d1"));
  const unnamed = d1.some((b) => b.database_id && !b.database_name);
  return (b) => {
    switch (b.type) {
      case "kv":
        return b.id ? `kv:${b.id}` : null;
      case "d1": {
        if (b.database_id) return `d1:${b.database_id}`;
        if (!b.database_name) return null;
        const ids = [...new Set(d1.flatMap((x) => (x.database_name === b.database_name && x.database_id ? [x.database_id] : [])))];
        return ids.length === 1 ? `d1:${ids[0]}` : ids.length === 0 && !unnamed ? `d1:name:${b.database_name}` : null;
      }
      case "r2":
        return b.bucket_name && b.jurisdiction ? `r2:${b.jurisdiction}:${b.bucket_name}` : null;
      default:
        return null;
    }
  };
}

export const envResourceMapping: Rule = {
  id: "env.resource-mapping",
  version: 3,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // The facts say only that bindings are per environment and not inherited; that a shared resource is wrong is the project's policy.
  sources: ["SF-env-bindings-vars-per-env", "SF-env-non-inheritable-def"],
  limitations: [
    "Whether sharing a resource between environments is intended is read from shared_resources in flareplan.yaml; no document says it is wrong.",
    "Only KV, D1 and R2 resources are compared, by the ID or name written in the config (an R2 bucket within its jurisdiction). Names such as production never decide a result.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const config = m.config;
    if (!config || config.environments.length < 2) return [];
    const resourceKey = resourceKeys(config);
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
      // binding name -> the environments that bind this resource under it
      const byBinding = new Map<string, string[]>();
      for (const [env, bs] of envs) for (const b of bs) byBinding.set(b, [...(byBinding.get(b) ?? []), env]);
      const kind = key.slice(0, key.indexOf(":")).toUpperCase();
      // One subject per resource, never per set of names: two resources bound under swapped names get two.
      const subject = `${kind}:${[...byBinding.keys()].sort().map((b) => `${b}@${byBinding.get(b)!.join("+")}`).join(",")}`.slice(0, 300);
      // One config entry per environment that uses the resource: the top level's own key, a named one's under env.<name>.
      const evidence = config.environments.flatMap((e) => {
        const b = e.bindings.find((x) => resourceKey(x) === key);
        return b ? [{ type: "config" as const, file: config.file, path: (e.name === "default" ? configKeyOf(b) : `env.${e.name}.${configKeyOf(b)}`).slice(0, 200) }] : [];
      });
      // An entry lists this resource when it names one of its bindings and covers every environment that uses it, and in
      // each of those its binding of that name (if any) points to this resource: two resources bound under swapped
      // names are not one shared binding.
      const users = config.environments.filter((e) => envs.has(e.name));
      const listed = (m.settings.shared_resources ?? []).some(
        (s) => byBinding.has(s.binding) && users.every((e) => s.envs.includes(e.name) && e.bindings.every((b) => b.name !== s.binding || resourceKey(b) === key)),
      );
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
