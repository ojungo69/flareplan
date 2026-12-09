import { FlareplanError } from "../../core/errors.ts";
import type { OpCoverage, OpName, Resource } from "../../core/schema/account.ts";
import { ALLOWLIST, PER_PAGE } from "./allowlist.ts";
import type { PageParams, Transport } from "./transport.ts";

function resourceKey(resource: Resource): string {
  if ("id" in resource) return `${resource.type}/${resource.id}`;
  if ("name" in resource) return `${resource.type}/${resource.name}`;
  return `${resource.type}/${resource.worker}`;
}

/**
 * Lists one operation and records how much of it was seen (spec §8.2). "complete" needs every page, each
 * confirmed by its echoed number, up to total_pages (or ceil(total_count / per_page)), or the cursor's end with
 * total_count items, and every item mapped; a 403, a cut-off page or an unknown shape is never read as "no
 * resources". `perCallTimeoutMs` (the plan's limit) is handed to the transport, which enforces it on each call.
 */
export async function paginate(
  t: Transport,
  op: OpName,
  p: Pick<PageParams, "accountId" | "target">,
  limits: { maxPages: number; perCallTimeoutMs?: number } = { maxPages: 100 },
): Promise<{ items: Resource[]; coverage: OpCoverage }> {
  if (!Object.hasOwn(ALLOWLIST, op)) throw new FlareplanError("E_NOT_ALLOWED", { got: op, allowed: Object.keys(ALLOWLIST) });
  const spec = ALLOWLIST[op];
  const target = p.target ?? spec.target;
  const timeout = limits.perCallTimeoutMs === undefined ? {} : { timeoutMs: limits.perCallTimeoutMs };
  const started = Date.now();
  const items: Resource[] = [];
  const seenCursors = new Set<string>();
  const seen = new Set<string>();
  let fetched = 0;
  let total: number | null = null;
  let totalPages: number | undefined;
  let totalCount: number | undefined;
  let pageSize: number | undefined;
  let minNonFinalCount: number | undefined;
  let maxPageCount = 0;
  let raw = 0;
  let unmapped = 0;
  let cursor: string | undefined;
  const done = (status: OpCoverage["status"], reason: string | null, errorCodes: number[] = []) => ({
    items,
    coverage: {
      op,
      ...(target === undefined ? {} : { target }),
      status,
      pages_fetched: fetched,
      pages_total: total,
      reason,
      error_codes: errorCodes,
      duration_ms: Date.now() - started,
    },
  });

  for (;;) {
    if (fetched >= limits.maxPages) return done("partial", "max_pages");
    const page = spec.pagination === "page" ? fetched + 1 : undefined;
    const r = await t.page(op, { ...p, ...timeout, perPage: PER_PAGE, ...(page === undefined ? {} : { page }), ...(cursor === undefined ? {} : { cursor }) });
    if (r.kind !== "ok") {
      if (fetched > 0) return done("partial", r.reason, r.errorCodes);
      return done(r.kind, r.kind === "denied" ? `requires ${spec.requiredPermission}` : r.reason, r.errorCodes);
    }
    // A page is counted only when cf echoes its number: if cf ignored --page, every answer would be page 1 again. That
    // drift comes back on every run, unlike a repeated R2 cursor, so it has its own reason.
    if (page !== undefined && r.info.page !== page) return done("partial", r.info.page === undefined ? "page_unconfirmed" : "page_mismatch");
    // A listing that changed between pages may skip or repeat an item (page numbers are offsets) while the last page's
    // totals still agree with the count: compare them to the first reported totals, even if a page omits them.
    const { total_pages, total_count, per_page } = r.info;
    if ((total_pages !== undefined && totalPages !== undefined && total_pages !== totalPages) ||
        (total_count !== undefined && totalCount !== undefined && total_count !== totalCount) ||
        (per_page !== undefined && pageSize !== undefined && per_page !== pageSize)) return done("partial", "listing_changed");
    if (r.info.count !== undefined && r.items.length !== r.info.count) return done("partial", "count_mismatch");
    const mapped = r.items.map((x) => spec.mapItem(x));
    const keys = new Set<string>();
    for (const resource of mapped) {
      if (!resource) continue;
      const key = resourceKey(resource);
      if (seen.has(key) || keys.has(key)) return done("partial", "listing_changed");
      keys.add(key);
    }
    fetched++;
    raw += r.items.length;
    for (const resource of mapped) {
      if (resource) items.push(resource);
      else unmapped++;
    }
    for (const key of keys) seen.add(key);
    totalPages ??= total_pages;
    totalCount ??= total_count;
    pageSize ??= per_page;
    if (spec.pagination === "page") {
      total = totalPages ?? (totalCount !== undefined && pageSize ? Math.ceil(totalCount / pageSize) : total);
      // A short page suggests the end, but without a total nothing proves it (spec §8.2: strict completeness).
      if (total === null) return done("partial", r.items.length < (per_page ?? PER_PAGE) ? "short_page_inferred" : "total_unknown");
      // When total_pages > 1 (or this is a subsequent page), an empty page contradicts the reported page count.
      if (r.items.length === 0 && (fetched > 1 || total >= 2)) return done("partial", "listing_changed");
      // Any page exceeding page size, or a non-final page smaller than page size, contradicts the listing totals.
      const expectedPageSize = per_page ?? pageSize;
      maxPageCount = Math.max(maxPageCount, r.items.length);
      if (expectedPageSize !== undefined && (expectedPageSize <= 0 || r.items.length > expectedPageSize)) {
        return done("partial", "listing_changed");
      }
      if (fetched < total) {
        minNonFinalCount = Math.min(minNonFinalCount ?? Infinity, r.items.length);
        if (expectedPageSize !== undefined && r.items.length < expectedPageSize) {
          return done("partial", "listing_changed");
        }
      }
      if (minNonFinalCount !== undefined && maxPageCount > minNonFinalCount) {
        return done("partial", "listing_changed");
      }
      if (fetched >= total) break;
    } else if (spec.pagination === "cursor") {
      if (r.info.cursor === undefined) break;
      if (seenCursors.has(r.info.cursor)) return done("partial", "cursor_repeat");
      seenCursors.add(r.info.cursor);
      cursor = r.info.cursor;
    } else break;
  }
  if (unmapped > 0) return done("unsupported", "unexpected_item_shape");
  // A missing cursor alone does not prove the end: cf may have dropped or renamed it. total_count must agree.
  if (spec.pagination === "cursor" && totalCount === undefined) return done("partial", "total_unknown");
  if (totalCount !== undefined && raw !== totalCount) return done("partial", "count_mismatch");
  if (
    (minNonFinalCount !== undefined && maxPageCount > minNonFinalCount) ||
    (pageSize !== undefined && (pageSize <= 0 || maxPageCount > pageSize || (minNonFinalCount !== undefined && minNonFinalCount < pageSize)))
  ) {
    return done("partial", "listing_changed");
  }
  return done("complete", null);
}
