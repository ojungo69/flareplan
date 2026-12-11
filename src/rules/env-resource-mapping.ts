import { configAccountUnmapped } from "../collect/account/identity.ts";
import { makeAction } from "../core/actions.ts";
import type { Binding, EnvConfig, ProjectConfig } from "../core/schema/config.ts";
import type { ProjectSettings } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { result, type Rule } from "./types.ts";

type Resource =
  | { kind: "kv"; id: string }
  | { kind: "d1"; id: string | null; name: string | null }
  | { kind: "r2"; name: string; jurisdiction: string };

type ResourceRelation = "same" | "different" | "account_unknown" | "database_unknown";

function resourceNameKey(resource: Resource): string | null {
  if (resource.kind === "r2") return `r2:${JSON.stringify([resource.jurisdiction, resource.name])}`;
  if (resource.kind === "d1" && resource.name !== null) return `d1:${JSON.stringify(resource.name)}`;
  return null;
}

/** Literal resource references, with account knowledge applied only to names on the accounts being compared. */
export function resourceIdentities(config: ProjectConfig, settings: ProjectSettings) {
  const envIndex = new Map(config.environments.map((e, i) => [e, i]));
  const nameCounts = new Map<string, number>();
  for (const e of config.environments) nameCounts.set(e.name, (nameCounts.get(e.name) ?? 0) + 1);
  const duplicateNames = new Set([...nameCounts].filter(([, count]) => count > 1).map(([name]) => name));
  const label = (e: EnvConfig) => (duplicateNames.has(e.name) ? undefined : settings.environments?.[e.name]?.account);
  const idsByLabel = new Map<string, Set<string>>();
  for (const env of config.environments) {
    if (configAccountUnmapped(config, env)) continue;
    const l = label(env);
    if (l !== undefined && env.account_id_hash) idsByLabel.set(l, (idsByLabel.get(l) ?? new Set()).add(env.account_id_hash));
  }
  // An environment's account: the account_id the config writes for it (hashed), else (unless the config states an
  // unmapped accountId FlarePlan cannot compare) the one account_id written for the environments of its flareplan.yaml
  // label, else that label; null when not known. Equal ones are one account and two account_ids two; any other pair
  // is not known (two labels may name one account).
  const accounts = new Map<EnvConfig, string | null>(
    config.environments.map((e) => {
      if (configAccountUnmapped(config, e)) return [e, null] as const;
      const l = label(e);
      const ids = l === undefined ? undefined : idsByLabel.get(l);
      return [e, e.account_id_hash ?? (l === undefined || (ids && ids.size > 1) ? null : (ids?.values().next().value ?? `label:${l}`))] as const;
    }),
  );
  const accountKey = (env: EnvConfig) => accounts.get(env) ?? `env:${envIndex.get(env) ?? env.name}`;
  const sameAccount = (a: EnvConfig, b: EnvConfig): boolean | null => {
    const [x, y] = [accountKey(a), accountKey(b)];
    return x === y ? true : x.startsWith("sha256:") && y.startsWith("sha256:") ? false : null;
  };
  const resolve = (b: Binding, _env: EnvConfig): Resource | null => {
    switch (b.type) {
      case "kv":
        return b.id ? { kind: "kv", id: b.id } : null;
      case "d1": {
        if (b.database_id) return { kind: "d1", id: b.database_id, name: b.database_name || null };
        if (b.database_id === "" || !b.database_name) return null;
        // Wrangler resolves an omitted ID by name; an explicit ID elsewhere does not prove its name matches that ID.
        return { kind: "d1", id: null, name: b.database_name };
      }
      case "r2":
        return b.bucket_name && b.jurisdiction ? { kind: "r2", name: b.bucket_name, jurisdiction: b.jurisdiction } : null;
      default:
        return null;
    }
  };
  const key = (resource: Resource, env: EnvConfig): string => {
    if ("id" in resource && resource.id !== null) return `${resource.kind}:id:${resource.id}`;
    return `${resourceNameKey(resource)}:${JSON.stringify(accountKey(env))}`;
  };
  const compare = (a: Resource, aEnv: EnvConfig, b: Resource, bEnv: EnvConfig): ResourceRelation => {
    if (a.kind !== b.kind) return "different";
    if (key(a, aEnv) === key(b, bEnv)) return "same";
    const account = sameAccount(aEnv, bEnv);
    if (account === false) return "different";
    if (a.kind === "r2" && b.kind === "r2") {
      return a.name === b.name && a.jurisdiction === b.jurisdiction ? "account_unknown" : "different";
    }
    if (a.kind === "d1" && b.kind === "d1" && (!a.id || !b.id)) {
      if (a.name === b.name) return account === null ? "account_unknown" : "database_unknown";
      // An explicit ID controls the lookup. Its accompanying name can differ from the name Wrangler resolves.
      if (a.id || b.id) return "database_unknown";
    }
    return "different";
  };
  return { resolve, key, compare, sameAccount };
}

/** Resource key -> environment -> binding names and their config entries, for the resources that environments bind. */
type Groups = Map<string, Map<EnvConfig, Map<string, Binding>>>;

function resourceGroups(config: ProjectConfig, { resolve, key: resourceKey, compare }: ReturnType<typeof resourceIdentities>): Groups {
  const bindings = config.environments.flatMap((env) => env.bindings.flatMap((binding) => {
    const resource = resolve(binding, env);
    return resource && binding.name !== null ? [{ env, binding, name: binding.name, resource }] : [];
  }));
  type BoundResource = (typeof bindings)[number];
  const groups: Groups = new Map();
  const add = (key: string, { env, name, binding }: BoundResource) => {
    const envs = groups.get(key) ?? new Map<EnvConfig, Map<string, Binding>>();
    const entries = envs.get(env) ?? new Map<string, Binding>();
    envs.set(env, entries.set(name, binding));
    groups.set(key, envs);
  };
  for (const b of bindings) add(resourceKey(b.resource, b.env), b);
  // A possible match belongs to its own pair. Other pairs may establish either sharing or distinct resources.
  const envOrder = new Map(config.environments.map((env, i) => [env, i]));
  const addPossible = (a: BoundResource, b: BoundResource) => {
    if (a.env === b.env) return;
    const relation = compare(a.resource, a.env, b.resource, b.env);
    if (relation !== "account_unknown" && relation !== "database_unknown") return;
    const pair = envOrder.get(a.env)! < envOrder.get(b.env)! ? [a, b] : [b, a];
    const key = `?${a.resource.kind}:${relation}:${JSON.stringify(pair.map((r) => [r.env.name, resourceKey(r.resource, r.env)]))}`;
    for (const ref of pair) add(key, ref);
  };
  const unresolvedD1 = bindings.filter(({ resource }) => resource.kind === "d1" && resource.id === null);
  const identifiedD1 = bindings.filter(({ resource }) => resource.kind === "d1" && resource.id !== null);
  for (const a of unresolvedD1) for (const b of identifiedD1) addPossible(a, b);
  const byName = [...bindings.filter(({ resource }) => resource.kind === "r2"), ...unresolvedD1];
  for (const [name, refs] of Map.groupBy(byName, (b) => resourceNameKey(b.resource))) {
    if (name === null) continue;
    for (const [i, a] of refs.entries()) {
      for (let j = i + 1; j < refs.length; j++) addPossible(a, refs[j]!);
    }
  }
  return groups;
}

/** binding name -> the environments that bind the group's resource under it. */
function bindingEnvs(envs: Map<EnvConfig, Map<string, Binding>>): Map<string, string[]> {
  const byBinding = new Map<string, string[]>();
  for (const [env, bs] of envs) for (const b of bs.keys()) byBinding.set(b, [...(byBinding.get(b) ?? []), env.name]);
  return byBinding;
}

// One subject per resource, never per set of names: two resources bound under swapped names get two.
function groupSubject(key: string, envs: Map<EnvConfig, Map<string, Binding>>): string {
  const maybe = key.startsWith("?");
  const kind = key.slice(maybe ? 1 : 0, key.indexOf(":")).toUpperCase();
  const byBinding = bindingEnvs(envs);
  return `${kind}${maybe ? "?" : ""}:${[...byBinding.keys()].sort((a, b) => (a < b ? -1 : 1)).map((b) => `${b}@${byBinding.get(b)!.join("+")}`).join(",")}`.slice(0, 300);
}

/** Each subject env.resource-mapping gives a resource two or more environments bind, with the bindings it names. */
export function resourceMappingSubjects(config: ProjectConfig, settings: ProjectSettings): { subject: string; bindings: { env: EnvConfig; binding: Binding }[] }[] {
  if (config.environments.length < 2) return [];
  return [...resourceGroups(config, resourceIdentities(config, settings))]
    .filter(([, envs]) => envs.size >= 2)
    .map(([key, envs]) => ({ subject: groupSubject(key, envs), bindings: [...envs].flatMap(([env, bs]) => [...bs.values()].map((binding) => ({ env, binding }))) }));
}

export const envResourceMapping: Rule = {
  id: "env.resource-mapping",
  summary:
    "A KV namespace, D1 database or R2 bucket used by two environments is listed in `shared_resources` in flareplan.yaml; without environments there, the sharing is reported and whether it is intended stays unknown.",
  version: 8,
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
    const ids = resourceIdentities(config, m.settings);
    const { resolve, key: resourceKey } = ids;
    const groups = resourceGroups(config, ids);
    const mapped = Object.keys(m.settings.environments ?? {}).length > 0;
    const scope = { examined: [config.file, "flareplan.yaml"], not_examined: [] };
    const out: CheckResult[] = [];
    for (const [key, envs] of groups) {
      if (envs.size < 2) continue;
      const maybe = key.startsWith("?");
      const names = [...envs.keys()].map((env) => env.name);
      const byBinding = bindingEnvs(envs);
      const kind = key.slice(maybe ? 1 : 0, key.indexOf(":")).toUpperCase();
      const subject = groupSubject(key, envs);
      // One config entry per environment that uses the resource: the top level's own key, a named one's under env.<name>.
      const evidence = [...envs].map(([e, bs]) => {
        const b = bs.values().next().value!;
        return { type: "config" as const, file: config.file, path: (config.environments[0] === e && e.name === "default" ? configKeyOf(b) : `env.${e.name}.${configKeyOf(b)}`).slice(0, 200) };
      });
      if (maybe) {
        const databaseUnknown = key.startsWith("?d1:database_unknown:");
        out.push(
          result(envResourceMapping, {
            subject,
            provenance: "observed",
            freshness: "current",
            severity: "high",
            evidence,
            scope,
            status: "unknown",
            message: databaseUnknown
              ? "A D1 binding names a database without a resolvable ID. The config does not establish whether the two bindings refer to one database."
              : `The environments ${names.join(", ")} use the same name for a ${kind} resource. Whether that name refers to one resource or two depends on whether they use the same account, which is unknown.`.slice(0, 500),
            actions: [
              makeAction(`env.resource-mapping:${subject}`, {
                kind: "ask_user",
                actor: "user",
                template: databaseUnknown ? "env_resource_database_unknown" : "env_resource_account_unknown",
                params: { resources: kind },
                argv: ["check"],
                doneWhen: databaseUnknown
                  ? "verify the database IDs for the two cited D1 bindings and write each database_id literally in the config"
                  : "for each pair reported with this account question, the config gives both environments a literal account_id or one account label in flareplan.yaml establishes that they share an account" +
                    (kind === "D1" ? ", or the config gives both database bindings in the pair a literal database_id" : ""),
              }),
            ],
          }),
        );
        continue;
      }
      // An entry lists this resource when it names one of its bindings and covers every environment that uses it, and in
      // each of those its binding of that name (if any) points to this resource: two resources bound under swapped
      // names are not one shared binding.
      const listed = (m.settings.shared_resources ?? []).some(
        (s) => byBinding.has(s.binding) && [...envs.keys()].every((e) => s.envs.includes(e.name) && e.bindings.every((b) => {
          if (b.name !== s.binding) return true;
          const resource = resolve(b, e);
          return resource !== null && resourceKey(resource, e) === key;
        })),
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
