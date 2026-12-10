import { HOME_PATH_REASON } from "../collect/config/normalize.ts";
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
  version: 8,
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
    "Vars the config reader does not read (a spread or computed part, a vars table that is not one, or a var name that holds a home path) are unknown for their environment as a whole (subject <environment>.vars): a secret-looking value among them is not ruled out.",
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
      // Vars the reader did not read may hold a secret-looking value: a partial listing never means absent. The
      // Action names the environment by its place, so it holds no config text and two environments never share it.
      const unread = env.unresolved.filter((u) => u.key === "vars" || u.key === "*");
      if (unread.length > 0) {
        const place = envIndex === 0 && env.name === "default" ? "vars" : `environments[${envIndex}].vars`;
        // A home path is literal too (decision 21): only names and values without one are read.
        const home = unread.some((u) => u.reason === HOME_PATH_REASON);
        out.push(
          result(rule, {
            subject: `${env.name}.vars`.slice(0, SUBJECT_MAX),
            status: "unknown",
            freshness: "current",
            provenance: "observed",
            severity: "medium",
            message: `Not every var of this environment could be read (one is not written literally${home ? " or holds a home-directory path" : ""}), so a secret-looking value set as a plain var there is not ruled out.`,
            evidence: [{ type: "config" as const, file: m.config.file, path: place }],
            scope,
            actions: [
              makeAction(`${rule.id}#environments[${envIndex}].vars`, {
                kind: "ask_user",
                actor: "user",
                template: "vars_unread",
                params: { env_index: envIndex },
                argv: ["check"],
                doneWhen: `the vars of this result's environment are written as literal names and values${home ? " that hold no home-directory path" : ""}`,
              }),
            ],
          }),
        );
      }
      // The top level and a named environment called default give their vars one subject, so one entry would name the
      // vars of both: plain_vars is read for neither, and no done_when offers it (as resourceIdentities reads no label).
      const sharedName = sharesEnvName(m.config.environments, env);
      for (const b of env.bindings) {
        if (b.type !== "var" || b.value_type !== "string" || b.kept_value !== null || b.length < MIN_LENGTH) continue;
        const name = b.name.toUpperCase();
        if (!SECRET_NAME.test(name) || NOT_SECRET.test(name)) continue;
        const subject = `${env.name}.${b.name}`;
        const evidence = [{ type: "config" as const, file: m.config.file, path: `vars.${b.name}` }, ...factRefs("SF-vars-not-for-secrets")];
        // The plain_vars entry for this var, or null when none can name it alone: a shared environment name, a subject
        // another var also gives, or a subject the schema refuses (an empty environment name). Without one, no Action
        // offers the settings file.
        const entry = !sharedName && env.name !== "" && subjects.get(subject) === 1 && PLAIN_VAR_KEY.test(subject) ? subject : null;
        // The Action's seed: the subject, so the ID stays as environments come and go; where two vars give one subject,
        // the environment's place and the var's name, after "#" rather than ":", so no subject can spell that form.
        const seed = !sharedName && subjects.get(subject) === 1 ? `:${subject}` : `#${envIndex}:${b.name}`;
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
                params: { var: b.name, env: env.name },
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
