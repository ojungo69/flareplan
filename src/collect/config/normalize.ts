import { posix } from "node:path";
import { digestText, type Digest } from "../../core/canonical.ts";
import { holdsHomePath } from "../../core/paths.ts";
import type { Binding, EnvConfig, InheritanceTable, ProjectConfig } from "../../core/schema/config.ts";
import { parsePathKey, pathKey, type RawConfigRead } from "./read.ts";

type Obj = Record<string, unknown>;
type Unresolved = EnvConfig["unresolved"];
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
/** A config string, key or value, that holds a home path: it is never read (decision 21). */
const home = (v: unknown): v is string => typeof v === "string" && holdsHomePath(v);
/** `v`, or undefined (not stated) when it holds a home path. */
const unhomed = (v: unknown): unknown => (home(v) ? undefined : v);
/** Whether a value holds a home path anywhere: a string, or a key or a string inside it. */
function holdsHomeDeep(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(holdsHomeDeep);
  if (isObj(v)) return Object.entries(v).some(([k, x]) => home(k) || holdsHomeDeep(x));
  return home(v);
}
/** `path` up to the first key that holds a home path, which is not read (decision 21): a path through one stops above it. */
const upToHome = (path: (string | number)[]) => {
  const at = path.findIndex(home);
  return at < 0 ? path : path.slice(0, at);
};
const addUnresolved = (unresolved: Unresolved, key: string, reason: string) => {
  if (!unresolved.some((u) => u.key === key && u.reason === reason)) unresolved.push({ key, reason });
};

// Var values are kept only for names that do not look secret and only when the value is all digits (spec §8.1).
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|AUTH/i;

// Binding kinds without a dedicated Binding variant: only the name, the config key and `remote` are kept, never
// other values (spec §8.1 allow-list). The value is the property that names the binding. A test checks this list
// against the vendored schema so a new binding kind cannot silently turn "declared" into "absent".
const OTHER_BINDING_KEYS: Record<string, "binding" | "name"> = Object.fromEntries([
  ...["ai", "ai_search", "ai_search_namespaces", "agent_memory", "analytics", "analytics_engine_datasets", "artifacts", "assets", "browser", "dispatch_namespaces"].map((k) => [k, "binding"]),
  ...["flagship", "hyperdrive", "images", "k2", "media", "mtls_certificates", "oidc_tokens", "pipelines", "realtimekit", "secrets_store_secrets", "stream"].map((k) => [k, "binding"]),
  ...["unsafe_hello_world", "vectorize", "version_metadata", "vpc_networks", "vpc_services", "worker_loaders", "workflows"].map((k) => [k, "binding"]),
  ...["ratelimits", "send_email"].map((k) => [k, "name"]),
]);
// Kinds whose binding name is optional in Wrangler's schema: an entry without one declares no binding (static
// assets only, for example), so it is not an unreadable entry. A test checks this set against the vendored schema.
export const NAME_OPTIONAL_KEYS: ReadonlySet<string> = new Set(["assets", "images"]);
// Legacy service-worker bindings: a map from binding name to a path or value. Only the names are kept.
const NAME_MAP_KEYS = ["wasm_modules", "text_blobs", "data_blobs"];
/** Every key whose entries declare a binding; exported for the schema coverage test. */
export const BINDING_KEYS: string[] = [
  "kv_namespaces", "d1_databases", "r2_buckets", "queues", "durable_objects", "services", "unsafe", "vars",
  ...Object.keys(OTHER_BINDING_KEYS), ...NAME_MAP_KEYS,
];
/**
 * The keys whose entries may set `remote` in Wrangler's schema and keep it here (a service binding's flag is not kept).
 * A test checks this set against the vendored schema.
 */
export const REMOTE_KEYS: ReadonlySet<string> = new Set([
  ...["kv_namespaces", "d1_databases", "r2_buckets", "agent_memory", "ai", "ai_search", "ai_search_namespaces", "analytics", "analytics_engine_datasets"],
  ...["artifacts", "browser", "dispatch_namespaces", "flagship", "hyperdrive", "images", "k2", "media", "mtls_certificates", "pipelines", "realtimekit"],
  ...["send_email", "stream", "vectorize", "vpc_networks", "vpc_services"],
]);

/** The reason a key cleared by a non-literal part is unresolved; exported so a rule can tell it from the others. */
export const DYNAMIC_REASON = "contains a value that is not a literal (spread, variable, call or template), so none of its keys are trusted";
export const MISSING_BINDING_NAME = "an entry has no literal binding name";
const NOT_OBJECT = "this environment is not an object, so none of its keys are known";

/**
 * The reason a key is unresolved when a string in it, a key or a value, holds a home path, which is never read and so
 * never reaches a snapshot or diagnostic (decision 21 of docs/superpowers/specs/2026-12-11-home-path-decisions.md).
 */
export const HOME_PATH_REASON = "holds a home-directory path, so it is not read";

/**
 * The unresolved key of a config key that holds a home path. It is one FlarePlan does not know (every key it knows is a
 * plain name), so it would be in `unknown_keys`, which may declare a binding; it is not listed there, as it is not read.
 */
export const HOME_UNKNOWN_KEY = "unknown_keys";

/**
 * The keys the reader lists as unresolved because a string there holds a home path: a binding's key when its name holds
 * one, a field (`kv_namespaces.id`) when a read binding's value does, and the keys below. The one other key it may list
 * is a section the inheritance table knows (`observability`), when a part that is not literal sits under a key of it
 * that holds a home path. A test checks this against what the reader does, and config.coverage shows any key not listed
 * here as HOME_UNKNOWN_KEY, so no config text reaches its result.
 */
export const HOME_CHECKED: readonly string[] = [
  "name", "main", "compatibility_date", "tsconfig", "env", HOME_UNKNOWN_KEY, ...BINDING_KEYS,
  "kv_namespaces.id", "d1_databases.database_id", "d1_databases.database_name", "d1_databases.migrations_dir",
  "d1_databases.migrations_pattern", "r2_buckets.bucket_name", "r2_buckets.jurisdiction", "queues.queue",
  "durable_objects.class_name", "durable_objects.script_name", "services.service",
  // Decision 20's fields, kept only when the config writes them (writtenOnly).
  "kv_namespaces.preview_id", "d1_databases.preview_database_id", "r2_buckets.preview_bucket_name",
  "durable_objects.environment", "services.environment", "services.entrypoint",
  "queues.consumers", "secrets", "triggers", "exports", "migrations",
];

/**
 * Whether the environment's D1 migrations may be other than its bindings say: a spread or computed part in
 * d1_databases may set a migrations path. An entry left out because its binding name holds a home path is no binding,
 * so it hides nothing of the others; a migrations path that holds one is "" on its own binding, which hides only that
 * binding's migrations.
 */
export const d1MigrationsHidden = (env: EnvConfig): boolean =>
  env.unresolved.some((u) => (u.key === "d1_databases" && u.reason !== HOME_PATH_REASON) || (u.key === "*" && u.reason === NOT_OBJECT));

/** Whether the environment leaves one of `keys`, or a field of one (`kv_namespaces.id`), unread because a string there holds a home path. */
export const homeUnread = (env: EnvConfig, keys: readonly string[]): boolean =>
  env.unresolved.some((u) => u.reason === HOME_PATH_REASON && keys.some((k) => u.key === k || u.key.startsWith(`${k}.`)));

function varBinding(name: string, value: unknown): Binding {
  const kept = !SECRET_NAME.test(name) && (typeof value === "string" || typeof value === "number") && /^\d+$/.test(String(value));
  const t = typeof value;
  const valueType = Array.isArray(value) ? "array" : t === "string" || t === "number" || t === "boolean" ? t : "object";
  return {
    type: "var",
    name,
    kept_value: kept ? String(value) : null,
    value_type: valueType,
    length: typeof value === "string" ? value.length : JSON.stringify(value ?? null).length,
  };
}

/** Where the bindings of one scope are read into, and what reading them needs. */
interface BindingReader {
  out: Binding[];
  unresolved: Unresolved;
  /** Entries a spread or computed part emptied (see clearContainer), whose keys not written after it are unknown. */
  cleared: WeakSet<Obj>;
  /** The config's directory, which its path fields are resolved against. */
  configDir: string;
}

// Decision 21: an entry whose binding name holds a home path is not read, and its key is unresolved. A field of a read
// entry that holds one is read as `null`, so it takes the value one the config does not state literally gets, and the
// field (`kv_namespaces.id`, `queues.queue`) is unresolved: the binding itself is read, so nothing that reads the key as
// a possibly hidden binding (attest, the D1 migrations) treats it as one.
function homeName(r: BindingReader, key: string, name: unknown): boolean {
  const holds = home(name);
  if (holds) addUnresolved(r.unresolved, key, HOME_PATH_REASON);
  return holds;
}

function unhome(r: BindingReader, key: string, b: Obj, fields: readonly string[]): Obj {
  const found = fields.filter((f) => home(b[f]));
  if (found.length === 0) return b;
  for (const f of found) addUnresolved(r.unresolved, `${key}.${f}`, HOME_PATH_REASON);
  const read: Obj = { ...b };
  for (const f of found) read[f] = null;
  if (r.cleared.has(b)) r.cleared.add(read);
  return read;
}

function each(r: BindingReader, key: string, list: Obj[], nameKey: string, make: (b: Obj, name: string) => Binding, fields: readonly string[] = []): void {
  for (const raw of list) {
    if (homeName(r, key, raw[nameKey])) continue;
    const b = unhome(r, key, raw, fields);
    const name = str(b[nameKey]);
    if (name) r.out.push(make(b, name));
    else if (!(NAME_OPTIONAL_KEYS.has(key) && b[nameKey] === undefined)) r.unresolved.push({ key, reason: MISSING_BINDING_NAME });
  }
}

// A collection in a shape Wrangler does not read (not a list, an entry that is not an object, a table that is not
// one) is unresolved, never "no bindings": what it was meant to declare is not known.
const wrong = (r: BindingReader, key: string) => r.unresolved.push({ key, reason: "is not in a shape Wrangler reads, so what it declares is not known" });

function list(r: BindingReader, key: string, x: unknown): Obj[] {
  if (x !== undefined && !(Array.isArray(x) && x.every(isObj))) wrong(r, key);
  return objs(x);
}

function table(r: BindingReader, key: string, x: unknown): Obj {
  if (x !== undefined && !isObj(x)) wrong(r, key);
  return isObj(x) ? x : {};
}

// An entry whose keys the config may set without writing them as its own: a cleared entry (a spread not written
// after), or one with a `__proto__` key, which a reader that assigns keys (JSON.parse and jsonc-parser's parse do)
// makes the prototype, so the keys inside it read as the entry's own.
const unsure = (r: BindingReader, b: Obj) => r.cleared.has(b) || Object.hasOwn(b, "__proto__");

// Left out, `remote` is false (Wrangler's default). In an unsure entry of a kind that can be remote, it is not known.
function remote(r: BindingReader, b: Obj, key: string): boolean | null {
  if (Object.hasOwn(b, "remote")) return b.remote === true;
  return unsure(r, b) && REMOTE_KEYS.has(key) ? null : false;
}

// An optional ID or script left out is null; "" when the config does not state it literally: a value that is not a
// string, or one an unsure entry may set without writing it.
function optional(r: BindingReader, b: Obj, key: string): string | null {
  if (Object.hasOwn(b, key)) return str(b[key]) ?? "";
  return unsure(r, b) ? "" : null;
}

// Left out, a bucket is in the default jurisdiction; in an unsure entry that is not known.
function jurisdiction(r: BindingReader, b: Obj): string | null {
  if (Object.hasOwn(b, "jurisdiction")) return str(b.jurisdiction);
  return unsure(r, b) ? null : "default";
}

/**
 * A preview resource, an environment or an entrypoint (decision 20), kept only when the config writes it so other
 * configs keep their digests: "" when it is not a string (one that holds a home path is read as null, see unhome) or a
 * `__proto__` key may set it. (A spread leaves its collection unresolved.)
 */
function writtenOnly(b: Obj, key: string): Record<string, string> {
  if (Object.hasOwn(b, key)) return { [key]: str(b[key]) ?? "" };
  return Object.hasOwn(b, "__proto__") ? { [key]: "" } : {};
}

/** A path field as read: "" when it holds a home path, which is not read, so what it names is not known (never a default). */
function readPath(r: BindingReader, key: string, p: string): string {
  if (!holdsHomePath(p, r.configDir)) return p;
  addUnresolved(r.unresolved, key, HOME_PATH_REASON);
  return "";
}

/** A D1 entry's migrations paths. A literal "" stays "": what Wrangler reads then is not known (decision 21). */
function d1Migrations(r: BindingReader, b: Obj): { migrations_dir: string | null; migrations_pattern?: string } {
  const dir = str(b.migrations_dir);
  const pattern = str(b.migrations_pattern);
  const out: { migrations_dir: string | null; migrations_pattern?: string } = { migrations_dir: dir === null ? null : readPath(r, "d1_databases.migrations_dir", dir) };
  if (pattern !== null) out.migrations_pattern = readPath(r, "d1_databases.migrations_pattern", pattern);
  return out;
}

function d1Bindings(r: BindingReader, d1: unknown): void {
  if (d1 !== undefined && !(Array.isArray(d1) && d1.every(isObj))) wrong(r, "d1_databases");
  let d1NormIndex = 0;
  for (const [rawIndex, raw] of (Array.isArray(d1) ? d1 : []).entries()) {
    if (!isObj(raw) || homeName(r, "d1_databases", raw.binding)) continue;
    const b = unhome(r, "d1_databases", raw, ["database_id", "database_name", "preview_database_id"]);
    const name = str(b.binding);
    if (!name) {
      r.unresolved.push({ key: "d1_databases", reason: MISSING_BINDING_NAME });
      continue;
    }
    // "" when a migrations path holds a home path: not read, so this binding's migration files are not known.
    const migrations = d1Migrations(r, b);
    // `wrangler d1` reads keys like migrations_dir through the prototype as well, so such an entry is not read literally.
    if (Object.hasOwn(b, "__proto__")) addUnresolved(r.unresolved, "d1_databases", "an entry has a __proto__ key, which may set any of its keys");
    r.out.push({
      type: "d1",
      name,
      database_id: optional(r, b, "database_id"),
      database_name: str(b.database_name),
      ...writtenOnly(b, "preview_database_id"),
      ...migrations,
      ...(rawIndex !== d1NormIndex ? { raw_index: rawIndex } : {}),
      remote: remote(r, b, "d1_databases"),
    });
    d1NormIndex++;
  }
}

function doBindings(r: BindingReader, durable: Obj): void {
  if (durable.bindings !== undefined && !(Array.isArray(durable.bindings) && durable.bindings.every(isObj))) {
    wrong(r, "durable_objects");
  }
  let doNormIndex = 0;
  for (const [rawIndex, raw] of (Array.isArray(durable.bindings) ? durable.bindings : []).entries()) {
    if (!isObj(raw) || homeName(r, "durable_objects", raw.name)) continue;
    const entry = unhome(r, "durable_objects", raw, ["class_name", "script_name", "environment"]);
    const name = str(entry.name);
    if (!name) {
      r.unresolved.push({ key: "durable_objects", reason: MISSING_BINDING_NAME });
      continue;
    }
    r.out.push({
      type: "durable_object",
      name,
      class_name: str(entry.class_name) ?? "",
      script_name: optional(r, entry, "script_name"),
      ...writtenOnly(entry, "environment"),
      ...(rawIndex !== doNormIndex ? { raw_index: rawIndex } : {}),
    });
    doNormIndex++;
  }
}

/** The binding kinds without a dedicated Binding variant, the legacy name maps and vars. */
function otherBindings(r: BindingReader, v: Obj): void {
  for (const [key, nameKey] of Object.entries(OTHER_BINDING_KEYS)) {
    const raw = v[key];
    if (raw === undefined) continue;
    // A single object (ai, browser, ...) or a list of them.
    each(r, key, isObj(raw) ? [raw] : list(r, key, raw), nameKey, (b, name) => ({ type: "other", name, config_key: key, remote: remote(r, b, key) }));
  }
  each(r, "unsafe", list(r, "unsafe", table(r, "unsafe", v.unsafe).bindings), "name", (b, name) => ({ type: "other", name, config_key: "unsafe", remote: false }));
  for (const key of NAME_MAP_KEYS) {
    for (const name of Object.keys(table(r, key, v[key]))) if (!homeName(r, key, name)) r.out.push({ type: "other", name, config_key: key, remote: false });
  }
  for (const [name, value] of Object.entries(table(r, "vars", v.vars))) if (!homeName(r, "vars", name)) r.out.push(varBinding(name, value));
}

/**
 * `cleared`: entries a spread or computed part emptied (see clearContainer), whose keys not written after it are unknown.
 * `configDir`: the config's directory, which its path fields are resolved against.
 */
function bindingsOf(v: Obj, unresolved: Unresolved, cleared: WeakSet<Obj>, configDir: string): Binding[] {
  const r: BindingReader = { out: [], unresolved, cleared, configDir };
  each(r, "kv_namespaces", list(r, "kv_namespaces", v.kv_namespaces), "binding", (b, name) => ({ type: "kv", name, id: str(b.id), ...writtenOnly(b, "preview_id"), remote: remote(r, b, "kv_namespaces") }), ["id", "preview_id"]);
  d1Bindings(r, v.d1_databases);
  each(r, "r2_buckets", list(r, "r2_buckets", v.r2_buckets), "binding", (b, name) => ({ type: "r2", name, bucket_name: str(b.bucket_name), ...writtenOnly(b, "preview_bucket_name"), jurisdiction: jurisdiction(r, b), remote: remote(r, b, "r2_buckets") }), ["bucket_name", "jurisdiction", "preview_bucket_name"]);
  const queues = table(r, "queues", v.queues);
  // "" (here, for class_name and for a consumer's queue) is a name the config does not state literally: never looked up.
  each(r, "queues", list(r, "queues", queues.producers), "binding", (b, name) => ({ type: "queue_producer", name, queue: str(b.queue) ?? "" }), ["queue"]);
  doBindings(r, table(r, "durable_objects", v.durable_objects));
  each(r, "services", list(r, "services", v.services), "binding", (b, name) => ({ type: "service", name, service: str(b.service) ?? "", ...writtenOnly(b, "environment"), ...writtenOnly(b, "entrypoint") }), ["service", "environment", "entrypoint"]);
  otherBindings(r, v);
  return r.out;
}

function topKeyOfBinding(b: Binding): string {
  switch (b.type) {
    case "kv": return "kv_namespaces";
    case "d1": return "d1_databases";
    case "r2": return "r2_buckets";
    case "queue_producer": return "queues";
    case "durable_object": return "durable_objects";
    case "service": return "services";
    case "var": return "vars";
    case "other": return b.config_key;
  }
}

/** Decision 21: what holds a home path is not read; the key it sits in is unresolved instead. Whether it is read. */
function readable(unresolved: Unresolved, key: string, holds: boolean): boolean {
  if (holds) addUnresolved(unresolved, key, HOME_PATH_REASON);
  return !holds;
}

/** The environment's own main: null, and unresolved, when it is not a non-empty string or holds a home path. */
function mainOf(v: Obj, unresolved: Unresolved, configDir: string): string | null {
  const rawMain = Object.hasOwn(v, "main") ? v.main : undefined;
  const homeMain = typeof rawMain === "string" && holdsHomePath(rawMain, configDir);
  const main = typeof rawMain === "string" && rawMain.trim() !== "" && !homeMain ? rawMain : null;
  if (rawMain !== undefined && main === null && !unresolved.some((u) => u.key === "main")) {
    unresolved.push({
      key: "main",
      reason: homeMain ? HOME_PATH_REASON : "is not a non-empty string, so the entrypoint is not known",
    });
  }
  return main;
}

/** The Worker's name: its own, never one that holds a home path; else <top name>-<env> unless one may be set unseen. */
function workerName(v: Obj, name: string, own: boolean, topName: string | null, open: boolean): string | null {
  if (own) return home(v.name) ? null : str(v.name);
  return topName && !open ? `${topName}-${name}` : null;
}

// A consumer's queue or dead letter queue that holds a home path reads as "" (not stated literally): the consumer is
// read, and so is that it has a dead letter queue, but not which.
function queueConsumersOf(queues: Obj, unresolved: Unresolved): EnvConfig["queue_consumers"] {
  return (Array.isArray(queues.consumers) ? queues.consumers : [])
    .flatMap((entry, rawIndex) => {
      if (!isObj(entry)) return [];
      readable(unresolved, "queues.consumers", home(entry.queue) || home(entry.dead_letter_queue));
      return [{ entry, rawIndex }];
    })
    .map(({ entry: c, rawIndex }, normIndex) => ({
      queue: str(unhomed(c.queue)) ?? "",
      max_retries: Number.isInteger(c.max_retries) ? (c.max_retries as number) : null,
      dead_letter_queue: home(c.dead_letter_queue) ? "" : str(c.dead_letter_queue),
      ...(rawIndex !== normIndex ? { raw_index: rawIndex } : {}),
    }));
}

/**
 * The environment's Durable Object declarations. A class whose name holds a home path is not read; a state or storage,
 * or a migration's tag, that holds one reads as one the config does not state, and the class is still read.
 */
function doOf(v: Obj, unresolved: Unresolved): EnvConfig["do"] {
  const exportsMap = isObj(v.exports) ? v.exports : {};
  return {
    exports: Object.entries(exportsMap)
      .filter(([class_name, e]) => isObj(e) && e.type === "durable-object" && readable(unresolved, "exports", home(class_name)))
      .map(([class_name, e]) => {
        const { state, storage } = e as Obj;
        readable(unresolved, "exports", home(state) || home(storage));
        return { class_name, state: str(unhomed(state)) ?? "unspecified", storage: str(unhomed(storage)) };
      }),
    migrations: objs(v.migrations).map((m) => {
      readable(unresolved, "migrations", home(m.tag));
      const classes = [...strs(m.new_classes), ...strs(m.new_sqlite_classes)].filter((c) => readable(unresolved, "migrations", home(c)));
      return { tag: str(unhomed(m.tag)) ?? "", classes };
    }),
  };
}

/**
 * `open`: the environment's own keys are not all known (a spread, a non-literal value), so its name may be set unseen.
 * `configDir`: the config's directory, which its path fields are resolved against.
 */
function envOf(
  name: string, v: Obj, top: Obj, unresolved: Unresolved, cleared: WeakSet<Obj>, configDir: string,
  open = false, mainInherited = false, inheritedKeys?: ReadonlySet<string>,
): EnvConfig {
  const queues = isObj(v.queues) ? v.queues : {};
  const topName = home(top.name) ? null : str(top.name);
  const own = name === "default" || typeof v.name === "string";
  if (own && home(v.name)) addUnresolved(unresolved, "name", HOME_PATH_REASON);
  const main = mainOf(v, unresolved, configDir);
  const bindings = bindingsOf(v, unresolved, cleared, configDir);
  const inheritedBindingKeys = [...(inheritedKeys ?? [])].filter((k) => bindings.some((b) => topKeyOfBinding(b) === k)).sort();
  return {
    name,
    main,
    ...(mainInherited ? { main_inherited: true } : {}),
    ...(inheritedBindingKeys.length > 0 ? { inherited_binding_keys: inheritedBindingKeys } : {}),
    worker_name: workerName(v, name, own, topName, open),
    // The documented env-worker-name rule is a naming convention, not something the config states.
    worker_name_provenance: own ? "documented" : "inferred",
    account_id_hash: typeof v.account_id === "string" ? digestText(v.account_id) : null,
    bindings,
    queue_consumers: queueConsumersOf(queues, unresolved),
    secrets_required: strs(isObj(v.secrets) ? v.secrets.required : undefined).filter((s) => readable(unresolved, "secrets", home(s))),
    crons: strs(isObj(v.triggers) ? v.triggers.crons : undefined).filter((c) => readable(unresolved, "triggers", home(c))),
    do: doOf(v, unresolved),
    unresolved,
  };
}

function valueAt(root: Obj, path: (string | number)[]): unknown {
  let cur: unknown = root;
  for (const seg of path) cur = isObj(cur) ? (Object.hasOwn(cur, seg) ? cur[seg] : undefined) : Array.isArray(cur) && typeof seg === "number" ? cur[seg] : undefined;
  return cur;
}

/**
 * Clears what a non-literal part leaves unknown, and returns the container's path. Convention for `dynamic` paths
 * (Task 8 pins it): a path that resolves to an object in the literal value is the container holding a spread
 * or computed part (`""` is the root, `kv_namespaces[0]` an entry); its `kept` keys, written after the last such part,
 * stay, since later properties win in JavaScript, and every other key goes. Otherwise the path is a non-literal value
 * and its parent is the container, emptied whole: spec §8.1 makes every key of it unknown.
 */
function clearContainer(root: Obj, path: (string | number)[], kept: string[] | undefined, configDir: string): { container: (string | number)[]; dropped: string[] } {
  const here = valueAt(root, path);
  // A spread array carries discarded literals only for the home-path check. It is still a non-literal value that
  // leaves its parent unread, including a queues object whose producers an attestation might reach.
  const holder = isObj(here);
  const container = holder ? path : path.slice(0, -1);
  const target = holder ? here : valueAt(root, container);
  const keep = new Set(holder ? (kept ?? []) : []);
  const { scope, rel } = scopeOf(container);
  const dropped = homeDropped(target, keep, rel, scope === null, configDir);
  if (Array.isArray(target)) target.length = 0;
  else if (isObj(target)) for (const k of Object.keys(target)) if (!keep.has(k)) delete target[k];
  return { container, dropped };
}

/**
 * What clearing `target`, at `rel` below its scope, but for its `keep` keys, drops that holds a home path, which is then
 * listed though it is gone (decision 21): each key whose value holds one by its name, HOME_UNKNOWN_KEY for a key whose
 * own name does, and "*" when an entry of a list does. Of a scope's `vars`, only the names count (see scopeKeyHolds).
 */
function homeDropped(target: unknown, keep: ReadonlySet<string>, rel: readonly (string | number)[], top: boolean, configDir: string): string[] {
  if (rel[0] === "vars") return varNamesDropped(target, keep, rel);
  if (Array.isArray(target)) return target.some(entryHolds(rel, configDir)) ? ["*"] : [];
  if (!isObj(target)) return [];
  const holds = droppedKeyHolds(rel, top, configDir);
  return Object.keys(target)
    .filter((k) => !keep.has(k) && holds(k, target[k]))
    .map((k) => (home(k) ? HOME_UNKNOWN_KEY : k));
}

/**
 * How a key of a cleared container holds a home path: as a key of a scope, as an environment of `env` (only the top
 * level's `env` maps environments), as a key of a D1 binding, or as written.
 */
function droppedKeyHolds(rel: readonly (string | number)[], top: boolean, configDir: string): (k: string, x: unknown) => boolean {
  if (rel.length === 0) return (k, x) => scopeKeyHolds(k, x, top, configDir);
  if (top && rel.length === 1 && rel[0] === "env") return (name, e) => home(name) || envScopeHolds(e, configDir);
  const paths = rel.length === 2 && rel[0] === "d1_databases" ? D1_PATHS : NO_PATHS;
  return (k, x) => keyHolds(k, x, paths, configDir);
}

// The keys the reader reads as paths, resolved against the config's directory, by their position: a scope's main and
// tsconfig, a D1 binding's migrations paths. Any other string is checked as written.
const SCOPE_PATHS: ReadonlySet<string> = new Set(["main", "tsconfig"]);
const D1_PATHS: ReadonlySet<string> = new Set(["migrations_dir", "migrations_pattern"]);
const NO_PATHS: ReadonlySet<string> = new Set();

/** Whether key `k` holds a home path, where `paths` are the keys the reader reads as paths at its position. */
function keyHolds(k: string, x: unknown, paths: ReadonlySet<string>, configDir: string): boolean {
  if (home(k)) return true;
  return paths.has(k) && typeof x === "string" ? holdsHomePath(x, configDir) : holdsHomeDeep(x);
}

/** Whether an entry of `d1_databases` holds a home path, with its migrations paths read as paths. */
const d1EntryHolds = (configDir: string) => (entry: unknown): boolean =>
  isObj(entry) ? Object.entries(entry).some(([k, x]) => keyHolds(k, x, D1_PATHS, configDir)) : holdsHomeDeep(entry);

/** How an entry of a cleared list holds a home path: a D1 binding as above, any other as written. */
const entryHolds = (rel: readonly (string | number)[], configDir: string) =>
  rel.length === 1 && rel[0] === "d1_databases" ? d1EntryHolds(configDir) : holdsHomeDeep;

/**
 * Whether a key of a scope (the top level or an environment) holds a home path in what the reader reads. Of the scope's
 * `vars`, only the names: a var's value is kept as its type and length only, so a home path in it is read (decision 21).
 * The rule goes by position: a key named `vars` anywhere else, or an environment named `vars`, is read as any other;
 * so is a key named `env` inside an environment (`top` is false there): only the top level's `env` maps environments.
 * Its main and tsconfig, and its D1 bindings' migrations paths, are checked as the reader reads them (SCOPE_PATHS).
 */
function scopeKeyHolds(k: string, x: unknown, top: boolean, configDir: string): boolean {
  if (home(k)) return true;
  if (k === "vars") return isObj(x) && Object.keys(x).some(home);
  if (top && k === "env") return isObj(x) ? Object.entries(x).some(([name, e]) => home(name) || envScopeHolds(e, configDir)) : holdsHomeDeep(x);
  if (k === "d1_databases" && Array.isArray(x)) return x.some(d1EntryHolds(configDir));
  return keyHolds(k, x, SCOPE_PATHS, configDir);
}

/** Whether an environment's own keys hold a home path in what the reader reads. */
const envScopeHolds = (scope: unknown, configDir: string) =>
  isObj(scope) ? Object.entries(scope).some(([k, x]) => scopeKeyHolds(k, x, false, configDir)) : holdsHomeDeep(scope);

/** Of a cleared `vars`, only a var's name counts, and inside a var's value nothing does (decision 21). */
function varNamesDropped(target: unknown, keep: ReadonlySet<string>, rel: readonly (string | number)[]): string[] {
  if (rel.length > 1 || !isObj(target)) return [];
  return Object.keys(target).some((k) => !keep.has(k) && home(k)) ? ["*"] : [];
}

/** Whether the first key of `path` that holds a home path sits inside a var's value, which is read (decision 21). */
function homeInVarValue(path: (string | number)[]): boolean {
  const { rel } = scopeOf(path);
  return rel[0] === "vars" && typeof rel[1] === "string" && rel.findIndex(home) > 1;
}

/**
 * The keys of its scope a clear leaves unread for a home path, by the names `homeKey` gives: the key it clears, when the
 * part sits under a key that holds one (the container drops a computed value's own key, so the path shows it) or the
 * clear drops a literal one; or each key the clear drops by its own name, when the scope itself was cleared.
 */
function homeLostKeys(
  path: (string | number)[], rel: readonly (string | number)[], dropped: readonly string[], lostKey: string, homeKey: (key: string) => string,
): string[] {
  // A producer list's entries are listed under `queues`, as one whose binding name holds a home path is; a literal key
  // that only spells queues.producers is not that list.
  const producers = rel[0] === "queues" && rel[1] === "producers";
  const cleared = homeKey(producers ? "queues" : lostKey);
  const out: string[] = [];
  if (upToHome(path).length < path.length && !homeInVarValue(path)) out.push(cleared);
  if (rel.length === 0) out.push(...dropped.map(homeKey));
  else if (dropped.length > 0) out.push(cleared);
  return out;
}

/**
 * A dynamic part's path as output shows it: cut at a key that holds a home path, which is never shown (decision 21).
 * A cut path is never a scope's own path (`env.prod`), which would read as a part over the whole scope (identity.ts):
 * the part is then the scope's HOME_UNKNOWN_KEY, as its unresolved lists it.
 */
function shownDynamicPath(written: string): string {
  const path = parsePathKey(written);
  const shown = upToHome(path);
  if (shown.length === path.length) return written;
  const scopeOwn = shown.length === 0 || (shown.length === 2 && shown[0] === "env");
  return pathKey(scopeOwn ? [...shown, HOME_UNKNOWN_KEY] : shown);
}

export interface EnvTsconfig {
  env: string;
  path: string | null;
  unresolved: boolean;
}

/** Keys a part that is not literal leaves unread, per scope (null = the top level, else an environment's name). */
interface Lost {
  /** Keys cleared by a non-literal part; "*" means any key. */
  lost: Map<string | null, Set<string>>;
  /**
   * Keys a non-literal part leaves unread under a key that holds a home path, or with one in what it clears: they are
   * unresolved for the home path too, so the Actions ask for a value without one and config.coverage reports them.
   */
  homeLost: Map<string | null, Set<string>>;
  /** Entries a spread or computed part emptied. */
  cleared: WeakSet<Obj>;
}

/** The scope a container path sits in, an environment or the top level, and the path below it. */
function scopeOf(parent: (string | number)[]): { scope: string | null; rel: (string | number)[] } {
  const inEnv = parent[0] === "env" && typeof parent[1] === "string";
  return inEnv ? { scope: parent[1] as string, rel: parent.slice(2) } : { scope: null, rel: parent };
}

/** The key of its scope a non-literal part clears, from the path below the scope: "*" for the scope itself. */
function lostKeyOf(rel: (string | number)[], kept: string[] | undefined): string {
  if (typeof rel[0] !== "string") return "*";
  if (rel[0] !== "queues") return rel[0];
  if (rel[1] === "producers") return "queues.producers";
  if (rel[1] === "consumers" || kept?.includes("producers")) return "queues.consumers";
  return "queues";
}

/** Whether `path` sits under an environment whose name holds a home path: that environment is not read. */
const underHomeEnv = (path: (string | number)[]) => path[0] === "env" && typeof path[1] === "string" && home(path[1]);

/** A var's length describes its entire value. Preserve its literal siblings and omit a partially read value. */
function dropPartialVar(root: Obj, path: (string | number)[]): void {
  const { scope, rel } = scopeOf(path);
  if (rel[0] !== "vars" || typeof rel[1] !== "string") return;
  const vars = scope === null ? root.vars : valueAt(root, ["env", scope, "vars"]);
  if (isObj(vars)) delete vars[rel[1]];
}

/** Clears what each non-literal part leaves unknown in `root`, and lists the keys it leaves unread. */
function clearDynamic(root: Obj, dynamic: RawConfigRead["dynamic"], known: (key: string) => boolean, configDir: string): Lost {
  const out: Lost = { lost: new Map(), homeLost: new Map(), cleared: new WeakSet() };
  const add = (map: Map<string | null, Set<string>>, scope: string | null, key: string) => map.set(scope, (map.get(scope) ?? new Set()).add(key));
  // A key FlarePlan lists, or a section it knows, keeps its name (one that declares no binding hides none); any other
  // is one FlarePlan does not know.
  const homeKey = (key: string) => (HOME_CHECKED.includes(key) || known(key) ? key : HOME_UNKNOWN_KEY);
  for (const d of dynamic) {
    const path = parsePathKey(d.path);
    // The environment is not read (the top level lists `env` for the home path), and none of its siblings is lost to it.
    if (underHomeEnv(path)) {
      add(out.homeLost, null, "env");
      continue;
    }
    const { container, dropped } = clearContainer(root, path, d.kept, configDir);
    const held = valueAt(root, container);
    if (isObj(held)) out.cleared.add(held);
    const parent = upToHome(container);
    const { scope, rel } = scopeOf(parent);
    // A spread or computed part inside a key that holds a home path: that key is not read (its scope lists
    // HOME_UNKNOWN_KEY), and no other key of the scope is lost to it.
    if (parent.length < container.length && rel.length === 0) {
      add(out.homeLost, scope, HOME_UNKNOWN_KEY);
      continue;
    }
    const lostKey = lostKeyOf(rel, d.kept);
    add(out.lost, scope, lostKey);
    for (const k of homeLostKeys(path, rel, dropped, lostKey, homeKey)) add(out.homeLost, scope, k);
  }
  // All diagnostics must see their original containers before any whole var is removed.
  for (const part of dynamic) dropPartialVar(root, parsePathKey(part.path));
  return out;
}

/** Whether `env`, or one of its environments, is not an object and holds a home path: it is not read, nor kept. */
const envShapeHolds = (env: unknown) => (isObj(env) ? Object.values(env).some((e) => !isObj(e) && holdsHomeDeep(e)) : holdsHomeDeep(env));

/** The top level, with what is unread there: a non-literal part, a home path, an `env` that is not read. */
function topEnvOf(root: Obj, dyn: Lost, envsUnread: boolean, configDir: string): EnvConfig {
  const top = envOf("default", root, root, [], dyn.cleared, configDir);
  for (const k of dyn.lost.get(null) ?? []) top.unresolved.push({ key: k, reason: DYNAMIC_REASON });
  if (dyn.lost.get(null)?.has("*") && !Object.hasOwn(root, "d1_databases")) addUnresolved(top.unresolved, "d1_databases", DYNAMIC_REASON);
  for (const k of dyn.homeLost.get(null) ?? []) addUnresolved(top.unresolved, k, HOME_PATH_REASON);
  if (root.env !== undefined && !isObj(root.env)) top.unresolved.push({ key: "env", reason: "env is not an object, so its environments are not known" });
  // A spread over the whole top level may set `env` too: unless one is written after it, the environments are not known.
  if (root.env === undefined && dyn.lost.get(null)?.has("*")) addUnresolved(top.unresolved, "env", DYNAMIC_REASON);
  // An environment whose name holds a home path is not read: its key, `env`, is unresolved as a computed one is. So is
  // an `env`, or an environment, that is not an object and holds one (a string, a list): the caller decides that
  // before the clear, which may empty what it holds.
  if (envsUnread) addUnresolved(top.unresolved, "env", HOME_PATH_REASON);
  if (Object.keys(root).some(home)) addUnresolved(top.unresolved, HOME_UNKNOWN_KEY, HOME_PATH_REASON);
  if (home(root.compatibility_date)) addUnresolved(top.unresolved, "compatibility_date", HOME_PATH_REASON);
  return top;
}

/** A tsconfig path that holds a home path is not read: the environment's tsconfig is unresolved. */
function tsPath(env: Obj, unresolved: Unresolved, configDir: string): string | null {
  const p = typeof env.tsconfig === "string" && env.tsconfig.trim() !== "" ? env.tsconfig : null;
  if (p === null || !holdsHomePath(p, configDir)) return p;
  addUnresolved(unresolved, "tsconfig", HOME_PATH_REASON);
  return null;
}

/** The top level's tsconfig, as an environment that takes it reads it. */
interface TopTsconfig {
  has: boolean;
  path: string | null;
  unresolved: boolean;
  /** How an environment takes it (the inheritance table's status for tsconfig). */
  inheritance: string;
}

function topTsOf(root: Obj, unresolved: Unresolved, lostTop: ReadonlySet<string>, configDir: string, inheritance: string): TopTsconfig {
  const has = Object.hasOwn(root, "tsconfig");
  const path = has ? tsPath(root, unresolved, configDir) : null;
  // Not known: one that is written but not read, or none written where a part that is not literal may set one.
  const unknown = has ? path === null : lostTop.has("*") || lostTop.has("tsconfig");
  return { has, path, unresolved: unknown, inheritance };
}

/** What reading a named environment needs from the whole config. */
interface EnvContext {
  root: Obj;
  dyn: Lost;
  lostTop: ReadonlySet<string>;
  topTs: TopTsconfig;
  known: (key: string) => boolean;
  status: (key: string) => string;
  configDir: string;
}

/** A named environment's tsconfig: its own, or the top level's as the inheritance table says. */
function envTsconfig(name: string, own: Obj, unresolved: Unresolved, blocked: boolean, ctx: EnvContext): EnvTsconfig {
  if (Object.hasOwn(own, "tsconfig")) {
    const path = tsPath(own, unresolved, ctx.configDir);
    return { env: name, path, unresolved: path === null };
  }
  if (blocked) return { env: name, path: null, unresolved: true };
  const top = ctx.topTs;
  if (top.inheritance === "inherited" || top.inheritance === "top_level_only") {
    // A top-level tsconfig that holds a home path is not read, in each environment that takes it either.
    if (top.has) tsPath(ctx.root, unresolved, ctx.configDir);
    return { env: name, path: top.path, unresolved: top.unresolved };
  }
  if (top.inheritance === "not_inherited") return { env: name, path: null, unresolved: false };
  return { env: name, path: null, unresolved: top.has || top.unresolved };
}

// `name` is never copied: an environment without its own name deploys as <top name>-<env> (env-worker-name).
const NOT_COPIED: ReadonlySet<string> = new Set(["env", "$schema", "*", "name"]);
const topKeyOf = (key: string) => (key === "queues.producers" || key === "queues.consumers" ? "queues" : key);

/**
 * Top-level-only keys apply to the Worker as a whole and so to every environment (env-top-level-only); an inherited key
 * is the environment's for certain only when nothing unseen there may override it.
 */
const takesFromTop = (status: string, open: boolean, blocked: boolean) => status === "top_level_only" || (status === "inherited" && !open && !blocked);

/** The entry an environment lists for a top-level key it may take but does not know it does. */
function inheritanceEntry(key: string, status: string, unseen: boolean, known: boolean): Unresolved[number] | null {
  if (unseen && (status === "inherited" || status === "unknown")) return { key, reason: DYNAMIC_REASON };
  if (status !== "unknown") return null;
  return { key, reason: known ? "inheritance of this key is unknown" : "key is not in the inheritance table" };
}

/** What a named environment takes from the top level, and what it may take but is not known to. */
function copyFromTop(name: string, own: Obj, open: boolean, unresolved: Unresolved, ctx: EnvContext) {
  const effective: Obj = { ...own };
  const inheritedKeys = new Set<string>();
  // Every key copied from the top level, binding or not: a home path in one is written there, not here.
  const copied = new Set<string>();
  const envLost = ctx.dyn.lost.get(name);
  for (const key of new Set([...Object.keys(ctx.root), ...ctx.lostTop])) {
    const topKey = topKeyOf(key);
    if (NOT_COPIED.has(topKey) || home(topKey) || Object.hasOwn(own, topKey)) continue;
    const s = ctx.status(topKey);
    const blocked = (envLost?.has(key) || envLost?.has(topKey)) ?? false;
    if (takesFromTop(s, open, blocked) && Object.hasOwn(ctx.root, key)) {
      effective[key] = ctx.root[key];
      copied.add(key);
      if (BINDING_KEYS.includes(topKey)) inheritedKeys.add(topKey);
    }
    const entry = inheritanceEntry(key, s, ctx.lostTop.has(key) || blocked, ctx.known(topKey));
    if (entry) unresolved.push(entry);
  }
  return { effective, copied, inheritedKeys };
}

/**
 * Whether a named environment builds its Worker name from the top level's (<top name>-<env>): it has no name of its
 * own, written as a string (as envOf reads one) or set by a part that is not literal.
 */
const namesFromTop = (own: Obj, open: boolean, envLost: ReadonlySet<string>) => !open && typeof own.name !== "string" && !envLost.has("name");

/** Whether a named environment takes its main from the top level, or may take one a non-literal part sets there. */
function inheritsMain(own: Obj, effective: Obj, open: boolean, envLost: ReadonlySet<string>, lostTop: ReadonlySet<string>): boolean {
  if (Object.hasOwn(own, "main")) return false;
  return Object.hasOwn(effective, "main") || ((lostTop.has("main") || lostTop.has("*")) && !open && !envLost.has("main"));
}

/** A home path in a key the environment copied from the top level is written there (config.coverage asks for it there). */
function markInherited(env: EnvConfig, copied: ReadonlySet<string>): void {
  for (const u of env.unresolved) if (u.reason === HOME_PATH_REASON && copied.has(u.key.split(".")[0]!)) u.inherited = true;
}

/**
 * A named environment gets the top level's inherited keys only, as the table says; a key whose inheritance is unknown
 * is listed in its `unresolved`, never guessed.
 */
function namedEnvOf(name: string, raw: unknown, ctx: EnvContext): { env: EnvConfig; ts: EnvTsconfig } {
  const own: Obj = isObj(raw) ? raw : {};
  const unresolved: Unresolved = [];
  if (!isObj(raw)) unresolved.push({ key: "*", reason: NOT_OBJECT });
  if (Object.keys(own).some(home)) addUnresolved(unresolved, HOME_UNKNOWN_KEY, HOME_PATH_REASON);
  const envLost = ctx.dyn.lost.get(name) ?? new Set<string>();
  // An environment whose own keys are not all known (a spread over it) may override what it would inherit.
  const open = !isObj(raw) || envLost.has("*");
  const ts = envTsconfig(name, own, unresolved, open || envLost.has("tsconfig"), ctx);
  const { effective, copied, inheritedKeys } = copyFromTop(name, own, open, unresolved, ctx);
  if (ctx.lostTop.has("*")) unresolved.push({ key: "*", reason: DYNAMIC_REASON });
  for (const k of envLost) unresolved.push({ key: k, reason: DYNAMIC_REASON });
  if (envLost.has("*") && !Object.hasOwn(own, "d1_databases")) addUnresolved(unresolved, "d1_databases", DYNAMIC_REASON);
  for (const k of ctx.dyn.homeLost.get(name) ?? []) addUnresolved(unresolved, k, HOME_PATH_REASON);
  if (home(effective.compatibility_date)) addUnresolved(unresolved, "compatibility_date", HOME_PATH_REASON);
  const topNameHome = home(ctx.root.name) || (ctx.dyn.homeLost.get(null)?.has("name") ?? false);
  if (namesFromTop(own, open, envLost) && topNameHome) unresolved.push({ key: "name", reason: HOME_PATH_REASON, inherited: true });
  const mainInherited = inheritsMain(own, effective, open, envLost, ctx.lostTop);
  // An environment whose own keys are not all known may set its own name: none is guessed for it.
  const env = envOf(name, effective, ctx.root, unresolved, ctx.dyn.cleared, ctx.configDir, open, mainInherited, inheritedKeys);
  markInherited(env, copied);
  return { env, ts };
}

/**
 * Turns a raw config read into a ProjectConfig. Named environments get the top level's inherited keys only, as the
 * table says; a key whose inheritance is unknown is listed in that environment's `unresolved`, never guessed.
 * shortcut: a cloudflare.config.ts is read only for literal Wrangler-shaped keys. The cf shape (`worker: { … }` with
 * `bindings.kv(…)` calls) is not mapped: its keys land in unknown_keys and dynamic, so no binding is read from it.
 * Map it once dogfooding (Tasks 17 and 19) confirms the cf config contract.
 */
export function normalizeConfig(
  read: RawConfigRead,
  file: string,
  format: ProjectConfig["format"],
  table: InheritanceTable,
  fileDigest: Digest,
  meta?: { tsconfigs?: EnvTsconfig[] },
): ProjectConfig {
  // Work on a copy: dynamic parts are cleared below and the caller's read must stay intact.
  const root: Obj = isObj(read.value) ? (structuredClone(read.value) as Obj) : {};
  const configDir = posix.dirname(file);
  // Own keys only: a config key named `constructor` must not find Object.prototype's.
  const known = (key: string) => Object.hasOwn(table.keys, key);
  const status = (key: string) => (known(key) ? table.keys[key]!.status : "unknown");
  // Before the clear, which may empty an environment that is no object and holds a home path.
  const envShapeHome = envShapeHolds(root.env);
  const dyn = clearDynamic(root, read.dynamic, known, configDir);
  // An environment whose name holds a home path is not read.
  const envs = Object.entries(isObj(root.env) ? root.env : {});
  const envsRead = envs.filter(([name]) => !home(name));
  const topEnv = topEnvOf(root, dyn, envsRead.length < envs.length || envShapeHome, configDir);
  const lostTop = dyn.lost.get(null) ?? new Set<string>();
  const topTs = topTsOf(root, topEnv.unresolved, lostTop, configDir, status("tsconfig"));
  const ctx: EnvContext = { root, dyn, lostTop, topTs, known, status, configDir };
  const named = envsRead.map(([name, raw]) => namedEnvOf(name, raw, ctx));
  if (meta) meta.tsconfigs = [{ env: "default", path: topTs.path, unresolved: topTs.unresolved }, ...named.map((n) => n.ts)];

  // A key that holds a home path is not listed: its environment lists HOME_UNKNOWN_KEY instead (above).
  const keyLines = (obj: Obj, prefix: (string | number)[]) =>
    Object.keys(obj)
      .filter((k) => !known(k) && !home(k))
      .map((k) => ({ path: [...prefix, k].join("."), line: read.lineOf([...prefix, k]) }));
  return {
    format,
    file,
    file_digest: fileDigest,
    main: topEnv.main ?? null,
    compatibility_date: home(root.compatibility_date) ? null : str(root.compatibility_date),
    environments: [topEnv, ...named.map((n) => n.env)],
    unknown_keys: [...keyLines(root, []), ...envsRead.flatMap(([n, e]) => (isObj(e) ? keyLines(e, ["env", n]) : []))],
    dynamic: read.dynamic.map((d) => ({ path: shownDynamicPath(d.path), line: d.line })),
    candidates: [file],
  };
}
