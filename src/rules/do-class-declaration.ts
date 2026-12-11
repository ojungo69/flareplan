import { posix } from "node:path";
import { codeSnapshotReexportUntrusted, resolveConfigPath, resolveEnvMain } from "../collect/code/snapshot.ts";
import { HOME_PATH_REASON, homeUnread } from "../collect/config/normalize.ts";
import { pathKey } from "../collect/config/read.ts";
import { makeAction } from "../core/actions.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configScope, factRefs } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

export const doClassDeclaration: Rule = {
  id: "do.class-declaration",
  summary:
    "Each environment declares the Durable Object classes it binds without `script_name` in `exports` or in `migrations`, never in both at once.",
  version: 40,
  kind: "heuristic",
  maturity: "draft",
  products: ["durable-objects"],
  sources: ["SF-do-exports-migrations-exclusive", "SF-do-exports-replaces-migrations", "SF-do-legacy-migrations-still-work"],
  limitations: [
    "Draft: a fail here does not count toward --strict.",
    "Bindings with a script_name point at another Worker's class and are not checked.",
    "A binding whose script_name is empty or not written as a string key of its own entry (a spread, a __proto__ key, a value that is not a string) is unknown: it may name this Worker's class. Its result names the binding by its place in the config, not by its name.",
    "A binding whose class_name is not written literally (a value that is not a string, or one that holds a home path, which is not read) is unknown: which class it binds is not known. Its result names the binding by its place in the config.",
    "Each environment's own declaration is read as the config reader reports it, without re-applying inheritance.",
    "A migrations-only declaration is reported as not_applicable with severity info: it is legacy but still works, and a heuristic rule cannot pass.",
  ],
  reads: ["config", "code"],
  evaluate(m: Model): CheckResult[] {
    const rule = doClassDeclaration;
    const scope = configScope(m);
    const out: CheckResult[] = [];
    const doFacts = m.code.facts.filter((f): f is Extract<typeof f, { kind: "do.class" }> => f.kind === "do.class");
    const hasPerEntryExports = doFacts.some((f) => f.exported_by !== undefined);
    const configDir = m.config ? posix.dirname(m.config.file) : ".";
    for (const [envIndex, env] of (m.config?.environments ?? []).entries()) {
      const isTopLevel = envIndex === 0 && env.name === "default";
      const prefix = isTopLevel ? "" : `env.${env.name}.`;
      const envPrefix = isTopLevel ? "" : `environments[${envIndex}].`;
      const unread = (key: string) => env.unresolved.some((u) => u.key === "*" || u.key === key);
      // A string that holds a home path is literal but not read (decision 21): only a value without one can be.
      const homeNote = (key: string, text: string) => (homeUnread(env, [key]) ? text : "");
      const { rawMain, mainUnresolved } = resolveEnvMain(m.config!, env);
      const inheritsMain = env.main_inherited === true || (env.main === undefined && !mainUnresolved);
      const mainPath = inheritsMain ? "main" : `${envPrefix}main`;
      const entryPath = resolveConfigPath(configDir, rawMain);
      const classes = new Set(
        entryPath === null
          ? []
          : doFacts.flatMap((f) =>
              hasPerEntryExports
                ? (f.exported_by?.[entryPath] ?? [])
                : rawMain === m.config!.main
                  ? (f.exported_names ?? [])
                  : [],
            ),
      );
      const entryExamined = entryPath !== null && (m.code.scope.examined.includes(entryPath) || (rawMain === m.config!.main && classes.size > 0));
      if (env.do.exports.length > 0 && env.do.migrations.length > 0) {
        out.push(result(rule, {
          subject: `${env.name}.durable_objects`,
          freshness: "current",
          provenance: "documented",
          scope,
          status: "fail",
          severity: "high",
          message: "This Worker uses both Durable Object exports and migrations. A Worker can use only one of these declaration forms.",
          evidence: [
            { type: "config", file: m.config!.file, path: `${prefix}exports`.slice(0, 200) },
            { type: "config", file: m.config!.file, path: `${prefix}migrations`.slice(0, 200) },
            ...factRefs("SF-do-exports-migrations-exclusive"),
          ],
          actions: [],
        }));
        continue;
      }
      if (env.do.migrations.length > 0 && unread("exports")) {
        // exports behind a spread or a non-literal part may also declare Durable Objects, which is exclusive with migrations.
        const configPath = `${envPrefix}durable_objects`;
        const subject = isTopLevel ? "default.durable_objects" : configPath;
        out.push(result(rule, {
          subject,
          freshness: "current",
          provenance: "inferred",
          scope,
          status: "unknown",
          severity: "medium",
          message: `This environment declares Durable Object migrations, and exports could not be read literally${homeNote("exports", " or holds a home-directory path")}, so whether it uses both declaration forms is not known.`,
          evidence: [
            { type: "config", file: m.config!.file, path: `${envPrefix}migrations`.slice(0, 200) },
            { type: "config", file: m.config!.file, path: fieldPath(env, envPrefix, "exports") },
          ],
          actions: [
            makeAction(`${rule.id}:${subject}`, {
              kind: "ask_user",
              actor: "user",
              template: "do_exports_unresolved",
              params: { env_index: envIndex, config_path: configPathOf(env, "exports", configPath) },
              argv: ["check"],
              doneWhen: `exports in the config is written literally${homeNote("exports", " and holds no home-directory path")}, so exports and migrations can be compared`,
            }),
          ],
        }));
        continue;
      }
      if (env.do.exports.length > 0 && unread("migrations")) {
        // migrations behind a spread or a non-literal part may also declare Durable Objects, which is exclusive with exports.
        const configPath = `${envPrefix}durable_objects`;
        const subject = isTopLevel ? "default.durable_objects" : configPath;
        out.push(result(rule, {
          subject,
          freshness: "current",
          provenance: "inferred",
          scope,
          status: "unknown",
          severity: "medium",
          message: `This environment declares Durable Object exports, and migrations could not be read literally${homeNote("migrations", " or holds a home-directory path")}, so whether it uses both declaration forms is not known.`,
          evidence: [
            { type: "config", file: m.config!.file, path: `${envPrefix}exports`.slice(0, 200) },
            { type: "config", file: m.config!.file, path: fieldPath(env, envPrefix, "migrations") },
          ],
          actions: [
            makeAction(`${rule.id}:${subject}`, {
              kind: "ask_user",
              actor: "user",
              template: "do_migrations_unresolved",
              params: { env_index: envIndex, config_path: configPathOf(env, "migrations", configPath) },
              argv: ["check"],
              doneWhen: `migrations in the config is written literally${homeNote("migrations", " and holds no home-directory path")}, so exports and migrations can be compared`,
            }),
          ],
        }));
        continue;
      }
      let doIdx = 0;
      for (const b of env.bindings) {
        if (b.type !== "durable_object") continue;
        const doNorm = doIdx++;
        if (b.script_name !== null && b.script_name !== "") continue;
        const rawIndex = b.raw_index ?? doNorm;
        const bindingPath = `${envPrefix}durable_objects.bindings[${rawIndex}]`;
        const subject = `${env.name}.${b.name}`;
        // "" is a script_name the config does not state literally, or states empty: the binding may name this Worker's
        // class, which must be declared here, or another Worker's. Never read it as another Worker's. The result names
        // the binding by its place in the config: its name and the environment's are config strings (untrusted[]).
        if (b.script_name === "") {
          out.push(
            result(rule, {
              subject: bindingPath,
              freshness: "current",
              provenance: "observed",
              scope,
              status: "unknown",
              severity: "medium",
              message: `The Durable Object binding at ${bindingPath} has a script_name that is empty or not written as a string key of its own entry${homeNote("durable_objects.script_name", ", or that holds a home-directory path")}, so whether it binds a class of this Worker, which must be declared, or another Worker's class is not known.`,
              evidence: [{ type: "config", file: m.config!.file, path: bindingPath }],
              actions: [
                // Seeded by the binding's place: two bindings may share a name, and each needs its own Action.
                makeAction(`${rule.id}:${bindingPath}:script`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "do_script_unresolved",
                  params: { env_index: envIndex, binding_index: rawIndex, config_path: bindingPath },
                  argv: ["check"],
                  doneWhen: `the config writes the Durable Object binding at ${bindingPath} with its own keys only, and script_name, if any, as a non-empty string${homeNote("durable_objects.script_name", " that holds no home-directory path")}`,
                }),
              ],
            }),
          );
          continue;
        }
        // "" is a class_name the config does not state literally: which class the binding names is not known, so it is
        // never compared with exports or migrations (where "" would match another unread name).
        if (b.class_name === "") {
          out.push(
            result(rule, {
              subject: bindingPath,
              freshness: "current",
              provenance: "observed",
              scope,
              status: "unknown",
              severity: "medium",
              message: `The Durable Object binding at ${bindingPath} has a class_name that is not written literally${homeNote("durable_objects.class_name", " or holds a home-directory path")}, so which class it binds, and whether that class is declared, is not known.`,
              evidence: [{ type: "config", file: m.config!.file, path: bindingPath }],
              actions: [
                makeAction(`${rule.id}:${bindingPath}:class`, {
                  kind: "ask_user",
                  actor: "user",
                  template: "do_class_unresolved",
                  params: { env_index: envIndex, binding_index: rawIndex, config_path: bindingPath },
                  argv: ["check"],
                  doneWhen: `the config writes class_name of the Durable Object binding at ${bindingPath} as a non-empty string${homeNote("durable_objects.class_name", " that holds no home-directory path")}`,
                }),
              ],
            }),
          );
          continue;
        }
        const inExports = env.do.exports.some((e) => e.class_name === b.class_name);
        const inMigrations = env.do.migrations.some((mg) => mg.classes.includes(b.class_name));
        const evidence = [{ type: "config" as const, file: m.config!.file, path: "durable_objects.bindings" }];
        const base = { subject, freshness: "current" as const, provenance: "documented" as const, scope };
        if (inMigrations) {
          out.push(
            result(rule, {
              ...base,
              status: "not_applicable",
              severity: "info",
              message: `${b.class_name} is declared only in migrations. This is the legacy way and still works; exports replaces it.`,
              evidence: [...evidence, ...factRefs("SF-do-exports-replaces-migrations", "SF-do-legacy-migrations-still-work")],
              actions: [],
            }),
          );
        } else if (inExports && classes.has(b.class_name)) {
          // A heuristic rule cannot pass, but silence would read as "not checked": say it was checked and found nothing.
          out.push(
            result(rule, {
              ...base,
              status: "not_applicable",
              severity: "info",
              message: `${b.class_name} is declared in exports and exported by the Worker entrypoint; nothing to report.`,
              evidence: [...evidence, ...factRefs("SF-do-exports-replaces-migrations")],
              actions: [],
            }),
          );
        } else {
          // Never state absence from a list that was not read: "*" is a spread, so neither list was read in full.
          const notRead = [unread("exports") ? "exports" : null, unread("migrations") ? "migrations" : null].filter((x) => x !== null);
          let resultSubject = subject;
          let message = `${b.class_name} has no declaration in exports or migrations.`;
          let resultScope = scope;
          let template = "do_class_undeclared";
          // Positions only (decision 16): the binding, class and environment names are config strings.
          const actionParams = { env_index: envIndex, binding_index: rawIndex, config_path: bindingPath };
          let argv = ["check"];
          let doneWhen = `the Durable Object class bound at ${bindingPath} is declared in exports and found in the code, or the binding at ${bindingPath} is confirmed to belong to another Worker`;
          if (inExports) {
            if (mainUnresolved) {
              const homeMain = env.unresolved.some((u) => u.key === "main" && u.reason === HOME_PATH_REASON);
              resultSubject = bindingPath;
              message = homeMain
                ? `The Durable Object binding at ${bindingPath} is declared in exports, but the entrypoint at ${mainPath} points outside the repository, so whether it exports that class is not known.`
                : `The Durable Object binding at ${bindingPath} is declared in exports, but the entrypoint at ${mainPath} could not be read literally, so whether it exports that class is not known.`;
              template = "do_class_export_unconfirmed";
              argv = ["check"];
              doneWhen = homeMain
                ? `main at ${mainPath} in the config points to a file inside the repository and exports the Durable Object class bound at ${bindingPath}`
                : `main at ${mainPath} in the config is written literally and exports the Durable Object class bound at ${bindingPath}`;
            } else if (rawMain === null) {
              message = `${b.class_name} is declared in exports, but the config has no readable entrypoint (main), so whether the Worker exports that class is not known.`;
            } else {
              const opaqueNote = `${entryPath}: ${bindingPath} (opaque export)`;
              const ambiguousNote = `${entryPath}: ${bindingPath} (ambiguous export)`;
              const codeGaps = m.code.scope.not_examined;
              const isOpaqueExport = codeGaps.some((g) => g.item === opaqueNote);
              const isAmbiguousExport = codeGaps.some((g) => g.item === ambiguousNote);
              const hasUnresolvedReexport = (m.code.unresolved_reexports ?? []).some((r) => r.entry === entryPath);
              const isDirectExportNote = (item: string) =>
                /^.+: (?:environments\[\d+\]\.)?durable_objects\.bindings\[\d+\] \((?:opaque|ambiguous) export\)$/.test(item);
              const hasOtherCodeGaps = codeGaps.some((g) => !isDirectExportNote(g.item));
              const nonStaticExportOnly = entryExamined && (isOpaqueExport || isAmbiguousExport) && !hasUnresolvedReexport && !hasOtherCodeGaps;
              if (nonStaticExportOnly || !entryExamined || hasOtherCodeGaps) {
                const relevantGaps = nonStaticExportOnly
                  ? codeGaps.filter((g) => g.item === opaqueNote || g.item === ambiguousNote)
                  : codeGaps;
                const seenGaps = new Set<string>();
                const gaps = [...scope.not_examined, ...relevantGaps].filter((g) => {
                  const k = `${g.item}\0${g.reason}`;
                  if (seenGaps.has(k)) return false;
                  seenGaps.add(k);
                  return true;
                });
                resultScope = {
                  examined: [...scope.examined, `code snapshot ${m.code.id}`],
                  not_examined: gaps,
                };
                resultSubject = bindingPath;
                template = "do_class_export_unconfirmed";
                if (nonStaticExportOnly && isAmbiguousExport) {
                  message = `The Durable Object binding at ${bindingPath} is declared in exports, and the entrypoint at ${mainPath} exports that name ambiguously, so whether it exports a Durable Object class could not be confirmed.`;
                  doneWhen = `the entrypoint at ${mainPath} exports a single unambiguous Durable Object class declaration or explicit re-export for ${bindingPath}, and check confirms it`;
                } else if (nonStaticExportOnly) {
                  message = `The Durable Object binding at ${bindingPath} is declared in exports, but the entrypoint at ${mainPath} exports that name through a dynamic or non-static expression, so whether it exports a Durable Object class could not be confirmed.`;
                  doneWhen = `the entrypoint at ${mainPath} exports the Durable Object class bound at ${bindingPath} as a static class declaration or explicit re-export, and check confirms it`;
                } else {
                  message = entryExamined
                    ? `The Durable Object binding at ${bindingPath} is declared in exports, but parts of the code were not examined, so whether the Worker entrypoint exports that Durable Object class could not be confirmed.`
                    : `The Durable Object binding at ${bindingPath} is declared in exports, but the entrypoint at ${mainPath} was not examined in this code snapshot, so whether it exports that class could not be confirmed.`;
                  argv = ["inspect"];
                  doneWhen = `inspect examines the skipped files or imports and confirms whether the Worker entrypoint at ${mainPath} exports the Durable Object class bound at ${bindingPath}`;
                }
              } else {
                message = `${b.class_name} is declared in exports, but the Worker entrypoint does not export a Durable Object class with that name.`;
              }
            }
          } else if (notRead.length > 0) {
            ({ message, doneWhen } = notReadQuestion(env, b.class_name, bindingPath, notRead, doneWhen));
          }
          out.push(
            result(rule, {
              ...base,
              subject: resultSubject,
              scope: resultScope,
              status: "unknown",
              provenance: "inferred",
              severity: "medium",
              message,
              evidence,
              actions: [
                // Seeded with the binding's position after "#", which no subject spells: two entries of one name, or the
                // top level and an environment called default, keep an Action each.
                makeAction(`${rule.id}#${bindingPath}`, {
                  kind: "ask_user",
                  actor: "user",
                  template,
                  params: actionParams,
                  argv,
                  doneWhen,
                }),
              ],
            }),
          );
        }
      }
    }
    return out;
  },
};

/** Whether the environment's `key` is unread because the top-level one it takes holds a home path (decision 21). */
const homeInherited = (env: EnvConfig, key: string) => env.unresolved.some((u) => u.key === key && u.reason === HOME_PATH_REASON && u.inherited === true);

/** Where the environment's `key` is written: at the top level when it takes the key from there. */
const fieldPath = (env: EnvConfig, envPrefix: string, key: string) => (homeInherited(env, key) ? key : `${envPrefix}${key}`.slice(0, 200));

/** The config path an Action names for the environment's `key`: the top-level key when it takes the key from there. */
const configPathOf = (env: EnvConfig, key: string, configPath: string) => (homeInherited(env, key) ? key : configPath);

/**
 * What is asked of a class not found in the parts of exports and migrations that were read, while `notRead` of them
 * could not be read. A list that holds a home path is literal but not read (decision 21): only one without it can be
 * looked in, so the Action asks for that before the class is looked up.
 */
function notReadQuestion(env: EnvConfig, className: string, bindingPath: string, notRead: string[], doneWhen: string): { message: string; doneWhen: string } {
  const lists = notRead.join(" and ");
  const home = homeUnread(env, notRead);
  const homeText = home ? " or holds a home-directory path" : "";
  return {
    message: `${className} is not declared in the parts of exports and migrations that were read, and ${lists} could not be read literally${homeText}, so whether it is declared there is not known.`,
    // The binding by position, never the class by its name, which is config text (decision 16).
    doneWhen: home ? `the config writes ${lists} literally and each holds no home-directory path, so whether the Durable Object class bound at ${bindingPath} is declared there is known` : doneWhen,
  };
}

/** External environment, binding and class names and real Wrangler config paths for unresolved DO actions (spec §13.2). */
export function doClassUntrusted(model: Model | null, actions: readonly Action[]): Untrusted[] {
  const cfg = model?.config;
  if (!cfg) return [];
  const seen = new Set<string>();
  const out: Untrusted[] = [];
  const push = (source: string, text: string | null | undefined) => {
    if (!text) return;
    const key = `${source}\0${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source, provenance: "observed", text });
  };
  for (const a of actions) {
    const t = a.why.template;
    if (t !== "do_exports_unresolved" && t !== "do_migrations_unresolved" && t !== "do_class_export_unconfirmed" && t !== "do_script_unresolved" && t !== "do_class_unresolved" && t !== "do_class_undeclared") continue;
    const ei = a.why.params.env_index;
    if (typeof ei !== "number") continue;
    const env = cfg.environments[ei];
    if (!env) continue;
    const isTopLevel = ei === 0 && env.name === "default";
    if (t === "do_exports_unresolved" || t === "do_migrations_unresolved") {
      const configPath = typeof a.why.params.config_path === "string" ? a.why.params.config_path : `${isTopLevel ? "" : `environments[${ei}].`}durable_objects`;
      const field = t === "do_exports_unresolved" ? "exports" : "migrations";
      // A key the environment takes from the top level is written there, under its own name.
      if (homeInherited(env, field)) push(`config ${cfg.file}#${configPath}.wrangler_path`, field);
      else if (!isTopLevel) {
        push(`config ${cfg.file}#${configPath}.wrangler_path`, pathKey(["env", env.name, field]));
        push(`config ${cfg.file}#${configPath}.env`, env.name);
      }
      continue;
    }
    const bi = a.why.params.binding_index;
    if (typeof bi !== "number") continue;
    const configPath =
      typeof a.why.params.config_path === "string"
        ? a.why.params.config_path
        : `${isTopLevel ? "" : `environments[${ei}].`}durable_objects.bindings[${bi}]`;
    let doIdx = 0;
    const binding = env.bindings.find((b) => {
      if (b.type !== "durable_object") return false;
      const idx = doIdx++;
      return (b.raw_index ?? idx) === bi;
    });
    const wranglerPath = isTopLevel
      ? `durable_objects.bindings[${bi}]`
      : `${pathKey(["env", env.name, "durable_objects", "bindings"])}[${bi}]`;
    push(`config ${cfg.file}#${configPath}.wrangler_path`, wranglerPath);
    if (!isTopLevel) push(`config ${cfg.file}#${configPath}.env`, env.name);
    if (binding?.type === "durable_object") {
      push(`config ${cfg.file}#${configPath}.binding`, binding.name);
      push(`config ${cfg.file}#${configPath}.class_name`, binding.class_name);
    }
    // Only an unconfirmed export's result shows the entrypoint's unresolved re-exports.
    if (t === "do_class_undeclared") continue;
    const { rawMain } = resolveEnvMain(cfg, env);
    const entryPath = resolveConfigPath(posix.dirname(cfg.file), rawMain);
    if (entryPath !== null) {
      for (const u of codeSnapshotReexportUntrusted(model?.code, entryPath)) {
        push(u.source, u.text);
      }
    }
  }
  return out;
}
