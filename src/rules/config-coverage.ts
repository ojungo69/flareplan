import { HOME_CHECKED, HOME_PATH_REASON, HOME_UNKNOWN_KEY } from "../collect/config/normalize.ts";
import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { sharesEnvName } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

const list = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

/**
 * The backstop of decision 21 ("追記: 読まなかった部分の受け皿" in docs/superpowers/specs/2026-12-11-home-path-decisions.md):
 * a part of the config the reader leaves unread because it holds a home path may declare or set anything, so the
 * environment it sits in is unknown here, whether or not a rule that reads that part says so too. Only FlarePlan's key
 * names and counts reach the result: a key the reader does not list (HOME_CHECKED) shows as unknown_keys.
 */
export const configCoverage: Rule = {
  id: "config.coverage",
  summary:
    "The Wrangler config was read with no part left unread because a string there holds a home-directory path; an environment with such a part is unknown, never a pass.",
  version: 1,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // Bindings and vars are given per environment, so an unread part of one may declare any of them there.
  sources: ["SF-env-bindings-vars-per-env", "SF-env-non-inheritable-def"],
  limitations: [
    "Only parts left unread because they hold a home-directory path are reported here (decision 21). One left unread because it is not written literally is not: only a rule that reads that part may report it (issue #17).",
    "The result names the config keys by FlarePlan's names, never their text; a key FlarePlan does not list is reported as unknown_keys.",
    "An environment whose name holds a home-directory path is not read: the top level reports it under env.",
  ],
  reads: ["config"],
  evaluate(m: Model): CheckResult[] {
    const c = m.config;
    if (!c) return [];
    return c.environments.flatMap((env, envIndex) => {
      const keys = [...new Set(env.unresolved.filter((u) => u.reason === HOME_PATH_REASON).map((u) => (HOME_CHECKED.includes(u.key) ? u.key : HOME_UNKNOWN_KEY)))].sort();
      if (keys.length === 0) return [];
      const place = `environments[${envIndex}]`;
      const parts = keys.filter((k) => k !== HOME_UNKNOWN_KEY);
      const names = keys.includes(HOME_UNKNOWN_KEY);
      const what = [parts.length > 0 ? `the names and values in ${list(parts)}` : "", names ? "the key names" : ""].filter(Boolean).join(", and ");
      const isTop = envIndex === 0 && env.name === "default";
      return [
        result(configCoverage, {
          subject: env.name === "" || sharesEnvName(c.environments, env) ? place : env.name,
          status: "unknown",
          freshness: "current",
          provenance: "observed",
          severity: "medium",
          message: `Part of this environment's Wrangler config was not read because a string there holds a home-directory path (${keys.join(", ")}), so what it declares or sets is not known.`,
          evidence: [{ type: "config", file: c.file, path: place }],
          scope: {
            examined: [c.file],
            not_examined: keys.map((k) => ({ item: `${c.file}#${isTop ? "" : `${place}.`}${k}`.slice(0, 300), reason: "outside_root" as const })),
          },
          actions: [
            makeAction(`${configCoverage.id}#${place}`, {
              kind: "ask_user",
              actor: "user",
              template: "config_home_path_unread",
              params: { env_index: envIndex, keys: keys.join(", "), key_count: keys.length },
              argv: ["check"],
              doneWhen: `${what} of this environment's Wrangler config hold no home-directory path${names ? " (rename or remove the key that does)" : ""}`,
            }),
          ],
        }),
      ];
    });
  },
};
