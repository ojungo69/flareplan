import { digestText, type Digest } from "../../core/canonical.ts";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { readdir } from "node:fs/promises";
import { FlareplanError } from "../../core/errors.ts";
import { readFileCapped, safePath } from "../../core/paths.ts";
import type { Scope } from "../../core/schema/common.ts";
import type { Binding, EnvConfig, ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";

// Owner: plan Task 7. The exported signature of loadProjectConfig is the P2 contract that the code
// snapshot (Task 8) calls; Task 7 replaces everything below it (readers, normalization, envs, toml, cf ts).

type NotExamined = Scope["not_examined"];

const CONFIG_NAMES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "cloudflare.config.ts"];
const MAX_CONFIG_BYTES = 256 * 1024;
// Var values are kept only for names that do not look secret and only when the value is all digits (spec §8.1).
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|AUTH/i;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const objs = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : []);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

async function readCapped(repo: string, rel: string, max: number, notExamined: NotExamined): Promise<string | null> {
  try {
    return await readFileCapped(await safePath(repo, rel), max);
  } catch (e) {
    if (!(e instanceof FlareplanError)) throw e;
    const reason = e.code === "E_VALIDATION" ? "too_large" : e.code === "E_NOT_FOUND" ? "not_configured" : "outside_root";
    notExamined.push({ item: rel, reason });
    return null;
  }
}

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

function bindingsOf(v: Obj, file: string, notExamined: NotExamined): Binding[] {
  const out: Binding[] = [];
  const each = (key: string, list: Obj[], make: (b: Obj, name: string) => Binding) => {
    for (const b of list) {
      const name = str(b.binding) ?? (key === "durable_objects.bindings" ? str(b.name) : null);
      if (name) out.push(make(b, name));
      else notExamined.push({ item: `${file}#${key}`, reason: "unsupported_syntax" });
    }
  };
  const remote = (b: Obj) => b.remote === true;
  each("kv_namespaces", objs(v.kv_namespaces), (b, name) => ({ type: "kv", name, id: str(b.id), remote: remote(b) }));
  each("d1_databases", objs(v.d1_databases), (b, name) => ({
    type: "d1",
    name,
    database_id: str(b.database_id),
    database_name: str(b.database_name),
    migrations_dir: str(b.migrations_dir),
    remote: remote(b),
  }));
  each("r2_buckets", objs(v.r2_buckets), (b, name) => ({ type: "r2", name, bucket_name: str(b.bucket_name), remote: remote(b) }));
  const queues = isObj(v.queues) ? v.queues : {};
  each("queues.producers", objs(queues.producers), (b, name) => ({ type: "queue_producer", name, queue: str(b.queue) ?? "" }));
  const durable = isObj(v.durable_objects) ? v.durable_objects : {};
  each("durable_objects.bindings", objs(durable.bindings), (b, name) => ({
    type: "durable_object",
    name,
    class_name: str(b.class_name) ?? "",
    script_name: str(b.script_name),
  }));
  each("services", objs(v.services), (b, name) => ({ type: "service", name, service: str(b.service) ?? "" }));
  for (const [name, value] of Object.entries(isObj(v.vars) ? v.vars : {})) out.push(varBinding(name, value));
  return out;
}

function readConfig(text: string, file: string, notExamined: NotExamined): ProjectConfig | null {
  const errors: ParseError[] = [];
  const v: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isObj(v)) {
    notExamined.push({ item: file, reason: "unsupported_syntax" });
    return null;
  }
  for (const name of Object.keys(isObj(v.env) ? v.env : {})) notExamined.push({ item: `${file}#env.${name}`, reason: "other" });
  if ("exports" in v) notExamined.push({ item: `${file}#exports`, reason: "other" });
  const queues = isObj(v.queues) ? v.queues : {};
  const env: EnvConfig = {
    name: "default",
    worker_name: str(v.name),
    worker_name_provenance: "documented",
    account_id_hash: typeof v.account_id === "string" ? digestText(v.account_id) : null,
    bindings: bindingsOf(v, file, notExamined),
    queue_consumers: objs(queues.consumers).map((c) => ({
      queue: str(c.queue) ?? "",
      max_retries: Number.isInteger(c.max_retries) ? (c.max_retries as number) : null,
      dead_letter_queue: str(c.dead_letter_queue),
    })),
    secrets_required: strs(isObj(v.secrets) ? v.secrets.required : undefined),
    crons: strs(isObj(v.triggers) ? v.triggers.crons : undefined),
    do: {
      exports: [],
      migrations: objs(v.migrations).map((m) => ({ tag: str(m.tag) ?? "", classes: [...strs(m.new_classes), ...strs(m.new_sqlite_classes)] })),
    },
    unresolved: [],
  };
  return {
    format: file.endsWith(".jsonc") ? "wrangler-jsonc" : "wrangler-json",
    file,
    file_digest: digestText(text),
    main: str(v.main),
    compatibility_date: str(v.compatibility_date),
    environments: [env],
    unknown_keys: [],
    dynamic: [],
    candidates: [file],
  };
}


export interface LoadedConfig {
  config: ProjectConfig | null;
  /** The config file that was read, for the snapshot's file list; null when none was read. */
  file: { path: string; digest: Digest } | null;
  notExamined: NotExamined;
}

/** Picks and reads the project's Wrangler or cf config (spec §8.1). Several candidates and no `config:` setting: none is picked. */
export async function loadProjectConfig(repo: string, settings: ProjectSettings): Promise<LoadedConfig> {
  const notExamined: NotExamined = [];
  const top = await readdir(repo);
  const present = CONFIG_NAMES.filter((n) => top.includes(n));
  const chosen = settings.config ?? (present.length === 1 ? present[0] : undefined);
  if (chosen === undefined) {
    // Several configs and no `config:` in flareplan.yaml: never pick one silently.
    notExamined.push({ item: present.length > 1 ? present.join(", ") : "wrangler.jsonc", reason: "not_configured" });
    return { config: null, file: null, notExamined };
  }
  if (!/\.jsonc?$/.test(chosen)) {
    notExamined.push({ item: chosen, reason: "unsupported_syntax" });
    return { config: null, file: null, notExamined };
  }
  const text = await readCapped(repo, chosen, MAX_CONFIG_BYTES, notExamined);
  if (text === null) return { config: null, file: null, notExamined };
  return { config: readConfig(text, chosen, notExamined), file: { path: chosen, digest: digestText(text) }, notExamined };
}
