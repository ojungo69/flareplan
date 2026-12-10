import { digestText, type Digest } from "../../core/canonical.ts";
import { containsHomePath } from "../../core/paths.ts";
import type { Binding, EnvConfig, InheritanceTable, ProjectConfig } from "../../core/schema/config.ts";
import { parsePathKey, type RawConfigRead } from "./read.ts";

type Obj = Record<string, unknown>;
type Unresolved = EnvConfig["unresolved"];
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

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

/** The reason a config path pointing into a home directory is omitted from snapshots and diagnostics. */
export const HOME_PATH_REASON = "points to a home-directory path outside the repository, so the raw path is omitted";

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

/** `cleared`: entries a spread or computed part emptied (see clearContainer), whose keys not written after it are unknown. */
function bindingsOf(v: Obj, unresolved: Unresolved, cleared: WeakSet<Obj>): Binding[] {
  const out: Binding[] = [];
  const pushUnresolved = (key: string, reason: string) => {
    if (!unresolved.some((u) => u.key === key && u.reason === reason)) unresolved.push({ key, reason });
  };
  const each = (key: string, list: Obj[], nameKey: string, make: (b: Obj, name: string) => Binding) => {
    for (const b of list) {
      const name = str(b[nameKey]);
      if (name) out.push(make(b, name));
      else if (!(NAME_OPTIONAL_KEYS.has(key) && b[nameKey] === undefined)) unresolved.push({ key, reason: "an entry has no literal binding name" });
    }
  };
  // A collection in a shape Wrangler does not read (not a list, an entry that is not an object, a table that is not
  // one) is unresolved, never "no bindings": what it was meant to declare is not known.
  const wrong = (key: string) => unresolved.push({ key, reason: "is not in a shape Wrangler reads, so what it declares is not known" });
  const list = (key: string, x: unknown): Obj[] => {
    if (x !== undefined && !(Array.isArray(x) && x.every(isObj))) wrong(key);
    return objs(x);
  };
  const table = (key: string, x: unknown): Obj => {
    if (x !== undefined && !isObj(x)) wrong(key);
    return isObj(x) ? x : {};
  };
  // An entry whose keys the config may set without writing them as its own: a cleared entry (a spread not written
  // after), or one with a `__proto__` key, which a reader that assigns keys (JSON.parse and jsonc-parser's parse do)
  // makes the prototype, so the keys inside it read as the entry's own.
  const unsure = (b: Obj) => cleared.has(b) || Object.hasOwn(b, "__proto__");
  // Left out, `remote` is false (Wrangler's default). In an unsure entry of a kind that can be remote, it is not known.
  const remote = (b: Obj, key: string) => (Object.hasOwn(b, "remote") ? b.remote === true : unsure(b) && REMOTE_KEYS.has(key) ? null : false);
  // An optional ID or script left out is null; "" when the config does not state it literally: a value that is not a
  // string, or one an unsure entry may set without writing it.
  const optional = (b: Obj, key: string) => {
    if (Object.hasOwn(b, key)) return str(b[key]) ?? "";
    return unsure(b) ? "" : null;
  };
  each("kv_namespaces", list("kv_namespaces", v.kv_namespaces), "binding", (b, name) => ({ type: "kv", name, id: str(b.id), remote: remote(b, "kv_namespaces") }));
  const d1 = v.d1_databases;
  if (d1 !== undefined && !(Array.isArray(d1) && d1.every(isObj))) wrong("d1_databases");
  let d1NormIndex = 0;
  for (const [rawIndex, b] of (Array.isArray(d1) ? d1 : []).entries()) {
    if (!isObj(b)) continue;
    const name = str(b.binding);
    if (!name) {
      unresolved.push({ key: "d1_databases", reason: "an entry has no literal binding name" });
      continue;
    }
    const rawDir = str(b.migrations_dir);
    const homeDir = rawDir !== null && containsHomePath(rawDir);
    const rawPattern = typeof b.migrations_pattern === "string" ? b.migrations_pattern : null;
    const homePattern = rawPattern !== null && containsHomePath(rawPattern);
    if (homeDir || homePattern) pushUnresolved("d1_databases", HOME_PATH_REASON);
    // `wrangler d1` reads keys like migrations_dir through the prototype as well, so such an entry is not read literally.
    if (Object.hasOwn(b, "__proto__")) pushUnresolved("d1_databases", "an entry has a __proto__ key, which may set any of its keys");
    out.push({
      type: "d1",
      name,
      database_id: optional(b, "database_id"),
      database_name: str(b.database_name),
      migrations_dir: homeDir ? null : rawDir,
      ...(rawPattern !== null && !homePattern ? { migrations_pattern: rawPattern } : {}),
      ...(rawIndex !== d1NormIndex ? { raw_index: rawIndex } : {}),
      remote: remote(b, "d1_databases"),
    });
    d1NormIndex++;
  }
  // Left out, a bucket is in the default jurisdiction; in an unsure entry that is not known.
  const jurisdiction = (b: Obj) => {
    if (Object.hasOwn(b, "jurisdiction")) return str(b.jurisdiction);
    return unsure(b) ? null : "default";
  };
  each("r2_buckets", list("r2_buckets", v.r2_buckets), "binding", (b, name) => ({ type: "r2", name, bucket_name: str(b.bucket_name), jurisdiction: jurisdiction(b), remote: remote(b, "r2_buckets") }));
  const queues = table("queues", v.queues);
  // "" (here, for class_name and for a consumer's queue) is a name the config does not state literally: never looked up.
  each("queues", list("queues", queues.producers), "binding", (b, name) => ({ type: "queue_producer", name, queue: str(b.queue) ?? "" }));
  const durable = table("durable_objects", v.durable_objects);
  if (durable.bindings !== undefined && !(Array.isArray(durable.bindings) && durable.bindings.every(isObj))) {
    wrong("durable_objects");
  }
  let doNormIndex = 0;
  for (const [rawIndex, entry] of (Array.isArray(durable.bindings) ? durable.bindings : []).entries()) {
    if (!isObj(entry)) continue;
    const name = str(entry.name);
    if (!name) {
      unresolved.push({ key: "durable_objects", reason: "an entry has no literal binding name" });
      continue;
    }
    out.push({
      type: "durable_object",
      name,
      class_name: str(entry.class_name) ?? "",
      script_name: optional(entry, "script_name"),
      ...(rawIndex !== doNormIndex ? { raw_index: rawIndex } : {}),
    });
    doNormIndex++;
  }
  each("services", list("services", v.services), "binding", (b, name) => ({ type: "service", name, service: str(b.service) ?? "" }));
  for (const [key, nameKey] of Object.entries(OTHER_BINDING_KEYS)) {
    const raw = v[key];
    if (raw === undefined) continue;
    // A single object (ai, browser, ...) or a list of them.
    each(key, isObj(raw) ? [raw] : list(key, raw), nameKey, (b, name) => ({ type: "other", name, config_key: key, remote: remote(b, key) }));
  }
  each("unsafe", list("unsafe", table("unsafe", v.unsafe).bindings), "name", (b, name) => ({ type: "other", name, config_key: "unsafe", remote: false }));
  for (const key of NAME_MAP_KEYS) for (const name of Object.keys(table(key, v[key]))) out.push({ type: "other", name, config_key: key, remote: false });
  for (const [name, value] of Object.entries(table("vars", v.vars))) out.push(varBinding(name, value));
  return out;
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

/** `open`: the environment's own keys are not all known (a spread, a non-literal value), so its name may be set unseen. */
function envOf(
  name: string, v: Obj, top: Obj, unresolved: Unresolved, cleared: WeakSet<Obj>,
  open = false, mainInherited = false, inheritedKeys?: ReadonlySet<string>,
): EnvConfig {
  const queues = isObj(v.queues) ? v.queues : {};
  const exportsMap = isObj(v.exports) ? v.exports : {};
  const topName = str(top.name);
  const own = name === "default" || typeof v.name === "string";
  const rawMain = Object.hasOwn(v, "main") ? v.main : undefined;
  const homeMain = typeof rawMain === "string" && containsHomePath(rawMain);
  const main = typeof rawMain === "string" && rawMain.trim() !== "" && !homeMain ? rawMain : null;
  if (rawMain !== undefined && main === null && !unresolved.some((u) => u.key === "main")) {
    unresolved.push({
      key: "main",
      reason: homeMain ? HOME_PATH_REASON : "is not a non-empty string, so the entrypoint is not known",
    });
  }
  const bindings = bindingsOf(v, unresolved, cleared);
  const inheritedBindingKeys = [...(inheritedKeys ?? [])].filter((k) => bindings.some((b) => topKeyOfBinding(b) === k)).sort();
  return {
    name,
    main,
    ...(mainInherited ? { main_inherited: true } : {}),
    ...(inheritedBindingKeys.length > 0 ? { inherited_binding_keys: inheritedBindingKeys } : {}),
    worker_name: own ? str(v.name) : topName && !open ? `${topName}-${name}` : null,
    // The documented env-worker-name rule is a naming convention, not something the config states.
    worker_name_provenance: own ? "documented" : "inferred",
    account_id_hash: typeof v.account_id === "string" ? digestText(v.account_id) : null,
    bindings,
    queue_consumers: (Array.isArray(queues.consumers)
      ? queues.consumers.flatMap((entry, rawIndex) => (isObj(entry) ? [{ entry, rawIndex }] : []))
      : []
    ).map(({ entry: c, rawIndex }, normIndex) => ({
      queue: str(c.queue) ?? "",
      max_retries: Number.isInteger(c.max_retries) ? (c.max_retries as number) : null,
      dead_letter_queue: str(c.dead_letter_queue),
      ...(rawIndex !== normIndex ? { raw_index: rawIndex } : {}),
    })),
    secrets_required: strs(isObj(v.secrets) ? v.secrets.required : undefined),
    crons: strs(isObj(v.triggers) ? v.triggers.crons : undefined),
    do: {
      exports: Object.entries(exportsMap)
        .filter(([, e]) => isObj(e) && e.type === "durable-object")
        .map(([class_name, e]) => ({ class_name, state: str((e as Obj).state) ?? "unspecified", storage: str((e as Obj).storage) })),
      migrations: objs(v.migrations).map((m) => ({ tag: str(m.tag) ?? "", classes: [...strs(m.new_classes), ...strs(m.new_sqlite_classes)] })),
    },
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
 * (Task 8 pins it): a path that resolves to an object or array in the literal value is the container holding a spread
 * or computed part (`""` is the root, `kv_namespaces[0]` an entry); its `kept` keys, written after the last such part,
 * stay, since later properties win in JavaScript, and every other key goes. Otherwise the path is a non-literal value
 * and its parent is the container, emptied whole: spec §8.1 makes every key of it unknown.
 */
function clearContainer(root: Obj, path: (string | number)[], kept: string[] | undefined): (string | number)[] {
  const here = valueAt(root, path);
  const holder = isObj(here) || Array.isArray(here);
  const container = holder ? path : path.slice(0, -1);
  const target = holder ? here : valueAt(root, container);
  const keep = new Set(holder ? (kept ?? []) : []);
  if (Array.isArray(target)) target.length = 0;
  else if (isObj(target)) for (const k of Object.keys(target)) if (!keep.has(k)) delete target[k];
  return container;
}

export interface EnvTsconfig {
  env: string;
  path: string | null;
  unresolved: boolean;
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
  // Own keys only: a config key named `constructor` must not find Object.prototype's.
  const known = (key: string) => Object.hasOwn(table.keys, key);
  const status = (key: string) => (known(key) ? table.keys[key]!.status : "unknown");

  // Keys cleared by a non-literal part, per scope (null = top level, string = environment name); "*" means any key.
  const lost = new Map<string | null, Set<string>>();
  const lose = (scope: string | null, key: string) => lost.set(scope, (lost.get(scope) ?? new Set()).add(key));
  const cleared = new WeakSet<Obj>();
  for (const d of read.dynamic) {
    const parent = clearContainer(root, parsePathKey(d.path), d.kept);
    const held = valueAt(root, parent);
    if (isObj(held)) cleared.add(held);
    const inEnv = parent[0] === "env" && typeof parent[1] === "string";
    const rel = inEnv ? parent.slice(2) : parent;
    const scope = inEnv ? (parent[1] as string) : null;
    const lostKey =
      typeof rel[0] !== "string"
        ? "*"
        : rel[0] === "queues"
          ? rel[1] === "producers"
            ? "queues.producers"
            : rel[1] === "consumers"
              ? "queues.consumers"
              : d.kept?.includes("producers")
                ? "queues.consumers"
                : "queues"
          : rel[0];
    lose(scope, lostKey);
  }

  const envsRaw = isObj(root.env) ? root.env : {};
  const topEnv = envOf("default", root, root, [], cleared);
  const lostTop = lost.get(null) ?? new Set<string>();
  for (const k of lostTop) topEnv.unresolved.push({ key: k, reason: DYNAMIC_REASON });
  if (root.env !== undefined && !isObj(root.env)) topEnv.unresolved.push({ key: "env", reason: "env is not an object, so its environments are not known" });

  const hasTopTs = Object.hasOwn(root, "tsconfig");
  const topTsPath = hasTopTs && typeof root.tsconfig === "string" && root.tsconfig.trim() !== "" ? root.tsconfig : null;
  const topTsInvalid = hasTopTs && topTsPath === null;
  const topTsUnresolved = topTsInvalid || (!hasTopTs && (lostTop.has("*") || lostTop.has("tsconfig")));
  const topTs: EnvTsconfig = { env: "default", path: topTsPath, unresolved: topTsUnresolved };
  const tsInheritance = status("tsconfig");
  const namedTs: EnvTsconfig[] = [];

  const named = Object.entries(envsRaw).map(([name, raw]) => {
    const own: Obj = isObj(raw) ? raw : {};
    const unresolved: Unresolved = [];
    if (!isObj(raw)) unresolved.push({ key: "*", reason: "this environment is not an object, so none of its keys are known" });
    const effective: Obj = { ...own };
    const inheritedKeys = new Set<string>();
    // An environment whose own keys are not all known (a spread over it) may override what it would inherit.
    const open = !isObj(raw) || (lost.get(name)?.has("*") ?? false);
    const envLost = lost.get(name) ?? new Set<string>();
    const hasOwnTs = Object.hasOwn(own, "tsconfig");
    const ownTsPath = hasOwnTs && typeof own.tsconfig === "string" && own.tsconfig.trim() !== "" ? own.tsconfig : null;
    const ownTsInvalid = hasOwnTs && ownTsPath === null;
    const envTsBlocked = open || envLost.has("tsconfig");
    if (hasOwnTs) namedTs.push({ env: name, path: ownTsPath, unresolved: ownTsInvalid });
    else if (envTsBlocked) namedTs.push({ env: name, path: null, unresolved: true });
    else if (tsInheritance === "inherited" || tsInheritance === "top_level_only") {
      namedTs.push({ env: name, path: topTsPath, unresolved: topTsUnresolved });
    } else if (tsInheritance === "not_inherited") {
      namedTs.push({ env: name, path: null, unresolved: false });
    } else {
      namedTs.push({ env: name, path: null, unresolved: hasTopTs || topTsUnresolved });
    }
    for (const key of new Set([...Object.keys(root), ...lostTop])) {
      const topKey = key === "queues.producers" || key === "queues.consumers" ? "queues" : key;
      // `name` is never copied: an environment without its own name deploys as <top name>-<env> (env-worker-name).
      if (topKey === "env" || topKey === "$schema" || topKey === "*" || topKey === "name" || Object.hasOwn(own, topKey)) continue;
      const s = status(topKey);
      // Top-level-only keys apply to the Worker as a whole and so to every environment (env-top-level-only); an
      // inherited key is the environment's for certain only when nothing unseen there may override it.
      const blocked = (lost.get(name)?.has(key) || lost.get(name)?.has(topKey)) ?? false;
      if ((s === "top_level_only" || (s === "inherited" && !open && !blocked)) && Object.hasOwn(root, key)) {
        effective[key] = root[key];
        if (BINDING_KEYS.includes(topKey)) inheritedKeys.add(topKey);
      }
      if ((lostTop.has(key) || blocked) && (s === "inherited" || s === "unknown")) unresolved.push({ key, reason: DYNAMIC_REASON });
      else if (s === "unknown") unresolved.push({ key, reason: known(topKey) ? "inheritance of this key is unknown" : "key is not in the inheritance table" });
    }
    if (lostTop.has("*")) unresolved.push({ key: "*", reason: DYNAMIC_REASON });
    for (const k of lost.get(name) ?? []) unresolved.push({ key: k, reason: DYNAMIC_REASON });
    const mainInherited =
      !Object.hasOwn(own, "main") &&
      (Object.hasOwn(effective, "main") || ((lostTop.has("main") || lostTop.has("*")) && !open && !envLost.has("main")));
    // An environment whose own keys are not all known may set its own name: none is guessed for it.
    return envOf(name, effective, root, unresolved, cleared, open, mainInherited, inheritedKeys);
  });
  if (meta) meta.tsconfigs = [topTs, ...namedTs];

  const keyLines = (obj: Obj, prefix: (string | number)[]) =>
    Object.keys(obj)
      .filter((k) => !known(k))
      .map((k) => ({ path: [...prefix, k].join("."), line: read.lineOf([...prefix, k]) }));
  return {
    format,
    file,
    file_digest: fileDigest,
    main: topEnv.main ?? null,
    compatibility_date: str(root.compatibility_date),
    environments: [topEnv, ...named],
    unknown_keys: [...keyLines(root, []), ...Object.entries(envsRaw).flatMap(([n, e]) => (isObj(e) ? keyLines(e, ["env", n]) : []))],
    dynamic: read.dynamic.map((d) => ({ path: d.path, line: d.line })),
    candidates: [file],
  };
}
