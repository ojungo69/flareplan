import { digestText, type Digest } from "../../core/canonical.ts";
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
// other values (spec §8.1 allow-list).
const OTHER_BINDING_KEYS = [
  "ai", "ai_search", "ai_search_namespaces", "agent_memory", "analytics", "analytics_engine_datasets", "artifacts", "browser", "dispatch_namespaces",
  "flagship", "hyperdrive", "images", "media", "mtls_certificates", "pipelines", "ratelimits", "realtimekit", "secrets_store_secrets", "send_email",
  "stream", "unsafe_hello_world", "vectorize", "version_metadata", "vpc_networks", "vpc_services", "worker_loaders", "workflows",
];

const DYNAMIC_REASON = "contains a value that is not a literal (spread, variable, call or template), so none of its keys are trusted";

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

function bindingsOf(v: Obj, unresolved: Unresolved): Binding[] {
  const out: Binding[] = [];
  const each = (key: string, list: Obj[], nameKey: string, make: (b: Obj, name: string) => Binding) => {
    for (const b of list) {
      const name = str(b[nameKey]);
      if (name) out.push(make(b, name));
      else unresolved.push({ key, reason: "an entry has no literal binding name" });
    }
  };
  const remote = (b: Obj) => b.remote === true;
  each("kv_namespaces", objs(v.kv_namespaces), "binding", (b, name) => ({ type: "kv", name, id: str(b.id), remote: remote(b) }));
  each("d1_databases", objs(v.d1_databases), "binding", (b, name) => ({
    type: "d1",
    name,
    database_id: str(b.database_id),
    database_name: str(b.database_name),
    migrations_dir: str(b.migrations_dir),
    remote: remote(b),
  }));
  each("r2_buckets", objs(v.r2_buckets), "binding", (b, name) => ({ type: "r2", name, bucket_name: str(b.bucket_name), remote: remote(b) }));
  const queues = isObj(v.queues) ? v.queues : {};
  each("queues", objs(queues.producers), "binding", (b, name) => ({ type: "queue_producer", name, queue: str(b.queue) ?? "" }));
  const durable = isObj(v.durable_objects) ? v.durable_objects : {};
  each("durable_objects", objs(durable.bindings), "name", (b, name) => ({
    type: "durable_object",
    name,
    class_name: str(b.class_name) ?? "",
    script_name: str(b.script_name),
  }));
  each("services", objs(v.services), "binding", (b, name) => ({ type: "service", name, service: str(b.service) ?? "" }));
  for (const key of OTHER_BINDING_KEYS) {
    const raw = v[key];
    if (raw === undefined) continue;
    // A single object (ai, browser, ...) or a list of them.
    each(key, isObj(raw) ? [raw] : objs(raw), "binding", (b, name) => ({ type: "other", name, config_key: key, remote: remote(b) }));
  }
  for (const [name, value] of Object.entries(isObj(v.vars) ? v.vars : {})) out.push(varBinding(name, value));
  return out;
}

function envOf(name: string, v: Obj, top: Obj, unresolved: Unresolved): EnvConfig {
  const queues = isObj(v.queues) ? v.queues : {};
  const exportsMap = isObj(v.exports) ? v.exports : {};
  const topName = str(top.name);
  const own = name === "default" || typeof v.name === "string";
  return {
    name,
    worker_name: own ? str(v.name) : topName ? `${topName}-${name}` : null,
    // The documented env-worker-name rule is a naming convention, not something the config states.
    worker_name_provenance: own ? "documented" : "inferred",
    account_id_hash: typeof v.account_id === "string" ? digestText(v.account_id) : null,
    bindings: bindingsOf(v, unresolved),
    queue_consumers: objs(queues.consumers).map((c) => ({
      queue: str(c.queue) ?? "",
      max_retries: Number.isInteger(c.max_retries) ? (c.max_retries as number) : null,
      dead_letter_queue: str(c.dead_letter_queue),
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

/** Walks `path` in `root` and empties the object found there: all of its keys are unknown once one value is not a literal. */
function emptyObjectAt(root: Obj, path: (string | number)[]): void {
  let cur: unknown = root;
  for (const seg of path) cur = isObj(cur) ? cur[seg] : Array.isArray(cur) && typeof seg === "number" ? cur[seg] : undefined;
  if (isObj(cur)) for (const k of Object.keys(cur)) delete cur[k];
}

/**
 * Turns a raw config read into a ProjectConfig. Named environments get the top level's inherited keys only, as the
 * table says; a key whose inheritance is unknown is listed in that environment's `unresolved`, never guessed.
 */
export function normalizeConfig(read: RawConfigRead, file: string, format: ProjectConfig["format"], table: InheritanceTable, fileDigest: Digest): ProjectConfig {
  // Work on a copy: dynamic parts are cleared below and the caller's read must stay intact.
  const root: Obj = isObj(read.value) ? (structuredClone(read.value) as Obj) : {};
  const status = (key: string) => table.keys[key]?.status ?? "unknown";

  // Keys cleared by a non-literal part, per scope (null = top level, string = environment name).
  const lost = new Map<string | null, Set<string>>();
  const lose = (scope: string | null, key: string) => lost.set(scope, (lost.get(scope) ?? new Set()).add(key));
  for (const d of read.dynamic) {
    const parent = parsePathKey(d.path).slice(0, -1);
    const inEnv = parent[0] === "env" && typeof parent[1] === "string";
    const rel = inEnv ? parent.slice(2) : parent;
    const scope = inEnv ? (parent[1] as string) : null;
    emptyObjectAt(root, parent);
    lose(scope, typeof rel[0] === "string" ? rel[0] : "*");
  }

  const envsRaw = isObj(root.env) ? root.env : {};
  const topEnv = envOf("default", root, root, []);
  for (const k of lost.get(null) ?? []) topEnv.unresolved.push({ key: k, reason: DYNAMIC_REASON });

  const named = Object.entries(envsRaw).map(([name, raw]) => {
    const own: Obj = isObj(raw) ? raw : {};
    const unresolved: Unresolved = [];
    const effective: Obj = { ...own };
    const lostTop = lost.get(null) ?? new Set<string>();
    for (const key of new Set([...Object.keys(root), ...lostTop])) {
      // `name` is never copied: an environment without its own name deploys as <top name>-<env> (env-worker-name).
      if (key === "env" || key === "$schema" || key === "*" || key === "name" || key in own) continue;
      const s = status(key);
      if (s === "inherited" && Object.hasOwn(root, key)) effective[key] = root[key];
      if (lostTop.has(key) && (s === "inherited" || s === "unknown")) unresolved.push({ key, reason: DYNAMIC_REASON });
      else if (s === "unknown") unresolved.push({ key, reason: table.keys[key] ? "inheritance of this key is unknown" : "key is not in the inheritance table" });
    }
    if (lostTop.has("*")) unresolved.push({ key: "*", reason: DYNAMIC_REASON });
    for (const k of lost.get(name) ?? []) unresolved.push({ key: k, reason: DYNAMIC_REASON });
    return envOf(name, effective, root, unresolved);
  });

  const keyLines = (obj: Obj, prefix: (string | number)[]) =>
    Object.keys(obj)
      .filter((k) => !(k in table.keys))
      .map((k) => ({ path: [...prefix, k].join("."), line: read.lineOf([...prefix, k]) }));
  return {
    format,
    file,
    file_digest: fileDigest,
    main: str(root.main),
    compatibility_date: str(root.compatibility_date),
    environments: [topEnv, ...named],
    unknown_keys: [...keyLines(root, []), ...Object.entries(envsRaw).flatMap(([n, e]) => (isObj(e) ? keyLines(e, ["env", n]) : []))],
    dynamic: read.dynamic.map((d) => ({ path: d.path, line: d.line })),
    candidates: [file],
  };
}
