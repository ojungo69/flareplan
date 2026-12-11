import { makeAction } from "../core/actions.ts";
import { jsonShowsAsIs } from "../core/output.ts";
import { PLAIN_VAR_KEY } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configScope, factRefs, sharesEnvName } from "./heuristic-support.ts";
import { result, type Rule, SUBJECT_MAX } from "./types.ts";

const SECRET_NAME = /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|API_?KEY|PRIVATE_?KEY)(S)?(_|$)/;
// Names that look secret but are not: addresses, labels and public keys. Whole name segments: REPUBLIC is not PUBLIC.
const NOT_SECRET = /(_URL|_ENDPOINT|_NAME|_ID)$|(^|_)(PUBLIC|PUBLISHABLE|SITE_KEY)(_|$)/;
// The Model keeps no value, only its type and length; a very short value is unlikely to be a credential.
const MIN_LENGTH = 8;

export const configPlaintextSecret: Rule = {
  id: "config.plaintext-secret",
  summary:
    "No secret-looking value sits in plain `vars` of the Wrangler config; the value itself is never printed.",
  version: 9,
  kind: "heuristic",
  maturity: "draft",
  products: ["workers"],
  sources: ["SF-vars-not-for-secrets", "SF-secrets-vs-vars-visibility"],
  limitations: [
    "Draft: a finding here does not count toward --strict.",
    "The value is never read or printed. Only the name, the value type and the length are used, so a prefix or entropy check is not possible.",
    "A var a person lists under plain_vars in .flareplan/flareplan.yaml (as <environment>.<NAME>) is not_applicable. The listing is by name: a real secret put in that var later is not seen.",
    "plain_vars is not read, and no Action offers it, for a var no entry can name alone: in an environment whose name another one shares (the top level and a named environment called default; one entry would name the vars of both, maybe in two accounts) or whose name is empty, and for a var whose environment and name join to the same text as another var's (names may hold dots). Such a var is settled only by moving it to a secret.",
    "No Action offers plain_vars for a subject a result cannot show as it is (longer than 300 characters, or holding what output redacts or hides: a secret-shaped string, a run of 32 hex digits, a home path): it could not be copied. An entry with the whole subject still counts.",
  ],
  reads: ["config", "settings"],
  evaluate(m: Model): CheckResult[] {
    const rule = configPlaintextSecret;
    if (!m.config) return [];
    const scope = configScope(m);
    // Vars a person confirmed are not secrets (decision 12): the answer the Action asks for, kept in the project settings.
    const plain = new Set(m.settings.plain_vars ?? []);
    const out: CheckResult[] = [];
    // Names may hold dots, so two vars can join to one subject (prod.eu + API_TOKEN, prod + eu.API_TOKEN): one entry
    // would settle both, maybe in two accounts.
    const subjects = new Map<string, number>();
    for (const e of m.config.environments) {
      for (const b of e.bindings) {
        if (b.type !== "var") continue;
        const s = `${e.name}.${b.name}`;
        subjects.set(s, (subjects.get(s) ?? 0) + 1);
      }
    }
    for (const [envIndex, env] of m.config.environments.entries()) {
      // The top level and a named environment called default give their vars one subject, so one entry would name the
      // vars of both: plain_vars is read for neither, and no done_when offers it (as resourceIdentities reads no label).
      const sharedName = sharesEnvName(m.config.environments, env);
      for (const [bindingIndex, b] of env.bindings.entries()) {
        if (b.type !== "var" || b.value_type !== "string" || b.kept_value !== null || b.length < MIN_LENGTH) continue;
        const name = b.name.toUpperCase();
        if (!SECRET_NAME.test(name) || NOT_SECRET.test(name)) continue;
        const subject = `${env.name}.${b.name}`;
        const evidence = [{ type: "config" as const, file: m.config.file, path: `vars.${b.name}` }, ...factRefs("SF-vars-not-for-secrets")];
        // The plain_vars entry for this var, or null when none can name it alone: a shared environment name, a subject
        // another var also gives, or a subject the schema refuses (an empty environment name). Without one, no Action
        // offers the settings file.
        const entry = !sharedName && env.name !== "" && subjects.get(subject) === 1 && PLAIN_VAR_KEY.test(subject) ? subject : null;
        // The Action's seed: the subject, so the ID stays as environments come and go; where the subject names more than
        // this var (two vars of one name in one environment included), the var's position, after "#" rather than ":", so
        // no subject can spell that form.
        const configPath = `environments[${envIndex}].bindings[${bindingIndex}]`;
        const seed = !sharedName && subjects.get(subject) === 1 ? `:${subject}` : `#${configPath}`;
        // Offered only for a subject the result shows whole and as it is: a cut or redacted one cannot be copied into
        // plain_vars, though an entry with the whole subject still counts.
        const offered = entry !== null && subject.length <= SUBJECT_MAX && jsonShowsAsIs(subject);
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
              makeAction(`${rule.id}${seed}`, {
                kind: "ask_user",
                actor: "user",
                template: "var_may_be_secret",
                // FlarePlan's own position of the var (decision 16): its name is the key in vars, so no Wrangler path
                // names it without the name. config_path is where inspect --json shows it (config.environments[i].bindings[j]).
                params: { env_index: envIndex, env_binding_index: bindingIndex, config_path: configPath },
                argv: ["check"],
                options: offered ? ["secret", "not-a-secret"] : ["secret"],
                doneWhen: `the var in this result's subject is moved to a secret${offered ? ", or .flareplan/flareplan.yaml lists this result's subject under plain_vars" : ""}`,
              }),
            ],
          }),
        );
      }
    }
    return out;
  },
};
