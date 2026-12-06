import { posix } from "node:path";
import { type Digest, digest, digestText } from "../../core/canonical.ts";
import { makeId } from "../../core/ids.ts";
import { type CodeFact, CodeSnapshot, D1Mitigation } from "../../core/schema/code.ts";
import { type Scope, UNSAFE_CHARS } from "../../core/schema/common.ts";
import type { Binding, ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import { loadProjectConfig } from "../config/load.ts";
import type { BindingKinds, ParsedFile } from "./scan.ts";
import { collectSecretNames } from "./secrets.ts";
import { classifySql, type Constraint, equalityColumns, insertColumns, migratedTables, SQL_FACT_MAX } from "./sql.ts";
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

/**
 * Constraints from each D1 binding's `migrations_dir/*.sql` (spec §8.1): the UNIQUE ones for the snapshot's list,
 * and every UNIQUE and PRIMARY KEY by binding name for the per-fact mitigation, since a table of one database says
 * nothing about another's.
 */
async function readMigrations(repo: string, config: ProjectConfig | null, configDir: string, notExamined: NotExamined) {
  const files: { path: string; digest: Digest }[] = [];
  const constraints: Constraint[] = [];
  const explicitDirs = new Map<string, boolean>();
  const dirsOf = new Map<string, Set<string>>();
  for (const b of bindingsOf(config)) {
    if (b.type !== "d1") continue;
    const dir = posix.normalize(posix.join(configDir, b.migrations_dir ?? DEFAULT_MIGRATIONS_DIR));
    explicitDirs.set(dir, (explicitDirs.get(dir) ?? false) || b.migrations_dir !== null);
    dirsOf.set(b.name, (dirsOf.get(b.name) ?? new Set()).add(dir));
  }
  const inDir = new Map<string, Unique[]>();
  // The tables of each directory listed and read whole whose history it shows whole: their constraints are all known.
  const tablesIn = new Map<string, Set<string>>();
  for (const [dir, explicit] of [...explicitDirs].sort(([a], [b]) => byText(a, b))) {
    const found: NotExamined = [];
    const paths = await listFiles(repo, dir, (n) => n.endsWith(".sql"), found, MAX_MIGRATION_FILES);
    // The default directory may simply not exist; a configured one that is missing is reported.
    notExamined.push(...found.filter((f) => explicit || f.item !== dir));
    const texts: string[] = [];
    let whole = found.length === 0 && paths.length > 0;
    for (const path of paths) {
      const text = await readInside(repo, path, WALK_LIMITS.maxFileBytes, notExamined);
      if (text === null) {
        whole = false;
        continue;
      }
      files.push({ path, digest: digestText(text) });
      texts.push(text);
    }
    // Replayed in the order the files run (listed by name), so a later file's rename or drop applies to earlier ones.
    const tables = migratedTables(texts);
    const here = [...tables.values()].flatMap((t) => t.constraints);
    if (whole) tablesIn.set(dir, new Set([...tables].flatMap(([name, t]) => (t.whole ? [name] : []))));
    inDir.set(dir, here);
    constraints.push(...here);
  }
  // Primary keys stay out of the list: nearly every table has one, and the schema field means UNIQUE (spec §8.1).
  const unique = new Map(
    constraints.flatMap((c): [string, Unique][] => (c.primaryKey ? [] : [[`${c.table.toLowerCase()}\0${c.columns.join(",")}`, { table: c.table, columns: c.columns }]])),
  );
  // shortcut: a binding whose environments use different migrations dirs gets no constraint; intersect them if that hides real ones.
  const byBinding = new Map([...dirsOf].map(([name, dirs]) => [name, dirs.size === 1 ? (inDir.get([...dirs][0]!) ?? []) : []]));
  // By binding, the tables whose constraints are all known: created in its one migrations dir, read whole.
  const tables = new Map([...dirsOf].map(([name, dirs]) => [name, dirs.size === 1 ? (tablesIn.get([...dirs][0]!) ?? new Set<string>()) : new Set<string>()]));
  return { files, constraints: [...unique.values()], byBinding, tables };
}

/**
 * A check-then-act gains `unique_constraint` when a UNIQUE or PRIMARY KEY of its own database covers only columns
 * that the SELECT pinned with `=` and the INSERT supplies: the second INSERT of those values then fails instead of
 * booking twice. An INSERT that overwrites or silently skips on conflict gains nothing, and neither does SQL cut
 * at the fact's length cap, whose end is not seen. An INSERT OR IGNORE / DO NOTHING skips a row only when some UNIQUE
 * or PRIMARY KEY makes it conflict: when the migrations read whole show the table's whole history (see migratedTables)
 * and leave it no constraint that the INSERT supplies, every racer inserts and sees `changes` 1, so the checks that
 * rest on a conflict go.
 */
function withUniqueMitigation(facts: CodeFact[], byBinding: Map<string, Unique[]>, tables: Map<string, Set<string>>): CodeFact[] {
  const at = (l: { file: string; line: number; column: number }) => `${l.file}:${l.line}:${l.column}`;
  const statements = new Map(facts.flatMap((f) => (f.kind === "d1.statement" ? [[at(f.loc), f] as const] : [])));
  return facts.map((fact) => {
    if (fact.kind !== "d1.check-then-act") return fact;
    let f = fact;
    const check = statements.get(at(f.select_loc));
    const write = statements.get(at(f.write_loc));
    if (!check || !write || check.sql.length >= SQL_FACT_MAX || write.sql.length >= SQL_FACT_MAX) return f;
    const shape = classifySql(write.sql);
    const supplied = insertColumns(write.sql);
    const constraints = (byBinding.get(f.binding) ?? []).filter((c) => c.table.toLowerCase() === f.table.toLowerCase());
    const gives = (c: Unique) => supplied === "all" || (supplied !== null && c.columns.every((col) => supplied.includes(col)));
    const known = tables.get(f.binding)?.has(f.table.toLowerCase()) ?? false;
    if (shape.ignoresDuplicate && !shape.conditional && known && supplied !== null && !constraints.some(gives)) {
      f = { ...f, mitigations: f.mitigations.filter((m) => m !== "checks_changes" && m !== "returning" && m !== "on_conflict") };
    }
    if (shape.onConflict && !(shape.ignoresDuplicate && write.checks_changes)) return f;
    const pinned = equalityColumns(check.sql);
    if (pinned === null || supplied === null) return f;
    if (!constraints.some((c) => gives(c) && c.columns.every((col) => pinned.includes(col)))) return f;
    const kept = f.mitigations;
    return { ...f, mitigations: D1Mitigation.options.filter((m) => m === "unique_constraint" || kept.includes(m)) };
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
  const secretFiles: { path: string; digest: Digest; parsed: boolean }[] = [];
  for (const s of await collectSecretNames(repo, declared, configDir, notExamined, secretFiles)) if (!secrets.has(s.name)) secrets.set(s.name, s.source);
  for (const f of secretFiles) {
    files.push({ path: f.path, digest: f.digest });
    if (!f.parsed) unparsed.add(f.path);
  }
  const migrations = await readMigrations(repo, config, configDir, notExamined);
  files.push(...migrations.files);
  facts = withUniqueMitigation(facts, migrations.byBinding, migrations.tables);

  // Sorted and free of time and temp paths, so equal trees give equal digests and results are reused. A `main`
  // that names a declaration file is read twice; it is listed once.
  const read = [...new Map(files.map((f) => [f.path, f])).values()].sort((a, b) => byText(a.path, b.path));
  // The schema caps a scope item at 300 characters: a long path is cut here, once, so it can never fail the snapshot.
  // An unsafe character of an external name is shown as \u{XXXX}, so scope text never holds an invisible one.
  const visible = (t: string) => t.replace(new RegExp(`[${UNSAFE_CHARS}]`, "gu"), (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`);
  const skipped = notExamined.map((n) => ({ item: visible(n.item).slice(0, 300), reason: n.reason }));
  const scope = {
    examined: read.flatMap((f) => (unparsed.has(f.path) ? [] : [f.path])),
    not_examined: [...new Map(skipped.map((n) => [`${n.item}\0${n.reason}`, n])).values()].sort((a, b) => byText(`${a.item}\0${a.reason}`, `${b.item}\0${b.reason}`)),
  };
  const body = {
    files: read,
    config,
    facts: facts.sort((a, b) => byText(a.key, b.key)),
    secret_names: [...secrets].map(([name, source]) => ({ name, source })).sort((a, b) => byText(a.name, b.name)),
    unique_constraints: migrations.constraints,
    scope,
  };
  const d = digest(body);
  return CodeSnapshot.parse({ kind: "CodeSnapshot", id: makeId("SNAP", "code", d), taken_at: now, git_head: null, ...body, digest: d });
}
