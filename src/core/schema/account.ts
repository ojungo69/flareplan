import * as z from "zod";
import { Digest, IsoDateTime, SnapId } from "./common.ts";

export const OpName = z.enum([
  "workers.list",
  "workers.settings",
  "kv.namespaces.list",
  "d1.databases.list",
  "r2.buckets.list",
  "queues.list",
  "do.namespaces.list",
]);
export type OpName = z.infer<typeof OpName>;

/** Only "complete" means the listing is whole; denied, partial and error never mean "absent" (spec §8.2). */
export const OpStatus = z.enum(["complete", "partial", "denied", "error", "unsupported", "skipped"]);
export type OpStatus = z.infer<typeof OpStatus>;

export const OpCoverage = z.object({
  op: OpName,
  target: z.string().optional(),
  status: OpStatus,
  pages_fetched: z.int(),
  pages_total: z.int().nullable(),
  reason: z.string().nullable(),
  error_codes: z.array(z.int()),
  duration_ms: z.int(),
});
export type OpCoverage = z.infer<typeof OpCoverage>;

export const Resource = z.discriminatedUnion("type", [
  z.object({ type: z.literal("worker"), name: z.string(), compatibility_date: z.string().nullable() }),
  z.object({
    type: z.literal("worker_bindings"),
    worker: z.string(),
    bindings: z.array(z.object({ type: z.string(), name: z.string(), ref: z.string().nullable() })),
  }),
  z.object({ type: z.literal("kv_namespace"), id: z.string(), title: z.string() }),
  z.object({ type: z.literal("d1_database"), id: z.string(), name: z.string() }),
  z.object({ type: z.literal("r2_bucket"), name: z.string() }),
  z.object({ type: z.literal("queue"), id: z.string(), name: z.string() }),
  z.object({
    type: z.literal("do_namespace"),
    id: z.string(),
    name: z.string(),
    class: z.string().nullable(),
    script: z.string().nullable(),
  }),
]);
export type Resource = z.infer<typeof Resource>;

export const AccountSnapshot = z.object({
  kind: z.literal("AccountSnapshot"),
  id: SnapId,
  taken_at: IsoDateTime,
  transport: z.enum(["cf", "fixture"]),
  cf_version: z.string().nullable(),
  /** A label and a matching hash only; the raw account ID never appears in a snapshot. */
  account: z.object({ label: z.string(), hash: Digest }),
  profile: z.string().nullable(),
  identity_consistent: z.boolean(),
  operations: z.array(OpCoverage),
  resources: z.array(Resource),
  digest: Digest,
});
export type AccountSnapshot = z.infer<typeof AccountSnapshot>;
