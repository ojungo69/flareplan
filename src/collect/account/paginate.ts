import { FlareplanError } from "../../core/errors.ts";
import type { OpCoverage, OpName, Resource } from "../../core/schema/account.ts";
import { ALLOWLIST, PER_PAGE } from "./allowlist.ts";
import type { PageParams, Transport } from "./transport.ts";

/**
 * Lists one operation and records how much of it was seen (spec §8.2). "complete" needs every page up to
 * total_pages (or ceil(total_count / per_page)), or an empty cursor, with every item mapped; a 403, a cut-off
 * page or an unknown shape is never read as "no resources".
 */
export async function paginate(
  t: Transport,
  op: OpName,
  p: Pick<PageParams, "accountId" | "target">,
  limits: { maxPages: number } = { maxPages: 100 },
): Promise<{ items: Resource[]; coverage: OpCoverage }> {
  if (!Object.hasOwn(ALLOWLIST, op)) throw new FlareplanError("E_NOT_ALLOWED", { got: op, allowed: Object.keys(ALLOWLIST) });
  const spec = ALLOWLIST[op];
  const started = Date.now();
  const items: Resource[] = [];
  const seenCursors = new Set<string>();
  let fetched = 0;
  let total: number | null = null;
  let totalCount: number | undefined;
  let raw = 0;
  let unmapped = 0;
  let cursor: string | undefined;
  const done = (status: OpCoverage["status"], reason: string | null, errorCodes: number[] = []) => ({
    items,
    coverage: {
      op,
      ...(p.target === undefined ? {} : { target: p.target }),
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
    const r = await t.page(op, { ...p, perPage: PER_PAGE, ...(page === undefined ? {} : { page }), ...(cursor === undefined ? {} : { cursor }) });
    if (r.kind !== "ok") {
      if (fetched > 0) return done("partial", r.reason, r.errorCodes);
      return done(r.kind, r.kind === "denied" ? `requires ${spec.requiredPermission}` : r.reason, r.errorCodes);
    }
    // cf answered another page than the one asked for (it ignored --page): its items repeat what was seen.
    if (page !== undefined && r.info.page !== undefined && r.info.page !== page) return done("partial", "cursor_repeat");
    fetched++;
    raw += r.items.length;
    for (const x of r.items) {
      const resource = spec.mapItem(x);
      if (resource) items.push(resource);
      else unmapped++;
    }
    if (spec.pagination === "page") {
      const { per_page, total_pages, total_count } = r.info;
      total = total_pages ?? (total_count !== undefined && per_page ? Math.ceil(total_count / per_page) : null);
      totalCount = total_count;
      // A short page suggests the end, but without a total nothing proves it (spec §8.2: strict completeness).
      if (total === null) return done("partial", r.items.length < (per_page ?? PER_PAGE) ? "short_page_inferred" : "total_unknown");
      if (fetched >= total) break;
    } else if (spec.pagination === "cursor") {
      if (r.info.cursor === undefined) break;
      if (seenCursors.has(r.info.cursor)) return done("partial", "cursor_repeat");
      seenCursors.add(r.info.cursor);
      cursor = r.info.cursor;
    } else break;
  }
  if (unmapped > 0) return done("unsupported", "unexpected_item_shape");
  if (totalCount !== undefined && raw !== totalCount) return done("partial", "count_mismatch");
  return done("complete", null);
}
