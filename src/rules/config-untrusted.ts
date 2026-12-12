import { posix } from "node:path";
import { codeSnapshotUntrusted, migrationsDirOf, scannedMigrationsDir, shownScopeItem } from "../collect/code/snapshot.ts";
import { shownText } from "../core/output.ts";
import { containsHomePath, showsHomePath } from "../core/paths.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CodeSnapshot } from "../core/schema/code.ts";
import type { ProjectConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configMainUntrusted } from "./binding-declared-vs-used.ts";
import { doClassUntrusted } from "./do-class-declaration.ts";
import { envResourceMapping, resourceMappingSubjects } from "./env-resource-mapping.ts";
import { scanGapUntrusted, staleDepsUntrusted } from "./heuristic-support.ts";
import { configQueueUntrusted } from "./queues-consumer-dlq.ts";
import { cut, SUBJECT_MAX } from "./types.ts";

// Fields that hold no config text: FlarePlan's enums, digests and reasons, repository paths, and the Wrangler keys
// FlarePlan files a binding or an inherited key under.
const OWN_FIELDS = new Set(["format", "file", "file_digest", "candidates", "account_id_hash", "worker_name_provenance", "type", "value_type", "config_key", "inherited_binding_keys", "reason"]);
// Values the reader writes itself: the defaults it fills in, and "*" for a whole environment it could not read.
const OWN_VALUES: Record<string, string> = { jurisdiction: "default", state: "unspecified", key: "*" };
// Path fields: the reader reads one that spells a home path only on its way into the repository
// (./Users/<name>/../../migrations), but output never shows it as written (decision 21). A migrations_dir is listed as
// the directory the scan resolves it to, from the repository's root, the form a result's scope shows (inspect lists
// the form it shows itself); any other such path is not listed.
const PATH_FIELDS = new Set(["main", "migrations_dir", "migrations_pattern"]);
const listedPath = (file: string, key: string, raw: string): string | null => {
  const dir = posix.dirname(file);
  if (!showsHomePath(raw, dir)) return raw;
  const resolved = key === "migrations_dir" ? migrationsDirOf(dir, raw) : null;
  return resolved === null || showsHomePath(resolved, ".") ? null : resolved;
};

/** Appends each entry whose text `out` does not list yet, in order: the first entry of a text wins. */
export function pushUnlisted(out: Untrusted[], entries: readonly Untrusted[]): Untrusted[] {
  // Compare what the reader sees. Preserve the original for the final account-aware redaction.
  const key = (u: Untrusted) => shownText(u.text);
  const listed = new Set(out.map(key));
  for (const u of entries) {
    const text = key(u);
    if (listed.has(text)) continue;
    listed.add(text);
    out.push(u);
  }
  return out;
}

/**
 * Every config string under `value`, each with its position in the config inspect shows (`<config file>#<path>`). The
 * reader does not read a name or a value that holds a home path (decision 21 of
 * docs/superpowers/specs/2026-12-11-home-path-decisions.md), and a path field that spells one is listed as listedPath
 * says. The source and the text are whole: buildEnvelope cleans each before it cuts it (to 200 and 300 characters), so
 * a long run it redacts or strips cannot push the rest out of the entry, nor leave part of a redacted run in it.
 */
function strings(file: string, value: unknown, path: string, skip: ReadonlySet<string> = new Set()): Untrusted[] {
  if (typeof value === "string") {
    return value === "" ? [] : [{ source: `${file}#${path}`, provenance: "observed", text: value }];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => strings(file, v, `${path}[${i}]`, skip));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) =>
    OWN_FIELDS.has(k) || skip.has(k) || OWN_VALUES[k] === v ? [] : strings(file, PATH_FIELDS.has(k) && typeof v === "string" ? listedPath(file, k, v) : v, path === "" ? k : `${path}.${k}`, skip),
  );
}

/** An environment's name, unless it is FlarePlan's own "default" for the top level. */
const envName = (config: ProjectConfig, ei: number): Untrusted[] =>
  ei === 0 || config.environments[ei] === undefined ? [] : strings(config.file, config.environments[ei].name, `environments[${ei}].name`);

// Of a binding a result is about, all but two strings: a D1 migrations_pattern, which no rule's result shows (inspect
// and the code snapshot show it, never one that spells a home path: decision 21); and a var's kept value, which no
// result shows and which is digits only.
const NOT_SHOWN = new Set(["migrations_pattern", "kept_value"]);
const bindingStrings = (config: ProjectConfig, ei: number, bi: number): Untrusted[] =>
  strings(config.file, config.environments[ei]?.bindings[bi], `environments[${ei}].bindings[${bi}]`, NOT_SHOWN);

/** The binding name a code fact uses: code, not config, but the same name a subject shows. */
function codeBinding(code: CodeSnapshot, fi: number): Untrusted[] {
  const fact = code.facts[fi];
  if (fact?.kind !== "env.use" || fact.binding === "") return [];
  return [{ source: `code snapshot ${code.id}#facts[${fi}].binding`.slice(0, 200), provenance: "observed", text: fact.binding }];
}

/**
 * What to list for a scope item that shows a missing migrations directory, as the scan resolves a D1 binding's
 * migrations_dir: the item as the scope shows it, and the config strings of each binding that names the directory and
 * whose migrations the scan reads there (scannedMigrationsDir). Kept apart from the subjects' table: a result's subject
 * or a stored trigger that spells a directory is not one (review C6).
 */
export function configScopeUntrusted(config: ProjectConfig, items: readonly string[]): Untrusted[] {
  if (!items.length) return [];
  const wanted = new Set(items);
  const out: Untrusted[] = [];
  const configDir = posix.dirname(config.file);
  for (const [ei, e] of config.environments.entries()) {
    for (const [bi, b] of e.bindings.entries()) {
      const dir = b.type === "d1" && b.migrations_dir !== null ? scannedMigrationsDir(configDir, e, b) : null;
      if (dir === null) continue;
      const item = shownScopeItem(dir);
      if (!wanted.has(item)) continue;
      const shown: Untrusted = { source: `${config.file}#environments[${ei}].bindings[${bi}].migrations_dir`, provenance: "observed", text: item };
      out.push(shown, ...bindingStrings(config, ei, bi));
    }
  }
  return out;
}

/**
 * Every string the config reader keeps, for inspect, which shows the whole config. The path fields `main`,
 * `migrations_dir` and `migrations_pattern` are left to inspect, which shows them its own way; FlarePlan's "default"
 * for the top level is not config text.
 */
export function configStringsUntrusted(config: ProjectConfig): Untrusted[] {
  const skip = new Set(["main", "migrations_dir", "migrations_pattern"]);
  return [
    ...strings(config.file, config, "", new Set([...skip, "environments"])),
    ...config.environments.flatMap((e, ei) => [...envName(config, ei), ...strings(config.file, { ...e, name: null }, `environments[${ei}]`, skip)]),
  ];
}

/**
 * Looks up a subject (or scope item) a rule builds from the config, for the config strings it shows: those it was built
 * from, and the other strings of the binding it is about, which the result's message or evidence may show. undefined
 * when the config builds no such subject.
 */
function subjectLookup(model: Model, config: ProjectConfig, resourceMapping: boolean): (shown: string) => Untrusted[] | undefined {
  const parts = new Map<string, Untrusted[]>();
  // A long subject reaches a result cut to 300 characters by result(), or sliced to 300 before it. A scope item is shown
  // as the code snapshot writes it, an invisible character escaped (load.ts slices it to 300 first).
  const forms = (subject: string) => new Set([subject, cut(subject, SUBJECT_MAX), subject.slice(0, SUBJECT_MAX), shownScopeItem(subject.slice(0, SUBJECT_MAX))]);
  const put = (subject: string, us: readonly Untrusted[]) => {
    for (const k of forms(subject)) {
      const list = parts.get(k);
      if (list) list.push(...us);
      else parts.set(k, [...us]);
    }
  };
  for (const [ei, e] of config.environments.entries()) {
    const env = envName(config, ei);
    const at = (rest: string, us: readonly Untrusted[] = []) => put(`${e.name}.${rest}`, [...env, ...us]);
    for (const rest of new Set(["account", "durable_objects", "queue-consumer (queue)", ...e.unresolved.map((u) => u.key)])) at(rest);
    const worker = strings(config.file, e.worker_name, `environments[${ei}].worker_name`);
    at("worker", worker);
    at("worker (name inferred)", worker);
    for (const [bi, b] of e.bindings.entries()) {
      const name = b.name ?? `${b.type}#${bi}`;
      const own = bindingStrings(config, ei, bi);
      at(name, own);
      at(`${name} (${b.type})`, own);
    }
    for (const [ci, c] of e.queue_consumers.entries()) at(`queue-consumer:${c.queue}`, strings(config.file, c, `environments[${ei}].queue_consumers[${ci}]`));
    // The code snapshot's scope names what the reader could not resolve as load.ts writes it: <file>#env.<name>.<key>.
    const scopePrefix = ei === 0 ? "" : containsHomePath(e.name) ? `environments[${ei}].` : `env.${e.name}.`;
    for (const [j, u] of e.unresolved.entries()) {
      const key = strings(config.file, u, `environments[${ei}].unresolved[${j}]`);
      put(u.key, key);
      put(`${u.key}: ${u.reason}`, key);
      put(`${config.file}#${scopePrefix}${u.key}`, [...env, ...key]);
    }
  }
  // Its subjects pair resources across environments: built only when a result of env.resource-mapping is shown.
  for (const g of resourceMapping ? resourceMappingSubjects(config, model.settings) : []) {
    put(
      g.subject,
      g.bindings.flatMap(({ env, binding }) => {
        const ei = config.environments.indexOf(env);
        return [...envName(config, ei), ...bindingStrings(config, ei, env.bindings.indexOf(binding))];
      }),
    );
  }
  for (const [i, d] of config.dynamic.entries()) {
    const path = strings(config.file, d.path, `dynamic[${i}].path`);
    put(d.path, path);
    put(`${config.file}#${d.path}`, path);
  }
  for (const [i, k] of config.unknown_keys.entries()) put(`${config.file}#${k.path}`, strings(config.file, k.path, `unknown_keys[${i}].path`));
  // A binding the code reads gives the subject <environment>.<binding> in every environment. Each shown subject is looked
  // up here, so no table of every environment and binding is built: only an environment prefix that a shown subject of
  // 300 characters starts with gets one, of its bindings' 300-character forms, built once.
  const used = new Map<string, Untrusted[]>();
  model.code.facts.forEach((f, fi) => {
    if (f.kind === "env.use" && !used.has(f.binding)) used.set(f.binding, codeBinding(model.code, fi));
  });
  const cutForms = new Map<string, Map<string, string[]>>();
  const cutTo = (prefix: string, shown: string): string[] => {
    let byForm = cutForms.get(prefix);
    if (byForm === undefined) {
      byForm = new Map();
      for (const u of used.keys()) {
        for (const form of forms(`${prefix}${u}`)) {
          if (form.length !== SUBJECT_MAX) continue;
          const names = byForm.get(form);
          if (names) names.push(u);
          else byForm.set(form, [u]);
        }
      }
      cutForms.set(prefix, byForm);
    }
    return byForm.get(shown) ?? [];
  };
  const fromCode = (shown: string): Untrusted[] | undefined => {
    let found: Untrusted[] | undefined;
    for (const [ei, e] of config.environments.entries()) {
      const prefix = `${e.name}.`;
      if (!shown.startsWith(prefix.slice(0, 299))) continue;
      // The binding the subject names whole, and, when it has 300 characters, each binding whose subject is cut to it.
      const rest = shown.slice(prefix.length);
      const names = new Set(shown.startsWith(prefix) && used.has(rest) ? [rest] : []);
      if (shown.length === SUBJECT_MAX) for (const u of cutTo(prefix, shown)) names.add(u);
      if (names.size > 0) (found ??= []).push(...envName(config, ei), ...[...names].flatMap((u) => used.get(u)!));
    }
    return found;
  };
  // Every result shows the code snapshot's scope items: each string is looked up once.
  const looked = new Map<string, Untrusted[] | undefined>();
  return (shown) => {
    if (!looked.has(shown)) {
      const known = parts.get(shown);
      const code = fromCode(shown);
      looked.set(shown, known === undefined && code === undefined ? undefined : [...(known ?? []), ...(code ?? [])]);
    }
    return looked.get(shown);
  };
}

/**
 * The config strings of the subjects (and scope items) a command shows, each with the rule whose result it comes from,
 * compared as raw strings with the subjects the rules build from the config. For a subject the config builds no subject
 * like, `unbuilt` gives what to list instead: changes lists the subject its impact stored (issue #14).
 */
export function configSubjectsUntrusted<T extends { rule: string; subject: string }>(
  model: Model | null,
  shown: readonly T[],
  unbuilt: (s: T) => readonly Untrusted[] = () => [],
): Untrusted[] {
  const config = model?.config;
  const lookup = model && config && shown.length > 0 ? subjectLookup(model, config, shown.some((s) => s.rule === envResourceMapping.id)) : null;
  return pushUnlisted([], shown.flatMap((s) => lookup?.(s.subject) ?? unbuilt(s)));
}

/**
 * The untrusted[] of a command that shows check results and their Actions (decision 16 of
 * docs/superpowers/specs/2026-12-10-dogfood-decisions.md): every config string they show, built from structure, never
 * found by searching the output. An Action names config entries only by position (env_index, env_binding_index,
 * fact_index and the positions the rules' own helpers read); this lists the names they point at. `results` are the
 * results the command shows.
 */
export function configUntrusted(model: Model | null, results: readonly CheckResult[], actions: readonly Action[]): Untrusted[] {
  // Each text once, at its first place, the helpers' own entries too.
  const out = pushUnlisted([], [
    ...configQueueUntrusted(model, actions),
    ...configMainUntrusted(model, actions),
    ...doClassUntrusted(model, actions),
    ...scanGapUntrusted(model, actions),
    ...staleDepsUntrusted(model, actions),
    ...codeSnapshotUntrusted(model?.code),
  ]);
  const config = model?.config;
  if (!model || !config) return out;
  const snapshot = `code snapshot ${model.code.id}`;
  const scanItems = results.filter(r => r.scope.examined.includes(snapshot)).flatMap(r => r.scope.not_examined.map(n => n.item));
  return pushUnlisted(out, [
    ...configSubjectsUntrusted(model, results.flatMap((r) => [r.subject, ...r.scope.not_examined.map((n) => n.item)].map((subject) => ({ rule: r.rule, subject })))),
    ...configScopeUntrusted(config, scanItems),
    ...actions.flatMap((a) => {
      const { env_index: ei, env_binding_index: bi, fact_index: fi } = a.why.params;
      return [
        ...(typeof ei === "number" ? envName(config, ei) : []),
        ...(typeof ei === "number" && typeof bi === "number" ? bindingStrings(config, ei, bi) : []),
        ...(typeof fi === "number" ? codeBinding(model.code, fi) : []),
      ];
    }),
  ]);
}
