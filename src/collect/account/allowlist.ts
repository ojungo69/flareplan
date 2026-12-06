import type { OpName, Resource } from "../../core/schema/account.ts";
import type { PageParams } from "./transport.ts";

// The only cf commands FlarePlan runs against an account (spec §8.2): read-only listings, pinned per operation.
// Shapes and argv follow the cf 1.0.0-rc.7 recordings in fixtures/cf.

export const PER_PAGE = 100;

export interface OpSpec {
  /** Arguments after `cf`; null when cf has no command for the operation. */
  argv: ((p: PageParams) => string[]) | null;
  pagination: "none" | "page" | "cursor";
  /** The stdout key that wraps the items; absent when stdout is the item array itself. */
  listKey?: string;
  /** The least-privileged read permission the API accepts (api-*-perms facts), named when a listing is denied. */
  requiredPermission: string;
  /** The seed fact whose quote names `requiredPermission`; null while no seed fact covers the endpoint cf calls. */
  fact: string | null;
  /** The part of the account a complete listing covers, when that is less than the whole account (coverage.target). */
  target?: string;
  /** null when an item lacks a field FlarePlan needs: the listing is then not complete. */
  mapItem(x: unknown): Resource | null;
}

type Obj = Record<string, unknown>;
const obj = (x: unknown): Obj | null => (x !== null && typeof x === "object" && !Array.isArray(x) ? (x as Obj) : null);
const str = (v: unknown) => (typeof v === "string" ? v : null);
const pageArgs = (p: PageParams) => ["--page", String(p.page ?? 1), "--per-page", String(p.perPage ?? PER_PAGE)];

export const ALLOWLIST: Record<OpName, OpSpec> = {
  "workers.list": {
    argv: (p) => ["workers", "list", ...pageArgs(p)],
    pagination: "page",
    // cf reads GET /accounts/{id}/workers/workers (its items carry deployed_on and references); no seed fact quotes
    // that endpoint's permissions yet, though its API reference accepts this one.
    requiredPermission: "Workers Scripts Read",
    fact: null,
    mapItem: (x) => {
      const name = str(obj(x)?.name);
      return name === null ? null : { type: "worker", name, compatibility_date: str(obj(x)?.compatibility_date) };
    },
  },
  // cf has no command for GET /accounts/{id}/workers/scripts/{name}/settings (fixtures/cf/README.md).
  "workers.settings": { argv: null, pagination: "none", requiredPermission: "Workers Scripts Read", fact: null, mapItem: () => null },
  "kv.namespaces.list": {
    argv: (p) => ["kv", "namespaces", "list", ...pageArgs(p)],
    pagination: "page",
    requiredPermission: "Workers KV Storage Metadata Read",
    fact: "SF-api-kv-perms",
    mapItem: (x) => {
      const [id, title] = [str(obj(x)?.id), str(obj(x)?.title)];
      return id === null || title === null ? null : { type: "kv_namespace", id, title };
    },
  },
  "d1.databases.list": {
    argv: (p) => ["d1", "list", ...pageArgs(p)],
    pagination: "page",
    requiredPermission: "D1 Metadata Read",
    fact: "SF-api-d1-perms",
    mapItem: (x) => {
      const [id, name] = [str(obj(x)?.uuid), str(obj(x)?.name)];
      return id === null || name === null ? null : { type: "d1_database", id, name };
    },
  },
  "r2.buckets.list": {
    // shortcut: the `--cursor` flag name is assumed (no recording has a second page); confirm it with `cf schema` when dogfooding.
    argv: (p) => ["r2", "buckets", "list", "--per-page", String(p.perPage ?? PER_PAGE), ...(p.cursor === undefined ? [] : ["--cursor", p.cursor])],
    pagination: "cursor",
    listKey: "buckets",
    requiredPermission: "Workers R2 Storage Metadata Read",
    fact: "SF-api-r2-perms",
    // The API lists one jurisdiction per call (default unless the cf-r2-jurisdiction header says eu, fedramp, ...),
    // so a bucket in another jurisdiction is missing from a complete listing; the coverage says which one it covers.
    target: "jurisdiction=default",
    mapItem: (x) => {
      const name = str(obj(x)?.name);
      return name === null ? null : { type: "r2_bucket", name };
    },
  },
  "queues.list": {
    argv: (p) => ["queues", "list", ...pageArgs(p)],
    pagination: "page",
    requiredPermission: "Queues Metadata Read",
    fact: "SF-api-queues-perms",
    mapItem: (x) => {
      const [id, name] = [str(obj(x)?.queue_id), str(obj(x)?.queue_name)];
      return id === null || name === null ? null : { type: "queue", id, name };
    },
  },
  "do.namespaces.list": {
    argv: (p) => ["durable-objects", "namespaces", "list", ...pageArgs(p)],
    pagination: "page",
    // No seed fact yet: the API reference's "Accepted Permissions" for this listing include it (reported as missing).
    requiredPermission: "Workers Scripts Read",
    fact: null,
    mapItem: (x) => {
      const [id, name] = [str(obj(x)?.id), str(obj(x)?.name)];
      return id === null || name === null ? null : { type: "do_namespace", id, name, class: str(obj(x)?.class), script: str(obj(x)?.script) };
    },
  },
};
