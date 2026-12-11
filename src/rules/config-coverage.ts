import { DYNAMIC_REASON, HOME_CHECKED, HOME_PATH_REASON, HOME_UNKNOWN_KEY, MISSING_BINDING_NAME } from "../collect/config/normalize.ts";
import { makeAction } from "../core/actions.ts";
import type { ProjectConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { result, type Rule } from "./types.ts";

const list = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`);

const checkedSections = new Set([...HOME_CHECKED, "queues.producers", "*"]);

const settingsGaps = [
  {
    reason: DYNAMIC_REASON,
    subject: "dynamic settings",
    key: "dynamic",
    template: "config_dynamic_unread",
    message: "Some settings in the selected Wrangler config could not be read literally. A wildcard marks additional keys that an expression may supply.",
    doneWhen: "the affected settings are literal in the selected Wrangler config, or flareplan.yaml selects the resolved literal config used for the same deployment",
  },
  {
    reason: MISSING_BINDING_NAME,
    subject: "unnamed bindings",
    key: "binding-name",
    template: "config_binding_name_unread",
    message: "A binding declaration is missing a required literal name, so which binding it declares is unknown.",
    doneWhen: "each affected declaration has a non-empty literal string in its required binding name field, or the declaration is removed",
  },
] as const;

/** Report only FlarePlan's own key names and positions. Ask about a masked name first when an expression or home path hides it. */
function settingsCoverage(config: ProjectConfig, gap: typeof settingsGaps[number]): CheckResult[] {
  const paths = new Set<string>();
  for (const [i, env] of config.environments.entries()) {
    const prefix = i === 0 ? "" : `environments[${i}].`;
    const explained = new Set(env.unresolved.filter((u) => u.reason === HOME_PATH_REASON || u.reason === DYNAMIC_REASON).map((u) => u.key));
    // Producer declarations report missing names under queues, while their expressions use queues.producers.
    if (explained.has("queues.producers")) explained.add("queues");
    for (const u of env.unresolved) {
      if (u.reason !== gap.reason || !checkedSections.has(u.key)) continue;
      if (gap.reason === MISSING_BINDING_NAME && explained.has(u.key)) continue;
      paths.add(`${prefix}${u.key}`);
    }
  }
  if (paths.size === 0) return [];
  const positions = [...paths];
  return [result(configCoverage, {
    subject: gap.subject,
    status: "unknown",
    freshness: "current",
    provenance: "observed",
    severity: "medium",
    message: gap.message,
    evidence: positions.slice(0, 20).map((path) => ({ type: "config", file: config.file, path })),
    scope: {
      examined: [config.file.slice(0, 300)],
      not_examined: positions.map((key) => ({ item: `${config.file}#${key}`.slice(0, 300), reason: "unsupported_syntax" })),
    },
    actions: [makeAction(`${configCoverage.id}#${gap.key}`, {
      kind: "ask_user",
      actor: "user",
      template: gap.template,
      argv: ["check"],
      doneWhen: gap.doneWhen,
    })],
  })];
}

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
    "Reports settings left unread because of a home-directory path, a dynamic expression in a checked section or a binding declaration missing its required literal name.",
  version: 6,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // Bindings and vars are given per environment, so an unread part of one may declare any of them there.
  sources: ["SF-env-bindings-vars-per-env", "SF-env-non-inheritable-def"],
  limitations: [
    "A wildcard leaves the additional keys of a scope unknown. Keys the config writes literally after its last spread can still be read.",
    "The result names the config keys by FlarePlan's names, never their text; a key FlarePlan does not list is reported as unknown_keys.",
    "An environment whose name holds a home-directory path is not read: the top level reports it under env.",
    "Each environment is named by its position (environments[i]), never by its name, which is config text.",
    "A key an environment takes from the top level is listed, and asked for, as the top-level key.",
  ],
  reads: ["config"],
  evaluate(m: Model): CheckResult[] {
    const c = m.config;
    if (!c) return [];
    const home = c.environments.flatMap((env, envIndex) => {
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
    return [...home, ...settingsGaps.flatMap((gap) => settingsCoverage(c, gap))];
  },
};
