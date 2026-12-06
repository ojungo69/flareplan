// shortcut: Task 6 slice stub. It reads only wrangler.jsonc/json, normalizes only the default environment, and finds
// `env.X` with a regex (no destructuring; comments and strings are not skipped). Tasks 7 and 8 replace it.
import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { makeId } from "../../core/ids.ts";
import { readFileCapped, safePath } from "../../core/paths.ts";
import { CodeSnapshot } from "../../core/schema/code.ts";
import type { Scope } from "../../core/schema/common.ts";
import type { Binding, EnvConfig, ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";

type CodeFact = CodeSnapshot["facts"][number];
type NotExamined = Scope["not_examined"];

const CONFIG_NAMES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "cloudflare.config.ts"];
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Var values are kept only for names that do not look secret and only when the value is all digits (spec §8.1).
const SECRET_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE|CREDENTIAL|API_?KEY|AUTH/i;
const ENV_USE = /\benv\.([A-Za-z_$][\w$]*)/g;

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

/** Source files under `dir`, skipping dot entries, node_modules and symlinks (never followed out of the repo). */
async function listSources(repo: string, dir: string, notExamined: NotExamined): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(await safePath(repo, rel), { withFileTypes: true });
    } catch (e) {
      if (!(e instanceof FlareplanError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      notExamined.push({ item: rel, reason: e instanceof FlareplanError ? "outside_root" : "not_configured" });
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = rel === "." ? e.name : posix.join(rel, e.name);
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isSymbolicLink()) notExamined.push({ item: path, reason: "outside_root" });
      else if (e.isDirectory()) await walk(path);
      else if (e.isFile() && SOURCE.test(e.name)) {
        if (out.length >= MAX_FILES) notExamined.push({ item: path, reason: "too_large" });
        // A code key cannot hold whitespace or '#'.
        else if (/[\s#]/.test(path)) notExamined.push({ item: path, reason: "other" });
        else out.push(path);
      }
    }
  };
  await walk(dir);
  return out;
}

function envUses(path: string, text: string): CodeFact[] {
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const seen = new Map<string, number>();
  const facts: CodeFact[] = [];
  let line = 1;
  for (const m of text.matchAll(ENV_USE)) {
    const name = m[1]!;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    const index = m.index + "env.".length;
    // Matches come in source order, so the line cursor only moves forward.
    while (line < lineStarts.length && lineStarts[line]! <= index) line++;
    // Spec §6.4 keys env.use by the binding name; ~n numbers repeats in the same file.
    facts.push({
      kind: "env.use",
      key: `env.use:${path}#${name}${n > 1 ? `~${n}` : ""}`,
      binding: name,
      fn: "<unknown>",
      loc: { file: path, line, column: index - lineStarts[line - 1]! },
    });
  }
  return facts;
}

export async function buildCodeSnapshot(repo: string, settings: ProjectSettings, now: string): Promise<CodeSnapshot> {
  const notExamined: NotExamined = [];
  const files: { path: string; digest: CodeSnapshot["digest"] }[] = [];
  const top = await readdir(repo);
  const present = CONFIG_NAMES.filter((n) => top.includes(n));
  const chosen = settings.config ?? (present.length === 1 ? present[0] : undefined);
  let config: ProjectConfig | null = null;
  if (chosen === undefined) {
    // Several configs and no `config:` in flareplan.yaml: never pick one silently.
    notExamined.push({ item: present.length > 1 ? present.join(", ") : "wrangler.jsonc", reason: "not_configured" });
  } else if (!/\.jsonc?$/.test(chosen)) {
    notExamined.push({ item: chosen, reason: "unsupported_syntax" });
  } else {
    const text = await readCapped(repo, chosen, MAX_CONFIG_BYTES, notExamined);
    if (text !== null) {
      files.push({ path: chosen, digest: digestText(text) });
      config = readConfig(text, chosen, notExamined);
    }
  }
  const facts: CodeFact[] = [];
  // Wrangler resolves `main` against the config file's directory.
  const main = config?.main ? posix.join(posix.dirname(config.file), config.main) : null;
  for (const path of await listSources(repo, main ? posix.dirname(main) : ".", notExamined)) {
    const text = await readCapped(repo, path, MAX_FILE_BYTES, notExamined);
    if (text === null) continue;
    files.push({ path, digest: digestText(text) });
    facts.push(...envUses(path, text));
  }
  // The digest covers content only (not the time or git HEAD), so equal trees give equal digests and reuse.
  const body = {
    files,
    config,
    facts,
    secret_names: [],
    unique_constraints: [],
    scope: { examined: files.map((f) => f.path), not_examined: notExamined },
  };
  const d = digest(body);
  return CodeSnapshot.parse({ kind: "CodeSnapshot", id: makeId("SNAP", "code", d), taken_at: now, git_head: null, ...body, digest: d });
}
