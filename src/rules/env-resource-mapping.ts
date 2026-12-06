import { makeAction } from "../core/actions.ts";
import type { Binding, EnvConfig, ProjectConfig } from "../core/schema/config.ts";
import type { ProjectSettings } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { result, type Rule } from "./types.ts";

/**
 * Identity of the KV, D1 or R2 resource each binding of the config points to, by the IDs and names the config writes;
 * null for every other binding, and when the config does not tell. An ID is one resource on any account; a name (an R2
 * bucket within its jurisdiction, a D1 database without an ID) is one only within an account. A D1 database written by
 * name only is the one an environment on the same account gives that name an ID for (Wrangler finds a database by its
 * name when the ID is left out), else that name on its account; null when two IDs carry the name, when an ID without a
 * name may be it, and when another environment names it too and may or may not be on the same account. `unsure` gives
 * that last case a key, by name alone: the resource those environments may share.
 */
export function resourceKeys(config: ProjectConfig, settings: ProjectSettings): { key: (b: Binding, env: EnvConfig) => string | null; unsure: (b: Binding, env: EnvConfig) => string | null } {
  const label = (e: EnvConfig) => settings.environments?.[e.name]?.account;
  // An environment's account: the account_id the config writes for it (hashed), else the one account_id written for the
  // environments of its flareplan.yaml label, else that label; null when not known. Equal ones are one account and two
  // account_ids two; any other pair is not known (two labels may name one account).
  const accounts = new Map(
    config.environments.map((e) => {
      const l = label(e);
      const ids = new Set(config.environments.flatMap((x) => (l !== undefined && label(x) === l && x.account_id_hash ? [x.account_id_hash] : [])));
      return [e.name, e.account_id_hash ?? (l === undefined || ids.size > 1 ? null : ([...ids][0] ?? `label:${l}`))];
    }),
  );
  const same = (a: EnvConfig, b: EnvConfig): boolean | null => {
    const [x, y] = [accounts.get(a.name) ?? null, accounts.get(b.name) ?? null];
    return a.name === b.name || (x !== null && x === y) ? true : x?.startsWith("sha256:") && y?.startsWith("sha256:") ? false : null;
  };
  // A name on this environment's account; null when an environment that names it too may or may not be on that account.
  const onAccount = (env: EnvConfig, near: { env: EnvConfig }[], kind: string, name: string) =>
    near.some((x) => same(env, x.env) === null) ? null : `${kind}:${accounts.get(env.name) ?? `env:${env.name}`}:${name}`;
  const all = config.environments.flatMap((env) => env.bindings.map((b) => ({ env, b })));
  const d1 = all.flatMap(({ env, b }) => (b.type === "d1" ? [{ env, b }] : []));
  const r2 = all.flatMap(({ env, b }) => (b.type === "r2" ? [{ env, b }] : []));
  const unsure = (b: Binding, env: EnvConfig): string | null => {
    if (b.type === "r2") {
      if (!b.bucket_name || !b.jurisdiction) return null;
      const near = r2.some((x) => x.b !== b && x.b.bucket_name === b.bucket_name && x.b.jurisdiction === b.jurisdiction && same(env, x.env) === null);
      return near ? `r2:${b.jurisdiction}:${b.bucket_name}` : null;
    }
    if (b.type !== "d1" || b.database_id === "" || !b.database_name) return null;
    // Two IDs are two databases on any account: one side is written by name only.
    const near = d1.some((x) => x.b !== b && x.b.database_name === b.database_name && x.b.database_id !== "" && (!b.database_id || !x.b.database_id) && same(env, x.env) === null);
    return near ? `d1:name:${b.database_name}` : null;
  };
  const key = (b: Binding, env: EnvConfig): string | null => {
    switch (b.type) {
      case "kv":
        return b.id ? `kv:${b.id}` : null;
      case "d1": {
        if (b.database_id) return `d1:${b.database_id}`;
        if (b.database_id === "" || !b.database_name) return null;
        // What may be this database: the same name, or an ID without a name, on an account that may be this one.
        const near = d1.filter((x) => x.b !== b && same(env, x.env) !== false && (x.b.database_name === b.database_name || (x.b.database_id && !x.b.database_name)));
        const ids = [...new Set(near.flatMap((x) => (same(env, x.env) && x.b.database_name === b.database_name && x.b.database_id ? [x.b.database_id] : [])))];
        if (ids.length > 0) return ids.length === 1 ? `d1:${ids[0]}` : null;
        return near.some((x) => !x.b.database_name) ? null : onAccount(env, near, "d1:name", b.database_name);
      }
      case "r2": {
        if (!b.bucket_name || !b.jurisdiction) return null;
        const near = r2.filter((x) => x.b !== b && x.b.bucket_name === b.bucket_name && x.b.jurisdiction === b.jurisdiction);
        return onAccount(env, near, "r2", `${b.jurisdiction}:${b.bucket_name}`);
      }
      default:
        return null;
    }
  };
  return { key, unsure };
}

export const envResourceMapping: Rule = {
  id: "env.resource-mapping",
  version: 4,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // The facts say only that bindings are per environment and not inherited; that a shared resource is wrong is the project's policy.
  sources: ["SF-env-bindings-vars-per-env", "SF-env-non-inheritable-def"],
  limitations: [
    "Whether sharing a resource between environments is intended is read from shared_resources in flareplan.yaml; no document says it is wrong.",
    "Only KV, D1 and R2 resources are compared, by the ID or name written in the config (an R2 bucket within its jurisdiction). Names such as production never decide a result.",
    "A name (an R2 bucket, a D1 database without an ID) is one resource only within an account: whether two environments that give it the same name are on one account is read from account_id in the config or one account label in flareplan.yaml, and is unknown when neither says.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const config = m.config;
    if (!config || config.environments.length < 2) return [];
    const { key: resourceKey, unsure } = resourceKeys(config, m.settings);
    // A resource's key, or with "?" before it a name that environments on accounts not known to be one or two give alike.
    const keyOf = (b: Binding, e: EnvConfig, maybe: boolean): string | null => {
      if (!maybe) return resourceKey(b, e);
      const name = unsure(b, e);
      return name === null ? null : `?${name}`;
    };
    // resource -> env name -> binding names
    const groups = new Map<string, Map<string, Set<string>>>();
    for (const env of config.environments) {
      for (const b of env.bindings) {
        for (const key of [keyOf(b, env, false), keyOf(b, env, true)]) {
          if (!key || b.name === null) continue;
          const envs = groups.get(key) ?? new Map<string, Set<string>>();
          envs.set(env.name, (envs.get(env.name) ?? new Set()).add(b.name));
          groups.set(key, envs);
        }
      }
    }
    const mapped = Object.keys(m.settings.environments ?? {}).length > 0;
    const scope = { examined: [config.file, "flareplan.yaml"], not_examined: [] };
    const out: CheckResult[] = [];
    for (const [key, envs] of groups) {
      if (envs.size < 2) continue;
      const maybe = key.startsWith("?");
      const names = [...envs.keys()];
      // binding name -> the environments that bind this resource under it
      const byBinding = new Map<string, string[]>();
      for (const [env, bs] of envs) for (const b of bs) byBinding.set(b, [...(byBinding.get(b) ?? []), env]);
      const kind = key.slice(maybe ? 1 : 0, key.indexOf(":")).toUpperCase();
      // One subject per resource, never per set of names: two resources bound under swapped names get two.
      const subject = `${kind}${maybe ? "?" : ""}:${[...byBinding.keys()].sort().map((b) => `${b}@${byBinding.get(b)!.join("+")}`).join(",")}`.slice(0, 300);
      // One config entry per environment that uses the resource: the top level's own key, a named one's under env.<name>.
      const evidence = config.environments.flatMap((e) => {
        const b = e.bindings.find((x) => keyOf(x, e, maybe) === key);
        return b ? [{ type: "config" as const, file: config.file, path: (e.name === "default" ? configKeyOf(b) : `env.${e.name}.${configKeyOf(b)}`).slice(0, 200) }] : [];
      });
      if (maybe) {
        // Not a fail: on two accounts, these are two resources. Whatever flareplan.yaml lists, it is not known what is shared.
        out.push(
          result(envResourceMapping, {
            subject,
            provenance: "observed",
            freshness: "current",
            severity: "high",
            evidence,
            scope,
            status: "unknown",
            message: `${kind} resource may be used by the environments ${names.join(", ")}: they give it the same name, and whether they are on one account is not known, so it may be one resource or two.`.slice(0, 500),
            actions: [
              makeAction(`env.resource-mapping:${subject}`, {
                kind: "ask_user",
                actor: "user",
                template: "env_resource_account_unknown",
                params: { resources: kind },
                argv: ["check"],
                doneWhen: `account_id in the config, or one account label in flareplan.yaml, says whether the environments ${names.join(", ")} are on one account${kind === "D1" ? ", or the config gives each of these databases its database_id" : ""}`,
              }),
            ],
          }),
        );
        continue;
      }
      // An entry lists this resource when it names one of its bindings and covers every environment that uses it, and in
      // each of those its binding of that name (if any) points to this resource: two resources bound under swapped
      // names are not one shared binding.
      const users = config.environments.filter((e) => envs.has(e.name));
      const listed = (m.settings.shared_resources ?? []).some(
        (s) => byBinding.has(s.binding) && users.every((e) => s.envs.includes(e.name) && e.bindings.every((b) => b.name !== s.binding || resourceKey(b, e) === key)),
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
