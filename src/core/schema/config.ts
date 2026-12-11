import * as z from "zod";
import { Digest, RelPath } from "./common.ts";

/** null when the config does not state it: a spread or computed part in the entry, with no `remote` written after it. */
const Remote = z.boolean().nullable();
/**
 * Set only when the config writes it, so other configs keep their digests. "" when FlarePlan does not read it: not
 * stated literally (not a string, or an entry with a `__proto__` key may set it), or holding a home path, which alone
 * also lists the field as unresolved (decision 21). Wrangler's dev paths, the Vitest pool's remote bindings among them,
 * use a preview resource in place of the other; an environment picks another Worker's script.
 */
const WrittenOnly = z.string().optional();

export const Binding = z.discriminatedUnion("type", [
  z.object({ type: z.literal("kv"), name: z.string(), id: z.string().nullable(), preview_id: WrittenOnly, remote: Remote }),
  z.object({
    type: z.literal("d1"),
    name: z.string(),
    /** null when the config leaves it out (Wrangler finds the database by name); "" when it is not stated literally. */
    database_id: z.string().nullable(),
    database_name: z.string().nullable(),
    preview_database_id: WrittenOnly,
    migrations_dir: z.string().nullable(),
    /** Set only when the config writes one: a glob Wrangler reads migration files from instead of `migrations_dir/*.sql`. */
    migrations_pattern: z.string().optional(),
    /** Original index in `d1_databases` when earlier entries were skipped. */
    raw_index: z.int().min(0).optional(),
    remote: Remote,
  }),
  z.object({
    type: z.literal("r2"),
    name: z.string(),
    bucket_name: z.string().nullable(),
    preview_bucket_name: WrittenOnly,
    /** "default" when the config leaves it out (Wrangler's default); null when a spread or computed part may set it. */
    jurisdiction: z.string().nullable(),
    remote: Remote,
  }),
  z.object({ type: z.literal("queue_producer"), name: z.string(), queue: z.string() }),
  z.object({
    type: z.literal("durable_object"),
    name: z.string(),
    class_name: z.string(),
    /** null when the config leaves it out (the class is this Worker's); "" when it is not stated literally. */
    script_name: z.string().nullable(),
    environment: WrittenOnly,
    /** Original 0-based index in `durable_objects.bindings` when earlier skipped entries shift normalized positions. */
    raw_index: z.int().min(0).optional(),
  }),
  /** `entrypoint`: the named export of the service the binding calls. */
  z.object({ type: z.literal("service"), name: z.string(), service: z.string(), environment: WrittenOnly, entrypoint: WrittenOnly }),
  z.object({
    type: z.literal("var"),
    name: z.string(),
    /** Kept only for non-secret-looking names with digit-only values (spec §8.1); otherwise null. */
    kept_value: z.string().nullable(),
    value_type: z.enum(["string", "number", "boolean", "object", "array"]),
    length: z.int(),
  }),
  z.object({ type: z.literal("other"), name: z.string().nullable(), config_key: z.string(), remote: Remote }),
]);
export type Binding = z.infer<typeof Binding>;

export const QueueConsumer = z.object({
  queue: z.string(),
  max_retries: z.int().nullable(),
  dead_letter_queue: z.string().nullable(),
  /** Original 0-based index in `queues.consumers` when earlier non-object entries were skipped during normalization. */
  raw_index: z.int().min(0).optional(),
});
export type QueueConsumer = z.infer<typeof QueueConsumer>;

export const DoDeclaration = z.object({
  exports: z.array(z.object({ class_name: z.string(), state: z.string(), storage: z.string().nullable() })),
  migrations: z.array(z.object({ tag: z.string(), classes: z.array(z.string()) })),
});
export type DoDeclaration = z.infer<typeof DoDeclaration>;

export const InheritanceStatus = z.enum(["inherited", "not_inherited", "top_level_only", "unknown"]);
export type InheritanceStatus = z.infer<typeof InheritanceStatus>;

export const InheritanceTable = z.object({
  wrangler_version: z.string(),
  schema_sha256: z.string(),
  keys: z.record(z.string(), z.object({ status: InheritanceStatus, sources: z.array(z.string()) })),
});
export type InheritanceTable = z.infer<typeof InheritanceTable>;

export const EnvConfig = z.object({
  /** "default" is the top level. */
  name: z.string(),
  main: z.string().nullable().optional(),
  main_inherited: z.boolean().optional(),
  inherited_binding_keys: z.array(z.string()).optional(),
  worker_name: z.string().nullable(),
  worker_name_provenance: z.enum(["documented", "inferred"]),
  account_id_hash: Digest.nullable(),
  bindings: z.array(Binding),
  queue_consumers: z.array(QueueConsumer),
  secrets_required: z.array(z.string()),
  crons: z.array(z.string()),
  do: DoDeclaration,
  /**
   * `inherited`: set only on an entry for a home path in a key this environment takes from the top level (decision 21),
   * so the key is written at the top level, not here.
   */
  unresolved: z.array(z.object({ key: z.string(), reason: z.string(), inherited: z.literal(true).optional() })),
});
export type EnvConfig = z.infer<typeof EnvConfig>;

const KeyLine = z.object({ path: z.string(), line: z.int().nullable() });

export const ProjectConfig = z.object({
  format: z.enum(["wrangler-jsonc", "wrangler-json", "wrangler-toml", "cloudflare-config-ts"]),
  file: RelPath,
  file_digest: Digest,
  main: z.string().nullable(),
  compatibility_date: z.string().nullable(),
  environments: z.array(EnvConfig).refine((envs) => envs[0]?.name === "default", {
    message: 'the first environment must be "default" (the top level)',
  }),
  unknown_keys: z.array(KeyLine),
  dynamic: z.array(KeyLine),
  candidates: z.array(RelPath),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;
