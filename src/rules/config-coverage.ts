import { HOME_CHECKED, HOME_PATH_REASON, HOME_UNKNOWN_KEY } from "../collect/config/normalize.ts";
import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { result, type Rule } from "./types.ts";

const list = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

/**
 * The backstop of decision 21 (its addendum on the catch-all for unread parts, in
 * docs/superpowers/specs/2026-12-11-home-path-decisions.md):
 * a part of the config the reader leaves unread because it holds a home path may declare or set anything, so the
 * environment it sits in is unknown here, whether or not a rule that reads that part says so too. Only FlarePlan's key
 * names and counts reach the result: a key the reader does not list (HOME_CHECKED) shows as unknown_keys.
 */
export const configCoverage: Rule = {
  id: "config.coverage",
  summary:
    "The Wrangler config was read with no part left unread because a string there holds a home-directory path; an environment with such a part is unknown, never a pass.",
  version: 3,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // Bindings and vars are given per environment, so an unread part of one may declare any of them there.
  sources: ["SF-env-bindings-vars-per-env", "SF-env-non-inheritable-def"],
  limitations: [
    "Only parts left unread because they hold a home-directory path are reported here (decision 21). One left unread because it is not written literally is not: only a rule that reads that part may report it (issue #17).",
    "The result names the config keys by FlarePlan's names, never their text; a key FlarePlan does not list is reported as unknown_keys.",
    "An environment whose name holds a home-directory path is not read: the top level reports it under env.",
    "Each environment is named by its position (environments[i]), never by its name, which is config text.",
    "A key an environment takes from the top level is listed, and asked for, as the top-level key.",
  ],
  reads: ["config"],
  evaluate(m: Model): CheckResult[] {
    const c = m.config;
    if (!c) return [];
    return c.environments.flatMap((env, envIndex) => {
      // The compare function is there for the analyzer (SonarCloud S2871 flags a bare sort()): distinct keys sort by
      // code unit either way.
      const keys = [...new Set(env.unresolved.filter((u) => u.reason === HOME_PATH_REASON).map((u) => (HOME_CHECKED.includes(u.key) ? u.key : HOME_UNKNOWN_KEY)))].sort((a, b) => (a < b ? -1 : 1));
      if (keys.length === 0) return [];
      const place = `environments[${envIndex}]`;
      // A key the environment takes from the top level is written there, and fixed there.
      const inherited = new Set(env.unresolved.filter((u) => u.reason === HOME_PATH_REASON && u.inherited).map((u) => u.key));
      const fromTop = keys.filter((k) => inherited.has(k));
      const parts = keys.filter((k) => k !== HOME_UNKNOWN_KEY && !inherited.has(k));
      const names = keys.includes(HOME_UNKNOWN_KEY);
      const what = [
        parts.length > 0 ? `the names and values in ${list(parts)} of this environment's Wrangler config` : "",
        fromTop.length > 0 ? `the top-level ${list(fromTop)} this environment inherits` : "",
        names ? "the key names of this environment's Wrangler config" : "",
      ].filter(Boolean);
      const isTop = envIndex === 0 && env.name === "default";
      const label = (k: string) => (inherited.has(k) || isTop ? k : `${place}.${k}`);
      return [
        result(configCoverage, {
          // By position, never by name: an environment's name is config text, and a name may look like a position.
          subject: place,
          status: "unknown",
          freshness: "current",
          provenance: "observed",
          severity: "medium",
          message: `Part of this environment's Wrangler config was not read because a string there holds a home-directory path (${keys.join(", ")}), so what it declares or sets is not known.`,
          evidence: [{ type: "config", file: c.file, path: place }],
          scope: {
            examined: [c.file.slice(0, 300)],
            not_examined: keys.map((k) => ({ item: `${c.file}#${label(k)}`.slice(0, 300), reason: "outside_root" as const })),
          },
          actions: [
            makeAction(`${configCoverage.id}#${place}`, {
              kind: "ask_user",
              actor: "user",
              template: "config_home_path_unread",
              params: { env_index: envIndex, keys: keys.join(", "), key_count: keys.length },
              argv: ["check"],
              doneWhen: `${list(what)} ${what.length === 1 && fromTop.length === 1 ? "holds" : "hold"} no home-directory path${names ? " (rename or remove the key that does)" : ""}`,
            }),
          ],
        }),
      ];
    });
  },
};
