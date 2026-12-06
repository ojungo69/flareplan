import { posix } from "node:path";
import { type Digest, digest, digestText } from "../../core/canonical.ts";
import { makeId } from "../../core/ids.ts";
import { type CodeFact, CodeSnapshot, D1Mitigation } from "../../core/schema/code.ts";
import type { Scope } from "../../core/schema/common.ts";
import type { Binding, ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import { loadProjectConfig } from "../config/load.ts";
import type { BindingKinds, ParsedFile } from "./scan.ts";
import { collectSecretNames } from "./secrets.ts";
import { insertColumns, uniqueConstraints } from "./sql.ts";
import { listFiles, readInside, WALK_LIMITS, walkSources } from "./walk.ts";

type NotExamined = Scope["not_examined"];
type Unique = CodeSnapshot["unique_constraints"][number];

// Wrangler's default when a D1 binding names no migrations_dir ("wrangler d1 migrations create" makes `migrations`).
const DEFAULT_MIGRATIONS_DIR = "migrations";
const MAX_MIGRATION_FILES = 500;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bindingsOf = (config: ProjectConfig | null): Binding[] => config?.environments.flatMap((e) => e.bindings) ?? [];

/** Name → kind over every environment; a name declared with two kinds is left out, so it counts as untyped. */
function bindingKinds(config: ProjectConfig | null): BindingKinds {
  const kinds = new Map<string, Set<Binding["type"]>>();
  for (const b of bindingsOf(config)) if (b.name !== null) kinds.set(b.name, (kinds.get(b.name) ?? new Set()).add(b.type));
  return Object.fromEntries([...kinds].flatMap(([name, k]) => (k.size === 1 ? [[name, [...k][0]!]] : [])));
}

function notExaminedReason(r: ParsedFile): NotExamined[number]["reason"] {
  if (r.reason === "parser_crash" || r.reason === "too_deep") return r.reason;
  // A syntax error leaves no reason; a timeout has no scope reason of its own.
  return r.reason === undefined ? "unsupported_syntax" : "other";
}

/** UNIQUE and PRIMARY KEY constraints from each D1 binding's `migrations_dir/*.sql` (spec §8.1). */
async function readMigrations(repo: string, config: ProjectConfig | null, configDir: string, notExamined: NotExamined) {
  const files: { path: string; digest: Digest }[] = [];
  const constraints: Unique[] = [];
  const dirs = new Map<string, boolean>();
  for (const b of bindingsOf(config)) {
    if (b.type !== "d1") continue;
    const dir = posix.normalize(posix.join(configDir, b.migrations_dir ?? DEFAULT_MIGRATIONS_DIR));
    dirs.set(dir, (dirs.get(dir) ?? false) || b.migrations_dir !== null);
  }
  for (const [dir, explicit] of [...dirs].sort(([a], [b]) => byText(a, b))) {
    const found: NotExamined = [];
    const paths = await listFiles(repo, dir, (n) => n.endsWith(".sql"), found, MAX_MIGRATION_FILES);
    // The default directory may simply not exist; a configured one that is missing is reported.
    notExamined.push(...found.filter((f) => explicit || f.item !== dir));
    for (const path of paths) {
      const text = await readInside(repo, path, WALK_LIMITS.maxFileBytes, notExamined);
      if (text === null) continue;
      files.push({ path, digest: digestText(text) });
      constraints.push(...uniqueConstraints(text));
    }
  }
  const unique = new Map(constraints.map((c) => [`${c.table.toLowerCase()}\0${c.columns.join(",")}`, c]));
  return { files, constraints: [...unique.values()] };
}

/** A check-then-act whose INSERT is covered by a UNIQUE or PRIMARY KEY constraint gains `unique_constraint`. */
function withUniqueMitigation(facts: CodeFact[], constraints: Unique[]): CodeFact[] {
  const at = (l: { file: string; line: number; column: number }) => `${l.file}:${l.line}:${l.column}`;
  const statements = new Map(facts.flatMap((f) => (f.kind === "d1.statement" ? [[at(f.loc), f] as const] : [])));
  return facts.map((f) => {
    if (f.kind !== "d1.check-then-act") return f;
    const write = statements.get(at(f.write_loc));
    const columns = write ? insertColumns(write.sql) : null;
    if (columns === null) return f;
    const covered = constraints.some(
      (c) => c.table.toLowerCase() === f.table.toLowerCase() && (columns === "all" || c.columns.every((col) => columns.includes(col.toLowerCase()))),
    );
    if (!covered) return f;
    return { ...f, mitigations: D1Mitigation.options.filter((m) => m === "unique_constraint" || f.mitigations.includes(m)) };
  });
}

/** Facts from the Worker's code, read statically and never run (spec §8.1). The digest covers content only. */
export async function buildCodeSnapshot(repo: string, settings: ProjectSettings, now: string): Promise<CodeSnapshot> {
  const loaded = await loadProjectConfig(repo, settings);
  const config = loaded.config;
  const notExamined: NotExamined = [...loaded.notExamined];
  const files: { path: string; digest: Digest }[] = loaded.file ? [loaded.file] : [];
  // Wrangler resolves `main` and `migrations_dir` against the config file's directory.
  const configDir = config ? posix.dirname(config.file) : ".";
  const entry = config?.main ? posix.join(configDir, config.main) : null;
  const walked = await walkSources(repo, entry, WALK_LIMITS, bindingKinds(config));
  notExamined.push(...walked.notExamined);

  const declared = new Set(bindingsOf(config).flatMap((b) => (b.name === null ? [] : [b.name])));
  const secrets = new Map<string, string>();
  for (const name of config?.environments.flatMap((e) => e.secrets_required) ?? []) if (!secrets.has(name)) secrets.set(name, config!.file);
  let facts: CodeFact[] = [];
  const unparsed = new Set<string>();
  for (const [i, r] of walked.parsed.entries()) {
    // Its digest still counts: fixing the file must change the snapshot.
    files.push({ path: r.path, digest: digestText(walked.files[i]!.text) });
    if (!r.ok) {
      unparsed.add(r.path);
      notExamined.push({ item: r.path, reason: notExaminedReason(r) });
      continue;
    }
    facts.push(...r.facts);
    notExamined.push(...(r.notExamined ?? []));
    for (const name of r.envMembers ?? []) if (!declared.has(name) && !secrets.has(name)) secrets.set(name, r.path);
  }
  for (const s of await collectSecretNames(repo, declared, configDir, notExamined)) if (!secrets.has(s.name)) secrets.set(s.name, s.source);
  const migrations = await readMigrations(repo, config, configDir, notExamined);
  files.push(...migrations.files);
  facts = withUniqueMitigation(facts, migrations.constraints);

  // Sorted and free of time and temp paths, so equal trees give equal digests and results are reused.
  files.sort((a, b) => byText(a.path, b.path));
  const scope = {
    examined: files.flatMap((f) => (unparsed.has(f.path) ? [] : [f.path])),
    not_examined: [...new Map(notExamined.map((n) => [`${n.item}\0${n.reason}`, n])).values()].sort((a, b) => byText(`${a.item}\0${a.reason}`, `${b.item}\0${b.reason}`)),
  };
  const body = {
    files,
    config,
    facts: facts.sort((a, b) => byText(a.key, b.key)),
    secret_names: [...secrets].map(([name, source]) => ({ name, source })).sort((a, b) => byText(a.name, b.name)),
    unique_constraints: migrations.constraints,
    scope,
  };
  const d = digest(body);
  return CodeSnapshot.parse({ kind: "CodeSnapshot", id: makeId("SNAP", "code", d), taken_at: now, git_head: null, ...body, digest: d });
}
