import { posix } from "node:path";
import { type Digest, digest, digestText } from "../../core/canonical.ts";
import { makeId } from "../../core/ids.ts";
import { resolveConfigPath, showsHomePath } from "../../core/paths.ts";
import type { Untrusted } from "../../core/schema/actions.ts";
import { type CodeFact, CodeSnapshot, D1Mitigation, type MigrationsUnread } from "../../core/schema/code.ts";
import { RelPath, type Scope, UNSAFE_CHARS } from "../../core/schema/common.ts";
import type { Binding, EnvConfig, ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import { loadProjectConfig } from "../config/load.ts";
import { d1MigrationsHidden } from "../config/normalize.ts";
import type { BindingKinds, ParsedFile } from "./scan.ts";
import { collectSecretNames } from "./secrets.ts";
import { classifySql, type ColumnDefault, type Constraint, insertColumns, isInsertDefaultValues, migratedSchema, ownsConflict, ROWID_ALIASES, SQL_FACT_MAX, sqlLower } from "./sql.ts";
import { containsHomePath, createInlineTypeResolver, type TypeImportModes } from "./tsconfig.ts";
import { listFiles, readInside, recordProbedDir, type ResolvedTypeImports, WALK_LIMITS, walkSources } from "./walk.ts";

type NotExamined = Scope["not_examined"];
type UnresolvedReexport = { entry: string; file: string; line: number | null; specifier: string };
const snapshotUntrusted = new WeakMap<CodeSnapshot, Untrusted[]>();
const snapshotReexports = new WeakMap<CodeSnapshot, UnresolvedReexport[]>();
const snapshotProbedDirs = new WeakMap<CodeSnapshot, readonly string[]>();

const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
/**
 * A scope item as the snapshot shows it. An unsafe character of an external name is shown as \u{XXXX}, so scope text
 * never holds an invisible one. The schema caps an item at 300 characters: a long path is cut here, once, so it can never
 * fail the snapshot.
 */
export const shownScopeItem = (item: string): string =>
  item.replace(UNSAFE, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`).slice(0, 300);

/** Untrusted configuration and scan diagnostic values for `Envelope.untrusted[]` (spec §13.2). */
export function codeSnapshotUntrusted(code: CodeSnapshot | null | undefined): Untrusted[] {
  return code ? [...(snapshotUntrusted.get(code) ?? [])] : [];
}

/** Probed repo-relative directories recorded while building `code`, for metadata fast-path checks. */
export function codeSnapshotProbedDirs(code: CodeSnapshot | null | undefined): readonly string[] {
  return code ? (snapshotProbedDirs.get(code) ?? []) : [];
}

/** Untrusted unresolved re-export specifiers separated from `CodeSnapshot.unresolved_reexports` for `Envelope.untrusted[]` (spec §13.2). */
export function codeSnapshotReexportUntrusted(code: CodeSnapshot | null | undefined, entryPath?: string): Untrusted[] {
  if (!code) return [];
  const seen = new Set<string>();
  const out: Untrusted[] = [];
  for (const u of snapshotReexports.get(code) ?? []) {
    if (entryPath !== undefined && u.entry !== entryPath) continue;
    if (containsHomePath(u.specifier)) continue;
    const location = u.line === null ? u.file : `${u.file}:${u.line}`;
    const source = `code ${location}#unresolved_reexport`;
    const text = u.specifier;
    const key = `${source}\0${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ source, provenance: "observed", text });
  }
  return out;
}
type Unique = CodeSnapshot["unique_constraints"][number];
type TableInfo = {
  created: boolean;
  whole: boolean;
  withoutRowid: boolean;
  columns: Set<string>;
  insertableColumns: string[];
  defaults: Map<string, ColumnDefault>;
  hasInsertTrigger: boolean;
  hasUpdateTrigger: boolean;
  hasDeleteTrigger: boolean;
  mayHaveExternalTrigger: boolean;
  fkDeleteCascadeParents: Set<string>;
  fkDeleteUpdateParents: Set<string>;
  fkUpdateParents: Set<string>;
  hasReplaceConflict: boolean;
  unknownSchema: boolean;
};
type MigrationTables = { tables: Map<string, TableInfo>; unknownTriggers: boolean; unknownSchema: boolean };

// Wrangler's default when a D1 binding names no migrations_dir ("wrangler d1 migrations create" makes `migrations`).
const DEFAULT_MIGRATIONS_DIR = "migrations";
const MAX_MIGRATION_FILES = 500;

/**
 * The directory Wrangler reads a D1 binding's migrations from, from the repository's root, as the scan lists it in its
 * scope when it is missing; null for a migrations_dir that is not read ("").
 */
export function migrationsDirOf(configDir: string, migrationsDir: string | null): string | null {
  const dir = resolveConfigPath(configDir, migrationsDir ?? DEFAULT_MIGRATIONS_DIR);
  if (dir === null || dir === "/") return dir;
  // resolveConfigPath normalizes the path, so at most one slash ends it.
  return dir.endsWith("/") ? dir.slice(0, -1) : dir;
}

/**
 * The directory the scan reads a D1 binding's migrations from (migrationsDirOf), or null where it reads none: a spread
 * or computed part in d1_databases may set migrations_dir or migrations_pattern (one around the whole config, "*",
 * cannot: a d1_databases written after it is kept whole, and one written before it is cleared), and a
 * migrations_pattern glob is not matched.
 */
export function scannedMigrationsDir(configDir: string, env: EnvConfig, b: Extract<Binding, { type: "d1" }>): string | null {
  return d1MigrationsHidden(env) || b.migrations_pattern !== undefined ? null : migrationsDirOf(configDir, b.migrations_dir);
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bindingsOf = (config: ProjectConfig | null): Binding[] => config?.environments.flatMap((e) => e.bindings) ?? [];

/** The order Wrangler applies migrations in (compareMigrationPaths): by the number before a file's first `_`, numbered files first, then by name. */
function byMigration(a: string, b: string): number {
  const x = Number.parseInt(posix.basename(a).split("_")[0] ?? "", 10);
  const y = Number.parseInt(posix.basename(b).split("_")[0] ?? "", 10);
  if (Number.isFinite(x) && Number.isFinite(y) && x !== y) return x - y;
  if (Number.isFinite(x) !== Number.isFinite(y)) return Number.isFinite(x) ? -1 : 1;
  return byText(a, b);
}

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

/** A D1 binding's migrated schema, its UNIQUE and PRIMARY KEY constraints, and where its migrations were not read. */
type BindingSchema = { tables: MigrationTables | undefined; constraints: Constraint[]; unread: MigrationsUnread[] };
type D1Binding = Extract<Binding, { type: "d1" }>;
type D1CheckFact = Extract<CodeFact, { kind: "d1.check-then-act" }>;
/** A D1 entry outside a hidden D1 list: the directory the scan reads there, or why it reads none. */
type Place = { binding: string; envIndex: number; entry: string; explicit: boolean; dir: string | null; cause?: "pattern" | "path_unread" };
/** How much of a migrations directory the scan read: all of it, nothing because it is missing, or a part. */
type DirRead = "whole" | "missing" | "partial";
/** Where the scan reports what it does not read of the config's D1 migrations. */
type MigrationsScan = { file: string; configDir: string; notExamined: NotExamined; untrusted: Untrusted[] };
/** What the scan read of the D1 migrations: each binding's places, the hidden D1 lists, and each directory. */
type MigrationsRead = {
  placesOf: ReadonlyMap<string, Place[]>;
  hidden: readonly MigrationsUnread[];
  readOf: ReadonlyMap<string, DirRead>;
  tablesIn: ReadonlyMap<string, MigrationTables>;
  inDir: ReadonlyMap<string, Constraint[]>;
};

/**
 * Reports what the scan does not read of a D1 entry's own setting: a migrations_pattern glob is never matched, and a
 * migrations_dir of "" (one that holds a home path is not read, and the config reader gives it that) names nothing.
 * Either is a gap in the scan, so a passing test cannot stand in for it.
 */
function reportEntrySetting(s: MigrationsScan, entry: string, b: D1Binding): void {
  const rawPattern = b.migrations_pattern;
  if (rawPattern !== undefined) {
    const label = `${s.file}#${entry}.migrations_pattern`;
    s.notExamined.push({ item: label.slice(0, 300), reason: "other" });
    // Whole, as inspect lists it: buildEnvelope cuts each entry after it redacts it.
    if (rawPattern !== "" && !showsHomePath(rawPattern, s.configDir)) s.untrusted.push({ source: label, provenance: "observed", text: rawPattern });
  } else if (b.migrations_dir === "") {
    s.notExamined.push({ item: `${s.file}#${entry}.migrations_dir`.slice(0, 300), reason: "other" });
  }
}

/** Why a D1 entry's own setting leaves its migrations unread, if it does. */
function settingCause(b: D1Binding): Place["cause"] {
  if (b.migrations_pattern !== undefined) return "pattern";
  if (b.migrations_dir === "") return "path_unread";
  return undefined;
}

/** Where the scan reads a D1 entry's migrations, or why it reads none. */
function placeOf(s: MigrationsScan, e: EnvConfig, envIndex: number, entry: string, b: D1Binding): Place {
  const cause = settingCause(b);
  return { binding: b.name, envIndex, entry, explicit: b.migrations_dir !== null, dir: scannedMigrationsDir(s.configDir, e, b), ...(cause ? { cause } : {}) };
}

/**
 * Every environment's D1 entries, each with where the scan reads its migrations. A D1 list the reader could not read
 * whole may declare any binding with any migrations: it is hidden, and a gap at FlarePlan's own position, not at the
 * reader's label, since an environment's name is config text.
 */
function d1Places(config: ProjectConfig | null, s: MigrationsScan): { places: Place[]; hidden: MigrationsUnread[] } {
  const places: Place[] = [];
  const hidden: MigrationsUnread[] = [];
  if (config?.environments[0]?.unresolved.some((u) => u.key === "env")) {
    hidden.push({ cause: "environments_unread", env_index: 0, config_path: "env" });
    s.notExamined.push({ item: `${s.file}#env`.slice(0, 300), reason: "other" });
  }
  for (const [envIndex, e] of (config?.environments ?? []).entries()) {
    const envPrefix = envIndex === 0 && e.name === "default" ? "" : `environments[${envIndex}].`;
    const hides = d1MigrationsHidden(e);
    if (hides) {
      hidden.push({ cause: "config_hidden", env_index: envIndex, config_path: `${envPrefix}d1_databases` });
      s.notExamined.push({ item: `${s.file}#${envPrefix}d1_databases`.slice(0, 300), reason: "other" });
    }
    for (const [i, b] of e.bindings.filter((x): x is D1Binding => x.type === "d1").entries()) {
      const entry = `${envPrefix}d1_databases[${b.raw_index ?? i}]`;
      reportEntrySetting(s, entry, b);
      if (!hides) places.push(placeOf(s, e, envIndex, entry, b));
    }
  }
  return { places, hidden };
}

/** How much of a directory the scan read, from what its listing reported and whether it read every file. */
function dirRead(dir: string, whole: boolean, paths: readonly string[], found: NotExamined): DirRead {
  if (whole) return "whole";
  const missing = paths.length === 0 && found.length === 1 && found[0]!.item === dir && found[0]!.reason === "not_configured";
  return missing ? "missing" : "partial";
}

/**
 * Reads one migrations directory: how much of it the scan read, and, for a history read whole, the tables and the
 * constraints it leaves.
 */
async function readMigrationsDir(
  repo: string,
  dir: string,
  explicit: boolean,
  notExamined: NotExamined,
  files: { path: string; digest: Digest }[],
  probedDirs?: Set<string>,
): Promise<{ read: DirRead; tables?: MigrationTables; constraints: Constraint[] }> {
  const found: NotExamined = [];
  // Wrangler applies `migrations_dir/*.sql`: a sub-directory is never read.
  // shortcut: a symlink in the directory (Wrangler skips it) or a name that cannot be keyed is reported and leaves
  // the history not whole, so the directory gives no constraint; tell them apart if that hides real ones.
  const paths = (await listFiles(repo, dir, (n) => n.endsWith(".sql"), found, MAX_MIGRATION_FILES, () => false, { recursive: false, probedDirs })).sort(byMigration);
  // The default directory may simply not exist; one that cannot be read, or a configured one that is missing, is reported.
  notExamined.push(...found.filter((f) => explicit || f.item !== dir || f.reason !== "not_configured"));
  const texts: string[] = [];
  let whole = found.length === 0;
  for (const path of paths) {
    const text = await readInside(repo, path, WALK_LIMITS.maxFileBytes, notExamined);
    if (text === null) {
      whole = false;
      continue;
    }
    files.push({ path, digest: digestText(text) });
    texts.push(text);
  }
  const read = dirRead(dir, whole, paths, found);
  // Replayed in the order the files run, so a later file's rename or drop applies to earlier ones.
  const { tables, unknownTriggers, unknownSchema } = migratedSchema(texts);
  // A file not read may drop or rebuild what the others create: a history read in part guards no claim.
  if (!whole || paths.length === 0) return { read, constraints: [] };
  return {
    read,
    tables: {
      tables: new Map([...tables].map(([name, t]) => [name, { created: t.created, whole: t.whole, withoutRowid: t.withoutRowid, columns: t.columns, insertableColumns: t.insertableColumns, defaults: t.defaults, hasInsertTrigger: t.hasInsertTrigger, hasUpdateTrigger: t.hasUpdateTrigger, hasDeleteTrigger: t.hasDeleteTrigger, mayHaveExternalTrigger: t.mayHaveExternalTrigger, fkDeleteCascadeParents: t.fkDeleteCascadeParents, fkDeleteUpdateParents: t.fkDeleteUpdateParents, fkUpdateParents: t.fkUpdateParents, hasReplaceConflict: t.hasReplaceConflict, unknownSchema: t.unknownSchema }])),
      unknownTriggers,
      unknownSchema,
    },
    constraints: [...tables.values()].flatMap((t) => t.constraints),
  };
}

/** Where to fix it: the key that names the migrations, or the entry when it names none (the default directory). */
function positionOf(p: Place, cause: MigrationsUnread["cause"]): string {
  if (cause === "pattern") return `${p.entry}.migrations_pattern`;
  return p.explicit ? `${p.entry}.migrations_dir` : p.entry;
}

/** Why the way the scan read an entry's directory leaves its migrations unread: a configured missing one is unread, the default one known empty. */
function dirCause(p: Place, readOf: ReadonlyMap<string, DirRead>): "dir_partial" | "dir_missing" | undefined {
  const read = p.dir === null ? undefined : readOf.get(p.dir);
  if (read === "partial") return "dir_partial";
  if (read === "missing" && p.explicit) return "dir_missing";
  return undefined;
}

/**
 * A directory read in part, or a configured one that is missing, stays a scan gap at each entry that reads it, because
 * the gap filter drops a diagnostic that names a file the scan read or starts with such a file's name (decision 22).
 */
function reportDirGaps(s: MigrationsScan, places: readonly Place[], readOf: ReadonlyMap<string, DirRead>): void {
  for (const p of places) {
    const cause = dirCause(p, readOf);
    if (cause) s.notExamined.push({ item: `${s.file}#${positionOf(p, cause)}`.slice(0, 300), reason: "other" });
  }
}

const unreadAt = (p: Place, cause: MigrationsUnread["cause"]): MigrationsUnread => ({ cause, env_index: p.envIndex, config_path: positionOf(p, cause) });

/** Where a binding's migrations were not read: a hidden D1 list, its entries' own causes, and environments whose directories differ. */
function unreadOf(binding: string, r: MigrationsRead): MigrationsUnread[] {
  const places = r.placesOf.get(binding) ?? [];
  const unread = [...r.hidden];
  for (const p of places) {
    const cause = p.cause ?? dirCause(p, r.readOf);
    if (cause) unread.push(unreadAt(p, cause));
  }
  const read = places.filter((p) => p.dir !== null);
  // shortcut: environments whose directories differ leave the schema unknown; intersect their constraints if that hides real ones.
  if (new Set(read.map((p) => p.dir)).size > 1) unread.push(...read.map((p) => unreadAt(p, "dirs_differ")));
  return unread;
}

/**
 * A binding's migrated schema: unknown wherever its migrations were not read (decision 22), as migratedSchema has it
 * for a schema it cannot read, so neither its constraints nor its triggers are known; known empty for the default
 * directory missing or a directory read whole that holds no migration (spec §8.1); none for a binding no environment
 * declares, which has no migrations to read.
 */
function schemaOfBinding(binding: string, r: MigrationsRead): BindingSchema {
  const unread = unreadOf(binding, r);
  if (unread.length > 0) return { tables: { tables: new Map(), unknownTriggers: true, unknownSchema: true }, constraints: [], unread };
  // With nothing unread, every entry of the binding reads the same directory.
  const dir = r.placesOf.get(binding)?.[0]?.dir;
  if (dir === undefined || dir === null) return { tables: undefined, constraints: [], unread };
  return { tables: r.tablesIn.get(dir) ?? { tables: new Map(), unknownTriggers: false, unknownSchema: false }, constraints: r.inDir.get(dir) ?? [], unread };
}

/**
 * Constraints from each D1 binding's migrations, the `migrations_dir/*.sql` Wrangler applies (spec §8.1): the UNIQUE
 * ones for the snapshot's list, and every UNIQUE and PRIMARY KEY by binding name for the per-fact mitigation, since a
 * table of one database says nothing about another's. A binding whose migrations were not read somewhere has an
 * unknown schema, never an empty one (decision 22).
 */
async function readMigrations(repo: string, config: ProjectConfig | null, configDir: string, notExamined: NotExamined, probedDirs?: Set<string>) {
  const files: { path: string; digest: Digest }[] = [];
  const constraints: Constraint[] = [];
  const untrusted: Untrusted[] = [];
  const s: MigrationsScan = { file: config?.file ?? "", configDir, notExamined, untrusted };
  const { places, hidden } = d1Places(config, s);
  // Each directory to read, and whether an entry names it: the default directory may simply not exist.
  const explicitDirs = new Map<string, boolean>();
  for (const p of places) if (p.dir !== null) explicitDirs.set(p.dir, (explicitDirs.get(p.dir) ?? false) || p.explicit);
  const inDir = new Map<string, Constraint[]>();
  // Per-table defaults, completeness and surviving INSERT triggers for directories listed and read whole.
  const tablesIn = new Map<string, MigrationTables>();
  const readOf = new Map<string, DirRead>();
  for (const [dir, explicit] of [...explicitDirs].sort(([a], [b]) => byText(a, b))) {
    const read = await readMigrationsDir(repo, dir, explicit, notExamined, files, probedDirs);
    readOf.set(dir, read.read);
    if (read.tables === undefined) continue;
    tablesIn.set(dir, read.tables);
    inDir.set(dir, read.constraints);
    constraints.push(...read.constraints);
  }
  reportDirGaps(s, places, readOf);
  // Primary keys stay out of the list: nearly every table has one, and the schema field means UNIQUE (spec §8.1).
  const unique = new Map(
    constraints.flatMap((c): [string, Unique][] => (c.primaryKey ? [] : [[`${sqlLower(c.table)}\0${c.columns.join(",")}`, { table: c.table, columns: c.columns }]])),
  );
  const read: MigrationsRead = { placesOf: Map.groupBy(places, (p) => p.binding), hidden, readOf, tablesIn, inDir };
  return { files, constraints: [...unique.values()], schemaOf: (binding: string) => schemaOfBinding(binding, read), untrusted };
}

/** The fact with where its binding's migrations were not read, if anywhere (decision 22). */
function withUnreadMark(fact: D1CheckFact, unread: MigrationsUnread[]): D1CheckFact {
  return unread.length > 0 ? { ...fact, migrations_unread: unread } : fact;
}

/** Whether a DELETE, UPDATE, or INSERT on `sourceTable` can fire a trigger, conflict-replace deletion, or cascade into `targetTable`. */
function interveningWriteRisk(dirInfo: MigrationTables | undefined, targetTable: string, sourceTable: string, op: "delete" | "update" | "insert"): boolean {
  if (op === "insert" && (!dirInfo || (dirInfo.tables.size === 0 && !dirInfo.unknownSchema && !dirInfo.unknownTriggers))) return false;
  if (!dirInfo || dirInfo.unknownSchema || dirInfo.unknownTriggers) return true;
  const target = sqlLower(targetTable);
  const source = sqlLower(sourceTable);
  const targetInfo = dirInfo.tables.get(target);
  if (!targetInfo?.whole || targetInfo.unknownSchema) return true;
  for (const t of dirInfo.tables.values()) {
    if (!t.created || t.unknownSchema) return true;
  }
  const delToDel = new Map<string, string[]>();
  const delToUpd = new Map<string, string[]>();
  const updToUpd = new Map<string, string[]>();
  const addChild = (map: Map<string, string[]>, parent: string, child: string) => {
    const list = map.get(parent);
    if (list) list.push(child);
    else map.set(parent, [child]);
  };
  for (const [child, info] of dirInfo.tables) {
    for (const parent of info.fkDeleteCascadeParents) addChild(delToDel, parent, child);
    for (const parent of info.fkDeleteUpdateParents) addChild(delToUpd, parent, child);
    for (const parent of info.fkUpdateParents) addChild(updToUpd, parent, child);
  }
  const visited = new Set<string>([`${source}\0${op}`]);
  const queue: { table: string; op: "delete" | "update" | "insert" }[] = [{ table: source, op }];
  for (const cur of queue) {
    const info = dirInfo.tables.get(cur.table);
    if (!info || !info.created || info.unknownSchema || info.mayHaveExternalTrigger) return true;
    if (cur.op === "delete" && info.hasDeleteTrigger) return true;
    if (cur.op === "update" && info.hasUpdateTrigger) return true;
    if (cur.op === "insert" && info.hasInsertTrigger) return true;
    if ((cur.op === "update" || cur.op === "insert") && info.hasReplaceConflict) {
      if (cur.table === target) return true;
      const key = `${cur.table}\0delete`;
      if (!visited.has(key)) {
        visited.add(key);
        queue.push({ table: cur.table, op: "delete" });
      }
    }
    const nextEdges: { table: string; op: "delete" | "update" | "insert" }[] =
      cur.op === "delete"
        ? [
            ...(delToDel.get(cur.table) ?? []).map((table) => ({ table, op: "delete" as const })),
            ...(delToUpd.get(cur.table) ?? []).map((table) => ({ table, op: "update" as const })),
          ]
        : cur.op === "update"
          ? (updToUpd.get(cur.table) ?? []).map((table) => ({ table, op: "update" as const }))
          : [];
    for (const next of nextEdges) {
      if (next.table === target) return true;
      const key = `${next.table}\0${next.op}`;
      if (!visited.has(key)) {
        visited.add(key);
        queue.push(next);
      }
    }
  }
  return false;
}

/**
 * A check-then-act gains `unique_constraint` when a UNIQUE or PRIMARY KEY of its own database covers only columns
 * that the SELECT pinned with `=` and the INSERT sets to that same value (`same_value_columns`): the second INSERT of
 * that key then fails instead of booking twice. An INSERT that overwrites or silently skips on conflict gains nothing,
 * and neither does one that names no conflict handling against a constraint with its own ON CONFLICT REPLACE or
 * IGNORE, nor SQL cut at the fact's length cap, whose end is not seen. An INSERT OR IGNORE / DO NOTHING skips a row
 * only when some UNIQUE or PRIMARY KEY makes it conflict: when the migrations read whole show the table's whole
 * history (see migratedSchema) and leave it no constraint that the INSERT supplies, every racer inserts and sees
 * `changes` 1, so the checks that rest on a conflict go. If a surviving INSERT trigger exists (or trigger existence
 * cannot be established), conflict and unique mitigations on INSERT are withheld and the fact is marked `conflict_trigger_unknown`.
 */
function withUniqueMitigation(facts: CodeFact[], schemaOf: (binding: string) => BindingSchema): CodeFact[] {
  const at = (l: { file: string; line: number; column: number }) => `${l.file}:${l.line}:${l.column}`;
  const statements = new Map(facts.flatMap((f) => (f.kind === "d1.statement" ? [[at(f.loc), f] as const] : [])));
  return facts.map((fact) => {
    if (fact.kind !== "d1.check-then-act") return fact;
    const schema = schemaOf(fact.binding);
    // Keep the reason for unread migrations through every path, whatever the write is (decision 22).
    const {
      intervening_update_trigger: hasUpdateBetween,
      intervening_delete_trigger: hasDeleteBetween,
      intervening_insert_trigger: hasInsertBetween,
      intervening_other_deletes: otherDeletes,
      intervening_other_updates: otherUpdates,
      intervening_other_inserts: otherInserts,
      intervening_updated_overlap: updatedOverlap,
      intervening_updated_unknown: updatedUnknown,
      intervening_updated_all_unknown: updatedAllUnknown,
      inserted_fixed_non_null: fixedNonNullCols,
      inserted_known_null: knownNullCols,
      rowid_same_non_null: rowidSameNonNullCols,
      pos_value_count: posValueCount,
      pos_fixed_non_null: posFixedNonNullCols,
      pos_same_non_null: posSameNonNullCols,
      pos_known_null: posKnownNullCols,
      ...baseFact
    } = withUnreadMark(fact, schema.unread);
    let f: D1CheckFact = baseFact;
    const updatedOverlapSet = new Set(updatedOverlap ?? []);
    const updatedUnknownSet = new Set(updatedUnknown ?? []);
    const updatedAllUnknownFlag = Boolean(updatedAllUnknown);
    const dirInfo = schema.tables;
    const tableInfo = dirInfo?.tables.get(sqlLower(f.table));
    const interveningTriggerRisk =
      (Boolean(hasUpdateBetween) && interveningWriteRisk(dirInfo, f.table, f.table, "update")) ||
      (Boolean(hasDeleteBetween) && interveningWriteRisk(dirInfo, f.table, f.table, "delete")) ||
      (Boolean(hasInsertBetween) && interveningWriteRisk(dirInfo, f.table, f.table, "insert")) ||
      (otherDeletes ?? []).some((tbl) => interveningWriteRisk(dirInfo, f.table, tbl, "delete")) ||
      (otherUpdates ?? []).some((tbl) => interveningWriteRisk(dirInfo, f.table, tbl, "update")) ||
      (otherInserts ?? []).some((tbl) => interveningWriteRisk(dirInfo, f.table, tbl, "insert"));
    const check = statements.get(at(f.select_loc));
    const write = statements.get(at(f.write_loc));
    // An UPDATE trigger can restore the guard after changes or RETURNING names a winner. Use the full statement's
    // classification even when its saved SQL is clipped (decision 35).
    if (write?.op === "update" && f.mitigations.length > 0 &&
        (tableInfo?.hasUpdateTrigger || tableInfo?.mayHaveExternalTrigger || dirInfo?.unknownTriggers)) {
      return { ...f, mitigations: [], conflict_trigger_unknown: true as const };
    }
    if (!check || !write || check.sql.length >= SQL_FACT_MAX || write.sql.length >= SQL_FACT_MAX) {
      if (interveningTriggerRisk && f.mitigations.length > 0) {
        const { same_value_columns: _s, non_null_columns: _n, ...stripped } = f;
        return { ...stripped, mitigations: [], intervening_clear_unknown: true as const };
      }
      // As below for a statement short enough to read: a trigger the directory may hold can undo an INSERT's mitigation,
      // and an unread schema (decision 21) may hold a UNIQUE it meets, so neither is established absent.
      // The class of the full statement: its kept text may be cut before the verb.
      const op = write?.op ?? "other";
      const mayInsert = op === "insert" || op === "other";
      if (mayInsert && dirInfo?.unknownTriggers) return { ...f, mitigations: [], conflict_trigger_unknown: true as const };
      const unflagged = f.mitigations.length === 0 && !f.conflict_default_unknown && !f.conflict_trigger_unknown && !f.intervening_clear_unknown;
      if (mayInsert && dirInfo?.unknownSchema && unflagged) return { ...f, conflict_trigger_unknown: true as const };
      return f;
    }
    const shape = classifySql(write.sql);
    const supplied = insertColumns(write.sql);
    const constraints = schema.constraints.filter((c) => sqlLower(c.table) === sqlLower(f.table));
    const triggerRisk = shape.op === "insert" && Boolean(tableInfo?.hasInsertTrigger || dirInfo?.unknownTriggers);
    const externalTriggerRisk = shape.op === "insert" && Boolean(tableInfo?.mayHaveExternalTrigger);
    const schemaRisk = shape.op === "insert" && Boolean(tableInfo?.unknownSchema || dirInfo?.unknownSchema);
    if (triggerRisk) {
      return { ...f, mitigations: [], conflict_trigger_unknown: true as const };
    }
    const rowidPkCol = constraints.find((c) => c.rowidAlias && c.columns.length === 1)?.columns[0] ?? null;
    const isUnshadowedRowid = (col: string) =>
      ROWID_ALIASES.has(col) && tableInfo?.whole === true && !tableInfo.unknownSchema && !tableInfo.withoutRowid && !tableInfo.columns.has(col);
    const maybeUnshadowedRowid = (col: string) =>
      ROWID_ALIASES.has(col) &&
      tableInfo?.withoutRowid !== true &&
      (!(tableInfo?.whole === true && !tableInfo.unknownSchema) || !tableInfo.columns.has(col));
    const unshadowedAliases = [...ROWID_ALIASES].filter(maybeUnshadowedRowid);
    const aliasesOfCol = (col: string): string[] => {
      if (col === rowidPkCol) return [col, ...unshadowedAliases];
      if (maybeUnshadowedRowid(col)) return [...(rowidPkCol ? [rowidPkCol] : []), ...unshadowedAliases];
      return [col];
    };
    const columnUpdated = (col: string): "overlaps" | "unknown" | null => {
      if (updatedAllUnknownFlag) return "unknown";
      const aliases = aliasesOfCol(col);
      if (aliases.some((a) => updatedOverlapSet.has(a))) return "overlaps";
      if (aliases.some((a) => updatedUnknownSet.has(a))) return "unknown";
      return null;
    };
    const constraintUpdated = (c: Constraint): "overlaps" | "unknown" | null => {
      let upd: "overlaps" | "unknown" | null = null;
      for (const col of c.columns) {
        const s = columnUpdated(col);
        if (s === "overlaps") return "overlaps";
        if (s === "unknown") upd = "unknown";
      }
      return upd;
    };
    let conflictClearedUnknown = false;
    const hasKnownSchema = tableInfo?.whole === true && !tableInfo.unknownSchema;
    const rowidMentionCount = Array.isArray(supplied)
      ? supplied.filter((col) => col === rowidPkCol || isUnshadowedRowid(col)).length
      : 0;
    const hasRowidCollision = hasKnownSchema
      ? rowidMentionCount > 1
      : Array.isArray(supplied) && supplied.length > 1 && supplied.some(maybeUnshadowedRowid);
    const collidesWithRowid = (col: string): boolean =>
      hasRowidCollision && (!hasKnownSchema || col === rowidPkCol || isUnshadowedRowid(col));
    if (shape.ignoresDuplicate && !shape.conditional && supplied !== null && (tableInfo?.whole || tableInfo?.unknownSchema || dirInfo?.unknownSchema)) {
      const effectiveSupplied =
        supplied === "all"
          ? "all"
          : rowidPkCol !== null
            ? supplied.map((col) => (isUnshadowedRowid(col) ? rowidPkCol : col))
            : supplied;
      const fixedNonNull = new Set(fixedNonNullCols ?? []);
      const knownNull = new Set(knownNullCols ?? []);
      const rowidSameNonNull = rowidSameNonNullCols ?? [];
      const posFixedNonNull = new Set(posFixedNonNullCols ?? []);
      const posKnownNull = new Set(posKnownNullCols ?? []);
      const posSameNonNull = (posSameNonNullCols ?? []).flatMap((pair) => {
        const eq = pair.lastIndexOf("=");
        if (eq <= 0) return [];
        const idx = Number(pair.slice(eq + 1));
        return Number.isInteger(idx) ? [{ checkCol: pair.slice(0, eq), idx }] : [];
      });
      const confirmedNonNullRowidKey = (rawCol: string) => {
        if (hasRowidCollision) return false;
        if (fixedNonNull.has(rawCol)) return true;
        return rowidSameNonNull.some((pair) => {
          const eq = pair.lastIndexOf("=");
          if (eq <= 0) return false;
          const checkCol = pair.slice(0, eq);
          const writeCol = pair.slice(eq + 1);
          if (writeCol !== rawCol) return false;
          if (checkCol === rawCol) return true;
          return rowidPkCol !== null && (
            (checkCol === rowidPkCol && isUnshadowedRowid(writeCol)) ||
            (writeCol === rowidPkCol && isUnshadowedRowid(checkCol))
          );
        });
      };
      const canConflict = (c: Constraint, mode: "fixed" | "possible") => {
        if (c.rowidAlias) {
          if (hasRowidCollision) return mode === "possible";
          const targetCol = c.columns[0];
          if (!targetCol) return false;
          if (supplied === "all") {
            if (isInsertDefaultValues(write.sql)) return false;
            const cols = tableInfo?.whole === true && !tableInfo.unknownSchema ? tableInfo.insertableColumns : null;
            const pkIdx = cols ? cols.indexOf(targetCol) : -1;
            const aligned = cols !== null && pkIdx >= 0 && posValueCount !== undefined && posValueCount === cols.length;
            if (!aligned) return mode === "possible";
            if (posKnownNull.has(pkIdx)) return false;
            if (posFixedNonNull.has(pkIdx)) return true;
            if (posSameNonNull.some((m) => m.idx === pkIdx && (m.checkCol === targetCol || (targetCol === rowidPkCol && isUnshadowedRowid(m.checkCol))))) {
              return true;
            }
            return mode === "possible";
          }
          const rawCol = supplied.find((col) => col === targetCol || (targetCol === rowidPkCol && isUnshadowedRowid(col)));
          if (rawCol === undefined) return false;
          if (knownNull.has(rawCol)) return false;
          if (confirmedNonNullRowidKey(rawCol)) return true;
          return mode === "possible";
        }
        if (effectiveSupplied === "all") return true;
        return c.columns.every((col) => effectiveSupplied.includes(col) || (mode === "fixed" ? tableInfo?.defaults.get(col) === "fixed" : tableInfo?.defaults.has(col)));
      };
      const implicitRowidCols =
        rowidPkCol === null && tableInfo?.whole === true && !tableInfo.unknownSchema && !tableInfo.withoutRowid && Array.isArray(supplied)
          ? supplied.filter(isUnshadowedRowid)
          : [];
      const hasImplicitRowid = implicitRowidCols.length === 1 && confirmedNonNullRowidKey(implicitRowidCols[0]!);
      const hasPossibleImplicitRowid =
        implicitRowidCols.length > 0 && !(implicitRowidCols.length === 1 && knownNull.has(implicitRowidCols[0]!));
      const implicitUpd: "overlaps" | "unknown" | null = implicitRowidCols.some((col) => columnUpdated(col) === "overlaps")
        ? "overlaps"
        : implicitRowidCols.some((col) => columnUpdated(col) === "unknown")
          ? "unknown"
          : null;
      const hasKnownKey = (hasImplicitRowid && implicitUpd === null) || constraints.some((c) => canConflict(c, "fixed") && constraintUpdated(c) === null);
      if (!hasKnownKey) {
        const hasUpdatedUnknownKey =
          ((hasImplicitRowid || hasPossibleImplicitRowid) && implicitUpd === "unknown") ||
          constraints.some((c) => (canConflict(c, "fixed") || canConflict(c, "possible")) && constraintUpdated(c) === "unknown");
        const hasPossibleKey =
          (hasPossibleImplicitRowid && implicitUpd === null) || constraints.some((c) => canConflict(c, "possible") && constraintUpdated(c) === null);
        const hasUpdatedOverlapKey =
          ((hasImplicitRowid || hasPossibleImplicitRowid) && implicitUpd === "overlaps") ||
          constraints.some((c) => (canConflict(c, "fixed") || canConflict(c, "possible")) && constraintUpdated(c) === "overlaps");
        const mitigations = f.mitigations.filter((m) => m !== "checks_changes" && m !== "returning" && m !== "on_conflict");
        const lostCheck = mitigations.length < f.mitigations.length;
        if (hasUpdatedUnknownKey && lostCheck) conflictClearedUnknown = true;
        f = {
          ...f,
          mitigations,
          ...(hasUpdatedUnknownKey && lostCheck
            ? { intervening_clear_unknown: true as const }
            : hasPossibleKey && lostCheck
              ? { conflict_default_unknown: true as const }
              : !hasUpdatedOverlapKey && (tableInfo?.unknownSchema || dirInfo?.unknownSchema) && lostCheck
                ? { conflict_trigger_unknown: true as const }
                : {}),
        };
      }
    }
    const runChecksConflict =
      f.mitigations.includes("checks_changes") ||
      f.mitigations.includes("on_conflict") ||
      f.mitigations.includes("returning");
    if (hasRowidCollision && (f.same_value_columns?.some(collidesWithRowid) || f.non_null_columns?.some(collidesWithRowid))) {
      const nextSame = (f.same_value_columns ?? []).filter((col) => !collidesWithRowid(col));
      const nextNonNull = (f.non_null_columns ?? []).filter((col) => !collidesWithRowid(col));
      const { same_value_columns: _s, non_null_columns: _n, ...rest } = f;
      f = {
        ...rest,
        ...(nextSame.length > 0 ? { same_value_columns: nextSame } : {}),
        ...(nextNonNull.length > 0 ? { non_null_columns: nextNonNull } : {}),
      };
    }
    const same = f.same_value_columns ?? [];
    const nonNull = f.non_null_columns ?? [];
    const fails = (c: Constraint) => !c.ownConflict || ownsConflict(write.sql, c.columns);
    const nonNullEnough = (c: Constraint) => {
      if (c.allNotNull) return true;
      const schemaNotNull = new Set(c.notNullColumns ?? []);
      return c.columns.length > 0 && c.columns.every((col) => schemaNotNull.has(col) || nonNull.includes(col));
    };
    const canAddUnique = !externalTriggerRisk && !(shape.onConflict && !(shape.ignoresDuplicate && runChecksConflict));
    const uniqueMatches = canAddUnique ? constraints.filter((c) => fails(c) && nonNullEnough(c) && c.columns.every((col) => same.includes(col))) : [];
    const wouldHaveUnique = uniqueMatches.some((c) => constraintUpdated(c) === null);
    const unknownUpdatedUnique = !wouldHaveUnique && uniqueMatches.some((c) => constraintUpdated(c) === "unknown");
    if (interveningTriggerRisk) {
      const hadMitigation = f.mitigations.length > 0 || wouldHaveUnique || unknownUpdatedUnique || schemaRisk || externalTriggerRisk;
      const { same_value_columns: _s, non_null_columns: _n, intervening_clear_unknown: _u, ...stripped } = f;
      f = hadMitigation ? { ...stripped, mitigations: [], intervening_clear_unknown: true as const } : { ...stripped, mitigations: [] };
      return (schemaRisk || externalTriggerRisk) && f.mitigations.length === 0 && !f.conflict_default_unknown && !f.intervening_clear_unknown
        ? { ...f, conflict_trigger_unknown: true as const }
        : f;
    }
    if (canAddUnique) {
      if (f.intervening_clear_unknown || unknownUpdatedUnique) {
        if (same.length > 0 || unknownUpdatedUnique) {
          const { same_value_columns: _s, non_null_columns: _n, intervening_clear_unknown: _u, ...stripped } = f;
          f = conflictClearedUnknown || unknownUpdatedUnique || wouldHaveUnique || schemaRisk || externalTriggerRisk
            ? { ...stripped, intervening_clear_unknown: true as const }
            : stripped;
        }
      } else if (wouldHaveUnique) {
        const kept = f.mitigations;
        f = { ...f, mitigations: D1Mitigation.options.filter((m) => m === "unique_constraint" || kept.includes(m)) };
      }
    } else if (f.intervening_clear_unknown && f.same_value_columns) {
      const { same_value_columns: _s, non_null_columns: _n, ...stripped } = f;
      f = stripped;
    }
    if ((schemaRisk || externalTriggerRisk) && f.mitigations.length === 0 && !f.conflict_default_unknown && !f.intervening_clear_unknown) {
      f = { ...f, conflict_trigger_unknown: true as const };
    }
    return f;
  });
}

const MAX_EXPORT_RESOLVE_STEPS = 50_000;

/**
 * Attach `exported_names` (for top-level `config.main`) and `exported_by` (for all resolved Worker entrypoints,
 * including `env.<name>.main`) to each `do.class` fact that is exported by those entrypoints.
 */
function withEntryExports(
  facts: CodeFact[],
  topEntry: string | null,
  entries: readonly string[],
  parsed: ParsedFile[],
  resolvedImports: Map<string, Map<string, string>>,
  notExamined: NotExamined,
  declaredDoClassesByEntry: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>,
  unresolvedReexports: UnresolvedReexport[],
): CodeFact[] {
  if (entries.length === 0) return facts;
  const hasDoClasses = facts.some((f) => f.kind === "do.class");
  const noDeclaredClasses: ReadonlyMap<string, readonly string[]> = new Map();
  const entryData = entries.map((rawEntry) => {
    const normEntry = posix.normalize(rawEntry);
    const declared = declaredDoClassesByEntry.get(normEntry) ?? noDeclaredClasses;
    return { normEntry, declared, byOrigin: new Map<string, Set<string>>() };
  });
  if (!hasDoClasses && entryData.every((e) => e.declared.size === 0)) return facts;

  type ResolvedExport = { file: string; local: string } | "opaque" | "ambiguous" | null;
  const byPath = new Map(parsed.filter((p) => p.ok).map((p) => [p.path, p]));
  type NamedExportEntry = NonNullable<ParsedFile["exports"]>["named"][number];
  const namedExportsByFile = new Map<string, Map<string, NamedExportEntry>>();
  for (const [filePath, parsed] of byPath) {
    if (!parsed.exports) continue;
    const byName = new Map<string, NamedExportEntry>();
    for (const entry of parsed.exports.named) {
      if (!byName.has(entry.exported)) byName.set(entry.exported, entry);
    }
    namedExportsByFile.set(filePath, byName);
  }
  const notedUnresolved = new Set<string>();
  const noteUnresolved = (filePath: string, spec: string) => {
    const item = `${filePath}: ${spec}`;
    if (notedUnresolved.has(item)) return;
    notedUnresolved.add(item);
    notExamined.push({ item, reason: "other" });
  };
  const notedReexports = new Set<string>();
  const noteUnresolvedReexport = (entryPath: string, filePath: string, line: number | null, spec: string) => {
    noteUnresolved(filePath, line !== null ? `unresolved re-export (line ${line})` : "unresolved re-export");
    const key = `${entryPath}\0${filePath}\0${line ?? ""}\0${spec}`;
    if (notedReexports.has(key)) return;
    notedReexports.add(key);
    unresolvedReexports.push({ entry: entryPath, file: filePath, line, specifier: spec });
  };
  type BindingLeaf = { file: string; binding: string; local: string | null; valueFrom?: string; valueLocal?: string; valueLine?: number };
  type ResolvedBinding = BindingLeaf | "opaque" | "ambiguous" | null;
  let totalSteps = 0;
  let capReached = false;
  const resolveBinding = (entryFile: string, startFile: string, startName: string, recordNotes: boolean): ResolvedBinding => {
    const visited = new Set<string>();
    const queue: [string, string][] = [[startFile, startName]];
    let leaf: ResolvedBinding = null;
    let unresolvedStar = false;
    let head = 0;
    while (head < queue.length) {
      if (++totalSteps > MAX_EXPORT_RESOLVE_STEPS) {
        capReached = true;
        return "opaque";
      }
      const [filePath, expName] = queue[head++]!;
      const key = `${filePath}\0${expName}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const p = byPath.get(filePath);
      if (!p?.exports) continue;
      const addLeaf = (r: ResolvedBinding) => {
        if (r === null || leaf === "ambiguous") return;
        if (r === "ambiguous") leaf = "ambiguous";
        else if (leaf === null) leaf = r;
        else if (leaf === "opaque" || r === "opaque" || leaf.file !== r.file || leaf.binding !== r.binding) leaf = "ambiguous";
      };
      const direct = namedExportsByFile.get(filePath)?.get(expName);
      if (direct) {
        if (direct.from === null) {
          if (direct.local === null) addLeaf("opaque");
          else addLeaf({ file: filePath, binding: direct.binding ?? direct.local, local: direct.local });
          continue;
        }
        if (direct.binding !== undefined) {
          addLeaf({
            file: filePath,
            binding: direct.binding,
            local: null,
            valueFrom: direct.from,
            ...(direct.local !== null ? { valueLocal: direct.local } : {}),
            ...(direct.line !== undefined ? { valueLine: direct.line } : {}),
          });
          continue;
        }
        if (direct.local === null) {
          addLeaf("opaque");
          continue;
        }
        const target = resolvedImports.get(filePath)?.get(direct.from);
        if (!target || !byPath.get(target)?.exports) {
          if (recordNotes) noteUnresolvedReexport(entryFile, filePath, direct.line ?? null, direct.from);
          addLeaf("opaque");
          continue;
        }
        queue.push([target, direct.local]);
        continue;
      }
      if (expName === "default") continue;
      for (const [idx, spec] of p.exports.star.entries()) {
        const target = resolvedImports.get(filePath)?.get(spec);
        if (!target || !byPath.get(target)?.exports) {
          if (recordNotes) noteUnresolvedReexport(entryFile, filePath, p.exports.starLines?.[idx] ?? null, spec);
          unresolvedStar = true;
          continue;
        }
        queue.push([target, expName]);
      }
    }
    if (unresolvedStar && leaf !== null) return "ambiguous";
    return leaf;
  };
  const resolveExport = (startFile: string, startName: string, recordNotes: boolean): ResolvedExport => {
    let cur = resolveBinding(startFile, startFile, startName, recordNotes);
    const seenBindings = new Set<string>();
    while (cur && cur !== "opaque" && cur !== "ambiguous" && cur.valueFrom !== undefined) {
      const bKey = `${cur.file}\0${cur.binding}`;
      if (seenBindings.has(bKey)) return "opaque";
      seenBindings.add(bKey);
      const target = resolvedImports.get(cur.file)?.get(cur.valueFrom);
      if (!target || !byPath.get(target)?.exports || !cur.valueLocal) {
        if (recordNotes) noteUnresolvedReexport(startFile, cur.file, cur.valueLine ?? null, cur.valueFrom);
        return "opaque";
      }
      cur = resolveBinding(startFile, target, cur.valueLocal, recordNotes);
    }
    if (!cur || cur === "opaque" || cur === "ambiguous") return cur;
    return cur.local === null ? "opaque" : { file: cur.file, local: cur.local };
  };

  for (const { normEntry, declared, byOrigin } of entryData) {
    for (const [expName, bindingPaths] of declared) {
      const origin = resolveExport(normEntry, expName, true);
      if (capReached) {
        noteUnresolved(normEntry, "export graph cap reached");
        break;
      }
      if (origin === "opaque" || origin === "ambiguous") {
        for (const bindingPath of bindingPaths) noteUnresolved(normEntry, `${bindingPath} (${origin} export)`);
        continue;
      }
      if (!origin) continue;
      const key = `${origin.file}\0${origin.local}`;
      (byOrigin.get(key) ?? byOrigin.set(key, new Set()).get(key)!).add(expName);
    }
  }
  if (hasDoClasses && !capReached) {
    const doLocalsByFile = new Map<string, Set<string>>();
    for (const [filePath, p] of byPath) {
      if (p.exports?.classBindings?.length) doLocalsByFile.set(filePath, new Set(p.exports.classBindings.map((b) => b.local)));
    }
    for (const f of facts) {
      if (f.kind !== "do.class" || byPath.get(f.loc.file)?.exports?.classBindings !== undefined) continue;
      const locals = doLocalsByFile.get(f.loc.file) ?? doLocalsByFile.set(f.loc.file, new Set()).get(f.loc.file)!;
      locals.add(f.class_name);
    }

    const candidatesByFile = new Map<string, readonly string[]>();
    const potentialDoExportNames = (filePath: string): readonly string[] => {
      const cached = candidatesByFile.get(filePath);
      if (cached !== undefined) return cached;
      const locals = doLocalsByFile.get(filePath);
      const names: string[] = [];
      for (const e of byPath.get(filePath)?.exports?.named ?? []) {
        if (e.exported !== "default" && (e.from !== null || (e.local !== null && locals?.has(e.local)))) names.push(e.exported);
      }
      candidatesByFile.set(filePath, names);
      return names;
    };

    let candidateSteps = 0;
    for (const { normEntry, declared, byOrigin } of entryData) {
      const starQueue = [normEntry];
      const visitedStar = new Set<string>();
      const seenNames = new Set<string>();
      while (starQueue.length > 0) {
        const filePath = starQueue.pop()!;
        if (visitedStar.has(filePath)) continue;
        visitedStar.add(filePath);
        const ex = byPath.get(filePath)?.exports;
        if (!ex) continue;
        for (const expName of potentialDoExportNames(filePath)) {
          if (++candidateSteps > MAX_EXPORT_RESOLVE_STEPS) {
            capReached = true;
            break;
          }
          if (declared.has(expName) || seenNames.has(expName)) continue;
          seenNames.add(expName);
          const origin = resolveExport(normEntry, expName, false);
          if (capReached) break;
          if (!origin || origin === "opaque" || origin === "ambiguous") continue;
          const key = `${origin.file}\0${origin.local}`;
          (byOrigin.get(key) ?? byOrigin.set(key, new Set()).get(key)!).add(expName);
        }
        if (capReached) break;
        for (const spec of ex.star) {
          const target = resolvedImports.get(filePath)?.get(spec);
          if (target && byPath.get(target)?.exports && !visitedStar.has(target)) starQueue.push(target);
        }
      }
      if (capReached) {
        noteUnresolved(normEntry, "export graph cap reached");
        break;
      }
    }
  }

  const entryOrigins = new Map<string, Map<string, Set<string>>>();
  for (const { normEntry, byOrigin } of entryData) {
    entryOrigins.set(normEntry, byOrigin);
  }

  const classLocals = new Map<string, string[]>();
  for (const p of byPath.values()) {
    for (const b of p.exports?.classBindings ?? []) {
      const key = `${p.path}\0${b.line}\0${b.column}`;
      (classLocals.get(key) ?? classLocals.set(key, []).get(key)!).push(b.local);
    }
  }
  const normTop = topEntry !== null ? posix.normalize(topEntry) : null;
  return facts.map((f) => {
    if (f.kind !== "do.class") return f;
    const p = byPath.get(f.loc.file);
    const locals = p?.exports?.classBindings !== undefined
      ? (classLocals.get(`${f.loc.file}\0${f.loc.line}\0${f.loc.column}`) ?? [])
      : [f.class_name];
    const exportedBy: Record<string, string[]> = {};
    for (const [entryPath, byOrigin] of entryOrigins) {
      const names = new Set<string>();
      for (const local of locals) {
        for (const n of byOrigin.get(`${f.loc.file}\0${local}`) ?? []) names.add(n);
      }
      if (names.size > 0) exportedBy[entryPath] = [...names].sort(byText);
    }
    const topNames = normTop !== null ? exportedBy[normTop] : undefined;
    const hasAnyBy = Object.keys(exportedBy).length > 0;
    if (!topNames && !hasAnyBy) return f;
    return {
      ...f,
      ...(topNames ? { exported_names: topNames } : {}),
      ...(hasAnyBy ? { exported_by: exportedBy } : {}),
    };
  });
}

/** Resolves an environment's effective `main`: a literal `env.main` retained after a spread still wins over `*`. */
export function resolveEnvMain(config: ProjectConfig, env: EnvConfig): { rawMain: string | null; mainUnresolved: boolean } {
  const unreadMain = env.unresolved.some((u) => u.key === "*" || u.key === "main");
  if (typeof env.main === "string") return { rawMain: env.main, mainUnresolved: false };
  if (env.main === null) return { rawMain: null, mainUnresolved: unreadMain };
  return unreadMain ? { rawMain: null, mainUnresolved: true } : { rawMain: config.main, mainUnresolved: false };
}

// Moved to core/home-path.ts, where the config reader's home-path check uses it too; kept here for the importers.
export { resolveConfigPath };

/** Normalized repo-relative Worker entrypoints resolved from top-level and environment `main` fields. */
export function configEntrypoints(config: ProjectConfig | null): string[] {
  if (!config) return [];
  const configDir = posix.dirname(config.file);
  return [
    ...new Set([resolveConfigPath(configDir, config.main), ...config.environments.map((e) => resolveConfigPath(configDir, e.main))].filter((x): x is string => x !== null)),
  ];
}

/** Store entrypoint reachability once per file and share equal sets of entrypoint groups. */
async function withEntryUses(
  facts: readonly CodeFact[],
  envEntries: readonly { envIndex: number; entryPath: string }[],
  examinedPaths: ReadonlySet<string>,
  resolvedImports: Map<string, Map<string, string>>,
  typeImports: ResolvedTypeImports,
  modeForEnv: (envIndex: number, fromFile: string) => Promise<TypeImportModes>,
  includeEmpty = false,
  tsGroupKey?: (envIndex: number) => string,
): Promise<CodeSnapshot["entry_reachability"]> {
  if (envEntries.length === 0 && !includeEmpty) return undefined;
  const groups: NonNullable<CodeSnapshot["entry_reachability"]>["groups"] = [];
  const groupByKey = new Map<string, number>();
  for (const { envIndex, entryPath } of envEntries) {
    const normEntry = posix.normalize(entryPath);
    if (!examinedPaths.has(normEntry)) continue;
    const key = typeImports.size === 0 ? normEntry : `${normEntry}\0${tsGroupKey ? tsGroupKey(envIndex) : envIndex}`;
    const existing = groupByKey.get(key);
    if (existing === undefined) {
      groupByKey.set(key, groups.length);
      groups.push({ entry: normEntry, envs: [envIndex] });
    } else {
      groups[existing]!.envs.push(envIndex);
    }
  }
  const definiteGroupsByFile = new Map<string, Set<number>>();
  const possibleGroupsByFile = new Map<string, Set<number>>();
  const traverse = async (
    groupId: number,
    repEnvIndex: number,
    entryPath: string,
    includeUnknown: boolean,
    outGroups: Map<string, Set<number>>,
  ) => {
    const queue = [entryPath];
    const visited = new Set<string>();
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (visited.has(file)) continue;
      visited.add(file);
      (outGroups.get(file) ?? outGroups.set(file, new Set()).get(file)!).add(groupId);
      for (const next of resolvedImports.get(file)?.values() ?? []) {
        if (!visited.has(next)) queue.push(next);
      }
      const typeTargets = typeImports.get(file);
      if (!typeTargets) continue;
      const modes = await modeForEnv(repEnvIndex, file);
      for (const [kind, targets] of typeTargets) {
        if (modes[kind] === "erase" || (!includeUnknown && modes[kind] !== "preserve")) continue;
        for (const next of targets.values()) {
          if (!visited.has(next)) queue.push(next);
        }
      }
    }
  };
  for (const [groupId, g] of groups.entries()) {
    await traverse(groupId, g.envs[0]!, g.entry, false, definiteGroupsByFile);
    if (typeImports.size > 0) await traverse(groupId, g.envs[0]!, g.entry, true, possibleGroupsByFile);
  }
  const sets: number[][] = [];
  const setIds = new Map<string, number>();
  const internSet = (groupIds: Iterable<number>): number => {
    const ids = [...groupIds].sort((a, b) => a - b);
    const key = ids.join(",");
    const existing = setIds.get(key);
    if (existing !== undefined) return existing;
    const id = sets.length;
    sets.push(ids);
    setIds.set(key, id);
    return id;
  };
  if (groups.length === 0) internSet([]);
  const factFiles = new Set<string>();
  for (const f of facts) {
    if (f.kind === "env.use" || f.kind === "kv.flag-read") factFiles.add(f.loc.file);
  }
  const files = Object.fromEntries([...factFiles].sort(byText).map((file) => {
    const definite = definiteGroupsByFile.get(file);
    const possibleOnly = [...(possibleGroupsByFile.get(file) ?? [])].filter((id) => !definite?.has(id));
    return [file, {
      groups: internSet(definite ?? []),
      ...(possibleOnly.length > 0 ? { possible_groups: internSet(possibleOnly) } : {}),
    }];
  }));
  return { groups, sets, files };
}

type ReachabilityIndex = {
  entriesOfSet(setId: number): readonly string[];
  envsOfSet(setId: number): readonly number[];
  envSetOfSet(setId: number): ReadonlySet<number>;
};
const reachabilityIndexes = new WeakMap<CodeSnapshot, ReachabilityIndex>();

/** Expand each interned set at most once per snapshot. */
export function reachabilityIndex(code: CodeSnapshot): ReachabilityIndex {
  const cached = reachabilityIndexes.get(code);
  if (cached) return cached;
  const table = code.entry_reachability;
  const expanded = new Map<number, { entries: string[]; envs: number[]; envSet: ReadonlySet<number> }>();
  const expand = (setId: number) => {
    const cachedSet = expanded.get(setId);
    if (cachedSet) return cachedSet;
    const entries = new Set<string>();
    const envSet = new Set<number>();
    for (const groupId of table?.sets[setId] ?? []) {
      const group = table?.groups[groupId];
      if (!group) continue;
      entries.add(group.entry);
      for (const env of group.envs) envSet.add(env);
    }
    const set = { entries: [...entries].sort(byText), envs: [...envSet].sort((a, b) => a - b), envSet };
    expanded.set(setId, set);
    return set;
  };
  const index: ReachabilityIndex = {
    entriesOfSet: (setId) => expand(setId).entries,
    envsOfSet: (setId) => expand(setId).envs,
    envSetOfSet: (setId) => expand(setId).envSet,
  };
  reachabilityIndexes.set(code, index);
  return index;
}

type ReachableFact = Extract<CodeFact, { kind: "env.use" | "kv.flag-read" }>;

export function hasInlineReachability(fact: ReachableFact): boolean {
  return fact.used_by !== undefined || fact.used_by_envs !== undefined ||
    (fact.kind === "env.use" && (fact.possible_used_by !== undefined || fact.possible_used_by_envs !== undefined));
}

/** Read a fact's reachability from the snapshot, honoring inline data in older or synthetic facts. */
export function factReachability(code: CodeSnapshot, fact: ReachableFact) {
  const inline = hasInlineReachability(fact);
  const file = inline ? undefined : code.entry_reachability?.files[fact.loc.file];
  if (!file) {
    return {
      hasReachability: inline,
      hasEnvReachability: fact.used_by_envs !== undefined || (fact.kind === "env.use" && fact.possible_used_by_envs !== undefined),
      usedBy: fact.used_by ?? [],
      usedByEnvs: fact.used_by_envs ?? [],
      possibleUsedBy: fact.kind === "env.use" ? fact.possible_used_by : undefined,
      possibleUsedByEnvs: fact.kind === "env.use" ? fact.possible_used_by_envs : undefined,
    };
  }
  const index = reachabilityIndex(code);
  const usedBy = index.entriesOfSet(file.groups);
  const usedByEnvs = index.envsOfSet(file.groups);
  // Separate environments can share an entry. An entry already known to reach this file is definite.
  const possibleSet = fact.kind === "env.use" ? file.possible_groups : undefined;
  const possibleUsedBy = possibleSet === undefined ? [] : index.entriesOfSet(possibleSet).filter((entry) => !usedBy.includes(entry));
  const definiteEnvs = index.envSetOfSet(file.groups);
  const possibleUsedByEnvs = possibleSet === undefined ? [] : index.envsOfSet(possibleSet).filter((env) => !definiteEnvs.has(env));
  return {
    hasReachability: true,
    hasEnvReachability: true,
    usedBy,
    usedByEnvs,
    possibleUsedBy: possibleUsedBy.length > 0 ? possibleUsedBy : undefined,
    possibleUsedByEnvs: possibleUsedByEnvs.length > 0 ? possibleUsedByEnvs : undefined,
  };
}

/** Facts from the Worker's code, read statically and never run (spec §8.1). The digest covers content only. */
export async function buildCodeSnapshot(repo: string, settings: ProjectSettings, now: string): Promise<CodeSnapshot> {
  const probedDirs = new Set<string>();
  const loaded = await loadProjectConfig(repo, settings, probedDirs);
  const config = loaded.config;
  const notExamined: NotExamined = [...loaded.notExamined];
  const files: { path: string; digest: Digest }[] = loaded.file ? [loaded.file] : [];
  // Wrangler resolves `main` and `migrations_dir` against the config file's directory.
  const configDir = config ? posix.dirname(config.file) : ".";
  recordProbedDir(probedDirs, configDir);
  const resolveEntry = (m: string | null | undefined) => resolveConfigPath(configDir, m);
  const topEntry = resolveEntry(config?.main);
  const allEntries = configEntrypoints(config);
  const hasUnresolvedMain = config !== null && config.environments.some((env) => resolveEnvMain(config, env).mainUnresolved);
  const envEntries: { envIndex: number; entryPath: string }[] = [];
  const entryEnvs = new Map<string, number[]>();
  const entryLabels = new Map<string, { label: string; raw: string | null }[]>();
  const seenEntryGroups = new Set<string>();
  const seenEntryLabels = new Set<string>();
  const tsGroupKey = (envIndex: number): string => {
    const ts = loaded.tsconfigByEnv?.[envIndex];
    if (!ts || (!ts.unresolved && ts.path === null)) return "dir";
    if (ts.unresolved) return `unresolved:${envIndex === 0 && ts.env === "default" ? "default" : envIndex}`;
    return `path:${ts.path}`;
  };
  for (const [envIndex, env] of (config?.environments ?? []).entries()) {
    const { rawMain, mainUnresolved } = resolveEnvMain(config!, env);
    if (mainUnresolved) continue;
    const entryPath = resolveEntry(rawMain);
    if (entryPath === null) continue;
    const normEntry = posix.normalize(entryPath);
    const isTopLevel = envIndex === 0 && env.name === "default";
    const isOwnMain = !isTopLevel && typeof env.main === "string" && env.main_inherited !== true;
    const label = `${config!.file}#${isOwnMain ? `environments[${envIndex}].main` : "main"}`;
    const lKey = `${normEntry}\0${label}\0${rawMain!}`;
    if (!seenEntryLabels.has(lKey)) {
      seenEntryLabels.add(lKey);
      // The raw text is shown only when it spells no home path (./Users/a/../../src/x.ts is read, never shown).
      (entryLabels.get(normEntry) ?? entryLabels.set(normEntry, []).get(normEntry)!).push({ label, raw: showsHomePath(rawMain!, configDir) ? null : rawMain! });
    }
    envEntries.push({ envIndex, entryPath });
    const gKey = `${entryPath}\0${tsGroupKey(envIndex)}`;
    if (!seenEntryGroups.has(gKey)) {
      seenEntryGroups.add(gKey);
      (entryEnvs.get(entryPath) ?? entryEnvs.set(entryPath, []).get(entryPath)!).push(envIndex);
    }
  }
  const tsconfigResolver = createInlineTypeResolver(repo, configDir, loaded.tsconfigByEnv, config?.file, probedDirs);
  const walked = await walkSources(
    repo,
    allEntries.length > 0 ? allEntries : null,
    WALK_LIMITS,
    bindingKinds(config),
    (file, envIndex) => (envIndex !== undefined ? tsconfigResolver.modeForEnv(envIndex, file) : tsconfigResolver.modeFor(file)),
    entryEnvs.size > 0 ? entryEnvs : undefined,
    entryLabels.size > 0 ? entryLabels : undefined,
    probedDirs,
  );
  const unparsed = new Set<string>();
  for (const f of tsconfigResolver.readFiles()) {
    if (RelPath.safeParse(f.path).success && f.path.length <= 300) {
      files.push({ path: f.path, digest: f.digest });
      if (!f.parsed) unparsed.add(f.path);
    } else {
      notExamined.push({ item: "tsconfig", reason: "other" });
    }
  }
  notExamined.push(...tsconfigResolver.notExamined());
  notExamined.push(...walked.notExamined);
  if (config !== null && hasUnresolvedMain) {
    notExamined.push({ item: `${config.file}: unresolved main entrypoint`, reason: "other" });
  }

  const declared = new Set(bindingsOf(config).flatMap((b) => (b.name === null ? [] : [b.name])));
  const secrets = new Map<string, string>();
  for (const name of config?.environments.flatMap((e) => e.secrets_required) ?? []) if (!secrets.has(name)) secrets.set(name, config!.file);
  let facts: CodeFact[] = [];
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
  for (const s of await collectSecretNames(repo, declared, configDir, notExamined, secretFiles, probedDirs)) if (!secrets.has(s.name)) secrets.set(s.name, s.source);
  for (const f of secretFiles) {
    files.push({ path: f.path, digest: f.digest });
    if (!f.parsed) unparsed.add(f.path);
  }
  const migrations = await readMigrations(repo, config, configDir, notExamined, probedDirs);
  files.push(...migrations.files);
  const declaredDoClassesByEntry = new Map<string, Map<string, string[]>>();
  for (const [envIndex, env] of (config?.environments ?? []).entries()) {
    const { rawMain } = resolveEnvMain(config!, env);
    const entryPath = resolveEntry(rawMain);
    if (entryPath === null) continue;
    const isTopLevel = envIndex === 0 && env.name === "default";
    const envPrefix = isTopLevel ? "" : `environments[${envIndex}].`;
    let doIdx = 0;
    for (const b of env.bindings) {
      if (b.type !== "durable_object") continue;
      const doNorm = doIdx++;
      if (b.script_name !== null) continue;
      const rawIndex = b.raw_index ?? doNorm;
      const bindingPath = `${envPrefix}durable_objects.bindings[${rawIndex}]`;
      const byClass = declaredDoClassesByEntry.get(entryPath) ?? declaredDoClassesByEntry.set(entryPath, new Map()).get(entryPath)!;
      (byClass.get(b.class_name) ?? byClass.set(b.class_name, []).get(b.class_name)!).push(bindingPath);
    }
  }
  const unresolvedReexports: UnresolvedReexport[] = [];
  const examinedPaths = new Set(walked.parsed.filter((p) => p.ok).map((p) => p.path));
  const entryReachability = await withEntryUses(facts, envEntries, examinedPaths, walked.resolvedImports, walked.typeImports, tsconfigResolver.modeForEnv, hasUnresolvedMain, tsGroupKey);
  facts = withEntryExports(facts, topEntry, allEntries, walked.parsed, walked.resolvedImports, notExamined, declaredDoClassesByEntry, unresolvedReexports);
  facts = withUniqueMitigation(facts, migrations.schemaOf);

  // Sorted and free of time and temp paths, so equal trees give equal digests and results are reused. A `main`
  // that names a declaration file is read twice; it is listed once.
  const read = [...new Map(files.map((f) => [f.path, f])).values()].sort((a, b) => byText(a.path, b.path));
  const skipped = notExamined.map((n) => ({ item: shownScopeItem(n.item), reason: n.reason }));
  const scope = {
    examined: read.flatMap((f) => (unparsed.has(f.path) ? [] : [f.path])),
    not_examined: [...new Map(skipped.map((n) => [`${n.item}\0${n.reason}`, n])).values()].sort((a, b) => byText(`${a.item}\0${a.reason}`, `${b.item}\0${b.reason}`)),
  };
  const sortedReexports = [...unresolvedReexports].sort((a, b) =>
    byText(`${a.entry}\0${a.file}\0${a.line ?? ""}\0${a.specifier}`, `${b.entry}\0${b.file}\0${b.line ?? ""}\0${b.specifier}`),
  );
  const body = {
    files: read,
    config,
    facts: facts.sort((a, b) => byText(a.key, b.key)),
    ...(entryReachability ? { entry_reachability: entryReachability } : {}),
    secret_names: [...secrets].map(([name, source]) => ({ name, source })).sort((a, b) => byText(a.name, b.name)),
    unique_constraints: migrations.constraints,
    ...(sortedReexports.length > 0
      ? { unresolved_reexports: sortedReexports.map(({ entry, file, line }) => ({ entry, file, line })) }
      : {}),
    scope,
  };
  const d = digest(body);
  const snapshot = CodeSnapshot.parse({ kind: "CodeSnapshot", id: makeId("SNAP", "code", d), taken_at: now, git_head: null, ...body, digest: d });
  const mergedUntrusted = [...tsconfigResolver.untrusted(), ...walked.untrusted, ...migrations.untrusted];
  if (mergedUntrusted.length > 0) {
    const seenU = new Set<string>();
    const deduped = mergedUntrusted.filter((u) => {
      const k = `${u.source}\0${u.provenance}\0${u.text}`;
      if (seenU.has(k)) return false;
      seenU.add(k);
      return true;
    });
    snapshotUntrusted.set(snapshot, deduped);
  }
  if (sortedReexports.length > 0) snapshotReexports.set(snapshot, sortedReexports);
  snapshotProbedDirs.set(snapshot, [...probedDirs].sort(byText));
  return snapshot;
}
