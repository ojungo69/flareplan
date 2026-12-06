import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { resourceKey } from "./env-resource-mapping.ts";
import { result, type Rule } from "./types.ts";

export const bindingRemoteToProd: Rule = {
  id: "binding.remote-to-prod",
  version: 2,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  sources: ["SF-remote-bindings-flag", "SF-remote-bindings-real-resources"],
  limitations: [
    "Production is only what environments.<name>.production says in flareplan.yaml; names such as production or prod never decide a result.",
    "A remote binding is compared with other environments only for KV, D1 and R2 resources, by the ID or name written in the config; a remote binding of any other kind is unknown outside production.",
    "A KV, D1 or R2 binding passes only when its resource and every production resource of its kind are written literally.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const config = m.config;
    if (!config) return [];
    const mapping = m.settings.environments;
    const prodEnvs = new Set(Object.entries(mapping ?? {}).filter(([, e]) => e.production === true).map(([name]) => name));
    const prodInConfig = config.environments.filter((e) => prodEnvs.has(e.name));
    const prodResources = new Set(prodInConfig.flatMap((e) => e.bindings.map(resourceKey)));
    // Passing needs both sides: some production is named and its resources are readable, and this environment is said not to be production.
    const prodKnown = prodEnvs.size > 0 && prodInConfig.length === prodEnvs.size;
    const scope = { examined: [config.file, "flareplan.yaml"], not_examined: [] };
    const out: CheckResult[] = [];
    for (const env of config.environments) {
      env.bindings.forEach((b, i) => {
        if (!("remote" in b) || !b.remote) return;
        const subject = `${env.name}.${b.name ?? `${b.type}#${i}`}`;
        const evidence = [{ type: "config" as const, file: config.file, path: configKeyOf(b) }];
        const base = { subject, provenance: "observed" as const, freshness: "current" as const, evidence, scope };
        const key = resourceKey(b);
        const inProd = prodEnvs.has(env.name);
        // The config alone proves sharing, so it fails even when the environment is missing from the mapping.
        const sharesProd = !inProd && key !== null && prodResources.has(key);
        // "No production resource is the same one" needs this binding's resource and every production one of its kind
        // read literally: not behind a spread or a non-literal part, and each with an id or name.
        const top = configKeyOf(b).split(".")[0];
        const prodUnread = prodInConfig.some((e) => e.unresolved.some((u) => u.key === "*" || u.key === top) || e.bindings.some((x) => x.type === b.type && resourceKey(x) === null));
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
              actions: [
                makeAction(`binding.remote-to-prod:${subject}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "remote_binding_kind_not_compared",
                  params: { env: env.name },
                  argv: ["check"],
                  doneWhen: `the binding is no longer remote, or a person has checked that its resource is not one an environment marked production uses`,
                }),
              ],
            }),
          );
        } else if (key === null || prodUnread) {
          // A resource on either side is not written literally (a spread or a non-literal id): it may be production's.
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "unknown",
              severity: "critical",
              message: `${subject} is remote, and the config does not name it or a production resource of its kind literally, so whether a local run writes to a production resource is not known.`.slice(0, 500),
              actions: [
                makeAction(`binding.remote-to-prod:${subject}`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "remote_binding_resource_unknown",
                  params: { env: env.name },
                  argv: ["check"],
                  doneWhen: `the config names the resources of this remote binding and of every production environment literally`,
                }),
              ],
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
              message: `${subject} is remote, so local runs use the real resource, but flareplan.yaml does not establish which environment is production and that ${env.name} is not.`.slice(0, 500),
              actions: [
                makeAction(`binding.remote-to-prod:${subject}`, {
                  kind: "confirm_account",
                  actor: "user",
                  template: "remote_binding_production_unknown",
                  params: { env: env.name },
                  argv: ["check"],
                  doneWhen: `flareplan.yaml sets production for environments.${env.name} and marks one mapped environment production: true`,
                }),
              ],
            }),
          );
        }
      });
    }
    return out;
  },
};
