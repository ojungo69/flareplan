import * as z from "zod";
import { ScannedCodeKey, Digest, IsoDateTime, Loc, RelPath, Scope, SnapId } from "./common.ts";
import { ProjectConfig } from "./config.ts";

export const SideEffect = z.enum(["external_fetch", "d1_write", "kv_write", "queue_send", "r2_write", "do_call"]);
export type SideEffect = z.infer<typeof SideEffect>;
export const DedupSignal = z.enum(["dedup_key_before_effect", "on_conflict", "idempotency_header", "message_id_check"]);
export type DedupSignal = z.infer<typeof DedupSignal>;
export const D1Mitigation = z.enum(["conditional_where", "checks_changes", "returning", "unique_constraint", "on_conflict"]);
export type D1Mitigation = z.infer<typeof D1Mitigation>;
/**
 * Why a D1 binding's migrations were not read, and where (decision 22): a d1_databases the config reader could not read
 * whole, a migrations_pattern, a migrations_dir of "" (decision 21), a configured directory that is missing, a directory
 * read in part, or environments whose directories differ.
 */
export const MigrationsUnread = z.object({
  cause: z.enum(["config_hidden", "environments_unread", "pattern", "path_unread", "dir_missing", "dir_partial", "dirs_differ"]),
  env_index: z.int().min(0),
  config_path: z.string(),
});
export type MigrationsUnread = z.infer<typeof MigrationsUnread>;

/** Facts the static scanner extracts. `key` is stable across line moves (spec §6.4). */
export const CodeFact = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("env.use"),
    key: ScannedCodeKey,
    binding: z.string(),
    fn: z.string(),
    used_by: z.array(z.string()).optional(),
    possible_used_by: z.array(z.string()).optional(),
    used_by_envs: z.array(z.int().min(0)).optional(),
    possible_used_by_envs: z.array(z.int().min(0)).optional(),
    loc: Loc,
  }),
  z.object({
    kind: z.literal("kv.op"),
    key: ScannedCodeKey,
    binding: z.string(),
    op: z.enum(["get", "put", "delete", "list", "getWithMetadata"]),
    key_expr: z.string().max(200),
    fn: z.string(),
    loc: Loc,
  }),
  z.object({
    kind: z.literal("kv.read-then-write"),
    key: ScannedCodeKey,
    binding: z.string(),
    key_expr: z.string(),
    fn: z.string(),
    get_loc: Loc,
    put_loc: Loc,
  }),
  z.object({
    kind: z.literal("kv.flag-read"),
    key: ScannedCodeKey,
    binding: z.string(),
    key_expr: z.string(),
    fn: z.string(),
    // Application cache duration in milliseconds.
    cache_ms_var: z.string().nullable(),
    // Conjunctive application cache duration vars (when multiple vars bound the same cache guard).
    cache_ms_vars: z.array(z.string()).optional(),
    // Shortest static numeric application cache bound in milliseconds, if any comparison supplies one.
    cache_ms_max_ms: z.number().nonnegative().optional(),
    // Sliding-window vars that must be positive (> 0) for cache hits to sustain retention.
    cache_ms_nonzero_vars: z.array(z.string()).optional(),
    // The KV cacheTtl variable, supplied in seconds or converted from milliseconds by the read.
    cache_ttl_var: z.string().optional(),
    cache_ttl_ms_var: z.string().optional(),
    cache_ttl_seconds: z.number().nonnegative().nullable().optional(),
    used_by: z.array(z.string()).optional(),
    used_by_envs: z.array(z.int().min(0)).optional(),
    loc: Loc,
  }),
  z.object({
    kind: z.literal("queue.consumer"),
    key: ScannedCodeKey,
    fn: z.string(),
    side_effects: z.array(SideEffect),
    per_message_ack: z.boolean(),
    dedup_signals: z.array(DedupSignal),
    /**
     * False when the scanner could not follow the whole consumer (its body is in another file, or it calls code
     * that was not examined): `side_effects` then lists only what was seen, and an empty list does not mean "none".
     * The scanner always sets it; a record without it predates the field and says nothing either way.
     */
    complete: z.boolean().optional(),
    loc: Loc,
  }),
  z.object({ kind: z.literal("queue.produce"), key: ScannedCodeKey, binding: z.string(), fn: z.string(), loc: Loc }),
  z.object({
    kind: z.literal("d1.statement"),
    key: ScannedCodeKey,
    binding: z.string(),
    sql: z.string().max(500),
    op: z.enum(["select", "insert", "update", "delete", "other"]),
    table: z.string().nullable(),
    conditional: z.boolean(),
    checks_changes: z.boolean(),
    returning: z.boolean(),
    in_batch: z.boolean(),
    fn: z.string(),
    loc: Loc,
  }),
  z.object({
    kind: z.literal("d1.check-then-act"),
    key: ScannedCodeKey,
    binding: z.string(),
    table: z.string(),
    fn: z.string(),
    select_loc: Loc,
    write_loc: Loc,
    mitigations: z.array(D1Mitigation),
    conflict_default_unknown: z.literal(true).optional(),
    conflict_trigger_unknown: z.literal(true).optional(),
    intervening_clear_unknown: z.literal(true).optional(),
    intervening_update_trigger: z.literal(true).optional(),
    intervening_delete_trigger: z.literal(true).optional(),
    intervening_insert_trigger: z.literal(true).optional(),
    intervening_other_deletes: z.array(z.string()).optional(),
    intervening_other_updates: z.array(z.string()).optional(),
    intervening_other_inserts: z.array(z.string()).optional(),
    intervening_updated_overlap: z.array(z.string()).optional(),
    intervening_updated_unknown: z.array(z.string()).optional(),
    intervening_updated_all_unknown: z.literal(true).optional(),
    /**
     * Where FlarePlan did not read the binding's migrations, so its schema is unknown, never empty (decision 22). The
     * place is a position in the config that FlarePlan builds, never a config string.
     */
    migrations_unread: z.array(MigrationsUnread).optional(),
    /**
     * Columns, lower case, that the check pins with `=` and the write, an INSERT, sets to that same value: one variable
     * never set again (or a member of it) or one number. Only on these does a UNIQUE constraint fail the second INSERT.
     * Left out when there is none, so a record without it, older ones included, shows none.
     */
    same_value_columns: z.array(z.string()).optional(),
    non_null_columns: z.array(z.string()).optional(),
    inserted_fixed_non_null: z.array(z.string()).optional(),
    inserted_known_null: z.array(z.string()).optional(),
    rowid_same_non_null: z.array(z.string()).optional(),
    pos_value_count: z.number().int().nonnegative().optional(),
    pos_fixed_non_null: z.array(z.number().int().nonnegative()).optional(),
    pos_same_non_null: z.array(z.string()).optional(),
    pos_known_null: z.array(z.number().int().nonnegative()).optional(),
  }),
  z.object({
    kind: z.literal("do.class"),
    key: ScannedCodeKey,
    class_name: z.string(),
    uses_block_concurrency: z.boolean(),
    exported_names: z.array(z.string()).optional(),
    exported_by: z.record(z.string(), z.array(z.string())).optional(),
    loc: Loc,
  }),
  z.object({
    kind: z.literal("handler"),
    key: ScannedCodeKey,
    handler: z.enum(["fetch", "scheduled", "queue", "email", "tail"]),
    loc: Loc,
  }),
  z.object({ kind: z.literal("fetch.external"), key: ScannedCodeKey, fn: z.string(), loc: Loc }),
]);
export type CodeFact = z.infer<typeof CodeFact>;

export const CodeSnapshot = z.object({
  kind: z.literal("CodeSnapshot"),
  id: SnapId,
  taken_at: IsoDateTime,
  /** For reference only: results are keyed by file content digests, so uncommitted edits count. */
  git_head: z.string().nullable(),
  files: z.array(z.object({ path: RelPath, digest: Digest })),
  config: ProjectConfig.nullable(),
  facts: z.array(CodeFact),
  entry_reachability: z.object({
    groups: z.array(z.object({ entry: RelPath, envs: z.array(z.int().min(0)) })),
    sets: z.array(z.array(z.int().min(0))),
    files: z.record(RelPath, z.object({
      groups: z.int().min(0),
      possible_groups: z.int().min(0).optional(),
    })),
  }).optional(),
  secret_names: z.array(z.object({ name: z.string(), source: RelPath })),
  /**
   * UNIQUE constraints and unique indexes from the D1 migrations (spec §8.1), PRIMARY KEYs left out. A table listed
   * here is not protected from a check-then-act unless the constraint covers what the check tests: the per-fact
   * `unique_constraint` mitigation of `d1.check-then-act` says that, per database.
   */
  unique_constraints: z.array(z.object({ table: z.string(), columns: z.array(z.string()) })),
  unresolved_reexports: z
    .array(z.object({ entry: RelPath, file: RelPath, line: z.number().int().positive().nullable() }))
    .optional(),
  scope: Scope,
  digest: Digest,
});
export type CodeSnapshot = z.infer<typeof CodeSnapshot>;
