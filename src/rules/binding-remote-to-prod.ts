import { DYNAMIC_REASON, HOME_PATH_REASON, homeUnread, REMOTE_KEYS } from "../collect/config/normalize.ts";
import { makeAction } from "../core/actions.ts";
import type { ProjectConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { resourceIdentities } from "./env-resource-mapping.ts";
import { result, type Rule } from "./types.ts";

/**
 * What the comparison with production needs. An environment whose name holds a home path is not read (decision 21):
 * one marked production is in the file then, yet not in the config FlarePlan reads until it is renamed.
 */
function productionDoneWhen(config: ProjectConfig): string {
  const homeEnv = config.environments[0]?.unresolved.some((u) => u.key === "env" && u.reason === HOME_PATH_REASON) ?? false;
  const present = homeEnv ? "present in the config under a name that holds no home-directory path" : "present in the config";
  return `flareplan.yaml sets production for this environment and marks at least one environment production: true, and every environment marked production is ${present}`;
}

// An Action names its environment and binding by position (decision 16): their names are config strings. Its ID is
// seeded with that position after "#", never with the subject: one subject can name the top level and an environment
// called default, names that join with a dot, or two entries of one name.
const askUser = (template: string, params: { config_path: string } & Record<string, string | number>, doneWhen: string) =>
  makeAction(`binding.remote-to-prod#${params.config_path}`, { kind: "ask_user", actor: "user", template, params, argv: ["check"], doneWhen });

export const bindingRemoteToProd: Rule = {
  id: "binding.remote-to-prod",
  summary:
    "A binding marked `remote: true` does not point at a resource the project maps to production, so a local test cannot write to production.",
  version: 14,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  sources: ["SF-remote-bindings-flag", "SF-remote-bindings-real-resources"],
  limitations: [
    "Production is only what environments.<name>.production says in flareplan.yaml; names such as production or prod never decide a result.",
    "A remote binding is compared with other environments only for KV, D1 and R2 resources, by the ID or name written in the config (an R2 bucket within its jurisdiction); a remote binding of any other kind is unknown outside production.",
    "A KV, D1 or R2 binding passes only when its resource and every production resource of its kind can be compared and are distinct. A bucket name within its jurisdiction or a D1 name without an ID can match only within one account.",
    "A service binding's remote flag is not read: only a services entry that is not written literally is asked about.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const config = m.config;
    if (!config) return [];
    const mapping = m.settings.environments;
    const prodEnvs = new Set(Object.entries(mapping ?? {}).filter(([, e]) => e.production === true).map(([name]) => name));
    const prodInConfig = config.environments.filter((e) => prodEnvs.has(e.name));
    const { resolve, compare } = resourceIdentities(config, m.settings);
    const prodBindings = Map.groupBy(
      prodInConfig.flatMap((env) => env.bindings.map((binding) => ({ env, type: binding.type, resource: resolve(binding, env) }))),
      (b) => b.type,
    );
    // Passing needs both sides: some production is named and its resources are readable, and this environment is said not to be production.
    // By name: the top level and env.default share one, so equal counts can hide a production environment not read.
    const prodKnown = prodEnvs.size > 0 && [...prodEnvs].every((n) => prodInConfig.some((e) => e.name === n));
    const productionDone = productionDoneWhen(config);
    const scope = { examined: [config.file, "flareplan.yaml"], not_examined: [] };
    const out: CheckResult[] = [];
    for (const [envIndex, env] of config.environments.entries()) {
      // The keys of the bindings whose remote flag the config does not state, each asked about below.
      const unread = new Set<string>();
      env.bindings.forEach((b, i) => {
        if (!("remote" in b) || b.remote === false) return;
        const subject = `${env.name}.${b.name ?? `${b.type}#${i}`}`;
        // The binding by position, where inspect --json shows it (config.environments[i].bindings[j]), as config.plaintext-secret names a var.
        const position = { env_index: envIndex, env_binding_index: i, config_path: `environments[${envIndex}].bindings[${i}]` };
        const evidence = [{ type: "config" as const, file: config.file, path: configKeyOf(b) }];
        const base = { subject, provenance: "observed" as const, freshness: "current" as const, evidence, scope };
        if (b.remote === null) {
          // A spread, a computed part or a __proto__ key in its entry may set `remote: true` and a production resource.
          unread.add(configKeyOf(b));
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "unknown",
              severity: "critical",
              message: `${subject}'s remote flag is not written as a key of its own entry (a spread, a computed part or a __proto__ key may set it), so whether it is remote, and which resource it uses, is not known: if it is remote, a local run uses the real resource, which may be production's.`.slice(0, 500),
              actions: [askUser("remote_binding_flag_unknown", position, "the config writes this binding's remote flag and resource literally")],
            }),
          );
          return;
        }
        const resource = resolve(b, env);
        const inProd = prodEnvs.has(env.name);
        const candidates = prodBindings.get(b.type) ?? [];
        const comparisons = !inProd && resource
          ? candidates.flatMap((p) => p.resource ? [compare(resource, env, p.resource, p.env)] : [])
          : [];
        // The config alone proves sharing, so it fails even when the environment is missing from the mapping.
        const sharesProd = comparisons.includes("same");
        // A non-literal value may hide a production resource of this kind.
        const top = configKeyOf(b).split(".")[0]!;
        const prodUnread = candidates.some((p) => p.resource === null) || prodInConfig.some((e) => e.unresolved.some((u) => u.key === "*" || u.key === top));
        const accountUnknown = comparisons.includes("account_unknown");
        const databaseUnknown = comparisons.includes("database_unknown");
        if (inProd || sharesProd) {
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "fail",
              severity: "critical",
              message: (inProd
                ? `${subject} is remote and belongs to an environment marked production, so a local run can write to production.`
                : `${subject} is remote and points to a resource that an environment marked production also uses, so a local run can write to production.`
              ).slice(0, 500),
              actions: [],
            }),
          );
        } else if (b.type !== "kv" && b.type !== "d1" && b.type !== "r2") {
          // The config's resource of this kind (a Vectorize index, an AI binding) is not read, so nothing was compared.
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "unknown",
              severity: "critical",
              message: `${subject} is remote, and FlarePlan does not compare resources of this kind between environments, so whether a local run uses a production resource is not known.`.slice(0, 500),
              actions: [askUser("remote_binding_kind_not_compared", position, "the binding is no longer remote, or a person has checked that its resource is not one an environment marked production uses")],
            }),
          );
        } else if (!resource || prodUnread || accountUnknown || databaseUnknown) {
          const reasons: string[] = [];
          const required: string[] = [];
          if (!resource || prodUnread) {
            // A reference that holds a home path is literal too, but not read (decision 21): only one without it can be.
            const home = [env, ...prodInConfig].some((e) => homeUnread(e, [top]));
            reasons.push(`At least one resource reference could not be read literally${home ? " or holds a home-directory path" : ""}.`);
            required.push(`the remote binding and production bindings of its kind are written literally with their resource references${home ? ", which hold no home-directory path" : ""}`);
            if (!resource) unread.add(configKeyOf(b));
          }
          if (accountUnknown) {
            reasons.push("A production resource has the same name and it is unclear whether both environments use one account.");
            required.push(
              "each matching pair with unresolved accounts has literal account_id values or a shared account label that establishes one account" +
                (b.type === "d1" ? ", or both bindings of the pair have literal database_id values" : ""),
            );
          }
          if (databaseUnknown) {
            reasons.push("A D1 name could not be matched to a database ID.");
            required.push("the D1 bindings in unresolved comparisons have literal database_id values");
          }
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "unknown",
              severity: "critical",
              message: `Whether a local run using ${subject} can write to production is unknown. ${reasons.join(" ")}`.slice(0, 500),
              actions: [askUser("remote_binding_resource_unknown", position, required.join(". "))],
            }),
          );
        } else if (mapping?.[env.name]?.production === false && prodKnown) {
          out.push(result(bindingRemoteToProd, { ...base, status: "pass", severity: "info", message: `${subject} is remote, ${env.name} is marked not production, and no environment marked production uses the same resource.`.slice(0, 500), actions: [] }));
        } else {
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "unknown",
              severity: "critical",
              message: `${subject} is remote. The comparison needs at least one environment marked production, with every marked environment present in the config. This binding's environment also needs a production flag.`.slice(0, 500),
              actions: [
                makeAction(`binding.remote-to-prod#${position.config_path}`, {
                  kind: "confirm_account",
                  actor: "user",
                  template: "remote_binding_production_unknown",
                  params: position,
                  argv: ["check"],
                  doneWhen: productionDone,
                }),
              ],
            }),
          );
        }
      });
      // An entry with no literal name never becomes a binding, a spread over the whole environment may add any, and a
      // spread or computed name in the env map (`env`, listed in the default environment) may add whole environments:
      // what the config does not show may be remote and use a production resource. A key a binding above asks about is
      // not asked again when spreads in its entries are all that is unread there: such an entry with a literal name is a
      // binding, asked about above or local for certain. A service binding may be remote too (its flag is not kept, so
      // only an unread entry is seen).
      for (const key of new Set(env.unresolved.map((u) => u.key))) {
        if (key !== "*" && key !== "env" && key !== "services" && !REMOTE_KEYS.has(key)) continue;
        if (unread.has(key) && env.unresolved.every((u) => u.key !== key || u.reason === DYNAMIC_REASON)) continue;
        const subject = `${env.name}.${key}`;
        const part = key === "*" ? `the ${env.name} environment` : key === "env" ? "the env map" : `${key} in the ${env.name} environment`;
        const home = env.unresolved.some((u) => u.key === key && u.reason === HOME_PATH_REASON);
        // The same part by position, for the Action: the top level is FlarePlan's "default", a named one environments[i].
        const at = envIndex === 0 ? "the default environment" : `the environment at environments[${envIndex}]`;
        const partAt = key === "*" ? at : key === "env" ? "the env map" : `${key} in ${at}`;
        // Where that part is: a named environment's keys sit under environments[i], the top level's at the root.
        const configPath = envIndex === 0 ? (key === "*" ? "." : key) : key === "*" ? `environments[${envIndex}]` : `environments[${envIndex}].${key}`;
        out.push(
          result(bindingRemoteToProd, {
            subject,
            provenance: "observed",
            freshness: "current",
            evidence: [{ type: "config", file: config.file, path: key }],
            scope,
            status: "unknown",
            severity: "critical",
            message: `Part of ${part} is not written literally${home ? " or holds a home-directory path, which is not read" : ""}, so a binding there may be remote and use a production resource; whether a local run can write to production is not known.`.slice(0, 500),
            actions: [askUser("remote_binding_unread", { env_index: envIndex, key, config_path: configPath }, `the config writes every binding of ${partAt} literally${home ? ", in names and values that hold no home-directory path" : ""}`)],
          }),
        );
      }
    }
    return out;
  },
};
