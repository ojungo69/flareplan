import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configKeyOf } from "./binding-declared-vs-used.ts";
import { resourceKey } from "./env-resource-mapping.ts";
import { result, type Rule } from "./types.ts";

export const bindingRemoteToProd: Rule = {
  id: "binding.remote-to-prod",
  version: 1,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  sources: ["SF-remote-bindings-flag", "SF-remote-bindings-real-resources"],
  limitations: [
    "Production is only what environments.<name>.production says in flareplan.yaml; names such as production or prod never decide a result.",
    "A remote binding is compared with other environments only for KV, D1 and R2 resources, by the ID or name written in the config.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const config = m.config;
    if (!config) return [];
    const mapping = m.settings.environments;
    const prodEnvs = new Set(Object.entries(mapping ?? {}).filter(([, e]) => e.production === true).map(([name]) => name));
    const prodResources = new Set(config.environments.filter((e) => prodEnvs.has(e.name)).flatMap((e) => e.bindings.map(resourceKey)));
    const scope = { examined: [config.file, "flareplan.yaml"], not_examined: [] };
    const out: CheckResult[] = [];
    for (const env of config.environments) {
      for (const b of env.bindings) {
        if (!("remote" in b) || !b.remote) continue;
        const subject = `${env.name}.${b.name ?? b.type}`;
        const evidence = [{ type: "config" as const, file: config.file, path: configKeyOf(b) }];
        const base = { subject, provenance: "observed" as const, freshness: "current" as const, evidence, scope };
        const key = resourceKey(b);
        const inProd = prodEnvs.has(env.name);
        const sharesProd = !inProd && key !== null && prodResources.has(key);
        if (!mapping?.[env.name]) {
          out.push(
            result(bindingRemoteToProd, {
              ...base,
              status: "unknown",
              severity: "critical",
              message: `${subject} is remote, so local runs use the real resource, but flareplan.yaml does not say whether the ${env.name} environment is production.`.slice(0, 500),
              actions: [
                makeAction(`binding.remote-to-prod:${subject}`, {
                  kind: "confirm_account",
                  actor: "user",
                  template: "remote_binding_unmapped",
                  params: { env: env.name },
                  argv: ["check"],
                  doneWhen: `flareplan.yaml has environments.${env.name} with production set`,
                }),
              ],
            }),
          );
        } else if (inProd || sharesProd) {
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
        } else {
          out.push(result(bindingRemoteToProd, { ...base, status: "pass", severity: "info", message: `${subject} is remote and no environment marked production uses the same resource.`.slice(0, 500), actions: [] }));
        }
      }
    }
    return out;
  },
};
