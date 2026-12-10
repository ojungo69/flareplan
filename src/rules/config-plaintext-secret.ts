import { makeAction } from "../core/actions.ts";
import { PLAIN_VAR_KEY } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configScope, factRefs, sharesEnvName } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

const SECRET_NAME = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_?KEY|PRIVATE_?KEY)(S)?(_|$)/;
// Names that look secret but are not: addresses, labels and public keys. Whole name segments: REPUBLIC is not PUBLIC.
const NOT_SECRET = /(_URL|_ENDPOINT|_NAME|_ID)$|(^|_)(PUBLIC|PUBLISHABLE|SITE_KEY)(_|$)/;
// The Model keeps no value, only its type and length; a very short value is unlikely to be a credential.
const MIN_LENGTH = 8;

export const configPlaintextSecret: Rule = {
  id: "config.plaintext-secret",
  summary:
    "No secret-looking value sits in plain `vars` of the Wrangler config; the value itself is never printed.",
  version: 4,
  kind: "heuristic",
  maturity: "draft",
  products: ["workers"],
  sources: ["SF-vars-not-for-secrets", "SF-secrets-vs-vars-visibility"],
  limitations: [
    "Draft: a finding here does not count toward --strict.",
    "The value is never read or printed. Only the name, the value type and the length are used, so a prefix or entropy check is not possible.",
    "A var a person lists under plain_vars in .flareplan/flareplan.yaml (as <environment>.<NAME>) is not_applicable. The listing is by name: a real secret put in that var later is not seen.",
    "An entry matches the subject's text, and names may hold dots: two vars whose environment and name join to the same text share one entry.",
    "plain_vars is not read, and no Action offers it, for a var no entry can name alone: in an environment whose name another one shares (the top level and a named environment called default; one entry would name the vars of both, maybe in two accounts) or whose name is empty. Such a var is settled only by moving it to a secret.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const rule = configPlaintextSecret;
    if (!m.config) return [];
    const scope = configScope(m);
    // Vars a person confirmed are not secrets (decision 12): the answer the Action asks for, kept in the project settings.
    const plain = new Set(m.settings.plain_vars ?? []);
    const out: CheckResult[] = [];
    for (const env of m.config.environments) {
      // The top level and a named environment called default give their vars one subject, so one entry would name the
      // vars of both: plain_vars is read for neither, and no done_when offers it (as resourceIdentities reads no label).
      const sharedName = sharesEnvName(m.config.environments, env);
      for (const b of env.bindings) {
        if (b.type !== "var" || b.value_type !== "string" || b.kept_value !== null || b.length < MIN_LENGTH) continue;
        const name = b.name.toUpperCase();
        if (!SECRET_NAME.test(name) || NOT_SECRET.test(name)) continue;
        const subject = `${env.name}.${b.name}`;
        const evidence = [{ type: "config" as const, file: m.config.file, path: `vars.${b.name}` }, ...factRefs("SF-vars-not-for-secrets")];
        // The plain_vars entry for this var, or null when none can name it alone: a shared environment name, or a subject
        // the schema refuses (an empty environment name). Without one, no Action offers the settings file.
        const entry = !sharedName && env.name !== "" && PLAIN_VAR_KEY.test(subject) ? subject : null;
        if (entry !== null && plain.has(entry)) {
          out.push(
            result(rule, {
              subject,
              status: "not_applicable",
              freshness: "current",
              provenance: "observed",
              severity: "info",
              message: `.flareplan/flareplan.yaml lists ${subject} under plain_vars, which records it as not a secret.`,
              evidence,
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
            provenance: "inferred",
            severity: "medium",
            message: `${b.name} looks like a secret but is set as a plain var, which is stored in the config file and shown in the dashboard. Use a secret if it is one.`,
            evidence,
            scope,
            actions: [
              makeAction(`${rule.id}:${subject}`, {
                kind: "ask_user",
                actor: "user",
                template: "var_may_be_secret",
                params: { var: b.name, env: env.name },
                argv: ["check"],
                options: entry === null ? ["secret"] : ["secret", "not-a-secret"],
                doneWhen: `the var in this result's subject is moved to a secret${entry === null ? "" : ", or .flareplan/flareplan.yaml lists this result's subject under plain_vars"}`,
              }),
            ],
          }),
        );
      }
    }
    return out;
  },
};
