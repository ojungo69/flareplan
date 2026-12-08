import { posix } from "node:path";
import { makeAction } from "../core/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configScope, factRefs } from "./heuristic-support.ts";
import { result, type Rule } from "./types.ts";

export const doClassDeclaration: Rule = {
  id: "do.class-declaration",
  version: 10,
  kind: "heuristic",
  maturity: "draft",
  products: ["durable-objects"],
  sources: ["SF-do-exports-migrations-exclusive", "SF-do-exports-replaces-migrations", "SF-do-legacy-migrations-still-work"],
  limitations: [
    "Draft: a fail here does not count toward --strict.",
    "Bindings with a script_name point at another Worker's class and are not checked.",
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
    for (const env of m.config?.environments ?? []) {
      const prefix = env.name === "default" ? "" : `env.${env.name}.`;
      const unread = (key: string) => env.unresolved.some((u) => u.key === "*" || u.key === key);
      const mainUnresolved = unread("main");
      const rawMain = mainUnresolved ? null : env.main !== undefined ? env.main : m.config!.main;
      const entryPath = rawMain !== null ? posix.normalize(posix.join(configDir, rawMain)) : null;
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
        const subject = `${env.name}.durable_objects`;
        out.push(result(rule, {
          subject,
          freshness: "current",
          provenance: "inferred",
          scope,
          status: "unknown",
          severity: "medium",
          message: "This environment declares Durable Object migrations, and exports could not be read literally, so whether it uses both declaration forms is not known.",
          evidence: [
            { type: "config", file: m.config!.file, path: `${prefix}migrations`.slice(0, 200) },
            { type: "config", file: m.config!.file, path: `${prefix}exports`.slice(0, 200) },
          ],
          actions: [
            makeAction(`${rule.id}:${subject}`, {
              kind: "ask_user",
              actor: "user",
              template: "do_exports_unresolved",
              params: { env: env.name },
              argv: ["check"],
              doneWhen: "exports in the config is written literally, so exports and migrations can be compared",
            }),
          ],
        }));
        continue;
      }
      if (env.do.exports.length > 0 && unread("migrations")) {
        // migrations behind a spread or a non-literal part may also declare Durable Objects, which is exclusive with exports.
        const subject = `${env.name}.durable_objects`;
        out.push(result(rule, {
          subject,
          freshness: "current",
          provenance: "inferred",
          scope,
          status: "unknown",
          severity: "medium",
          message: "This environment declares Durable Object exports, and migrations could not be read literally, so whether it uses both declaration forms is not known.",
          evidence: [
            { type: "config", file: m.config!.file, path: `${prefix}exports`.slice(0, 200) },
            { type: "config", file: m.config!.file, path: `${prefix}migrations`.slice(0, 200) },
          ],
          actions: [
            makeAction(`${rule.id}:${subject}`, {
              kind: "ask_user",
              actor: "user",
              template: "do_migrations_unresolved",
              params: { env: env.name },
              argv: ["check"],
              doneWhen: "migrations in the config is written literally, so exports and migrations can be compared",
            }),
          ],
        }));
        continue;
      }
      for (const b of env.bindings) {
        if (b.type !== "durable_object" || b.script_name !== null) continue;
        const subject = `${env.name}.${b.name}`;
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
          let message = `${b.class_name} has no declaration in exports or migrations.`;
          let resultScope = scope;
          let template = "do_class_undeclared";
          let argv = ["check"];
          let doneWhen = `${b.class_name} is declared in exports and found in the code, or the binding is confirmed to belong to another Worker`;
          if (inExports) {
            if (mainUnresolved) {
              message = `${b.class_name} is declared in exports, but this environment's entrypoint (main) could not be read literally, so whether it exports that class is not known.`;
              template = "do_class_export_unconfirmed";
              argv = ["check"];
              doneWhen = `main in the config is written literally for ${env.name} and exports ${b.class_name}`;
            } else if (rawMain === null) {
              message = `${b.class_name} is declared in exports, but the config has no readable entrypoint (main), so whether the Worker exports that class is not known.`;
            } else if (!entryExamined || m.code.scope.not_examined.length > 0) {
              const seenGaps = new Set<string>();
              const gaps = [...scope.not_examined, ...m.code.scope.not_examined].filter((g) => {
                const k = `${g.item}\0${g.reason}`;
                if (seenGaps.has(k)) return false;
                seenGaps.add(k);
                return true;
              });
              resultScope = {
                examined: [...scope.examined, `code snapshot ${m.code.id}`],
                not_examined: gaps,
              };
              message = entryExamined
                ? `${b.class_name} is declared in exports, but parts of the code were not examined, so whether the Worker entrypoint exports that Durable Object class could not be confirmed.`
                : `${b.class_name} is declared in exports, but the environment's entrypoint was not examined in this code snapshot, so whether it exports that class could not be confirmed.`;
              template = "do_class_export_unconfirmed";
              argv = ["inspect"];
              doneWhen = `inspect examines the skipped files or imports and confirms whether the Worker entrypoint exports ${b.class_name}`;
            } else {
              message = `${b.class_name} is declared in exports, but the Worker entrypoint does not export a Durable Object class with that name.`;
            }
          } else if (notRead.length > 0) {
            message = `${b.class_name} is not declared in the parts of exports and migrations that were read, and ${notRead.join(" and ")} could not be read literally, so whether it is declared there is not known.`;
          }
          out.push(
            result(rule, {
              ...base,
              scope: resultScope,
              status: "unknown",
              provenance: "inferred",
              severity: "medium",
              message,
              evidence,
              actions: [
                makeAction(`${rule.id}:${subject}`, {
                  kind: "ask_user",
                  actor: "user",
                  template,
                  params: { binding: b.name, env: env.name },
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
