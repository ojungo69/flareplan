import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cfTransport } from "../../../src/collect/account/cf.ts";
import { fixtureTransport } from "../../../src/collect/account/fixture.ts";
import { paginate } from "../../../src/collect/account/paginate.ts";
import type { PageParams, PageResult, Transport } from "../../../src/collect/account/transport.ts";
import type { OpName } from "../../../src/core/schema/account.ts";

const CF = fileURLToPath(new URL("../../../fixtures/cf", import.meta.url));
const P = { accountId: "0000000000000000000000000000a001" };
const kv = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `kv-${from + i}`, title: `example-title-${from + i}` }));

/** A transport that answers page calls from `answer` and records the params it was asked for. */
function pages(answer: (p: PageParams, call: number) => PageResult) {
  const asked: PageParams[] = [];
  const t: Transport = {
    kind: "fixture",
    version: async () => null,
    whoami: async () => ({ authenticated: true, accounts: [] }),
    page: async (_op, p) => {
      asked.push(p);
      return answer(p, asked.length);
    },
  };
  return { t, asked };
}

describe("paginate over the recorded cf runs", () => {
  it.each([
    ["workers.list", 21, 1],
    ["kv.namespaces.list", 12, 1],
    ["d1.databases.list", 10, 1],
    ["r2.buckets.list", 11, null],
    ["queues.list", 13, 1],
    ["do.namespaces.list", 5, 1],
  ] as const)("lists %s completely", async (op, count, total) => {
    const { items, coverage } = await paginate(fixtureTransport(CF), op, P);
    expect(coverage).toMatchObject({ op, status: "complete", pages_fetched: 1, pages_total: total, reason: null, error_codes: [] });
    expect(items).toHaveLength(count);
  });

  it("maps each item shape cf prints to a resource", async () => {
    const t = fixtureTransport(CF);
    const first = async (op: OpName) => (await paginate(t, op, P)).items[0];
    expect(await first("workers.list")).toEqual({ type: "worker", name: "example-name-1", compatibility_date: null });
    expect(await first("d1.databases.list")).toEqual({ type: "d1_database", id: "00000000-0000-4000-8000-000000000041", name: "example-name-14" });
    expect(await first("r2.buckets.list")).toEqual({ type: "r2_bucket", name: "example-name-16" });
    expect(await first("queues.list")).toEqual({ type: "queue", id: "0000000000000000000000000000002c", name: "example-queue-name-10" });
    expect(await first("do.namespaces.list")).toEqual({
      type: "do_namespace",
      id: "0000000000000000000000000000000f",
      name: "example-name-36",
      class: "example-class-1",
      script: "example-script-7",
    });
  });

  it("records Worker settings as unsupported: cf has no command for them", async () => {
    expect((await paginate(fixtureTransport(CF), "workers.settings", P)).coverage).toMatchObject({ status: "unsupported", reason: "no_cf_command", pages_fetched: 0 });
  });
});

describe("paginate strict completeness", () => {
  it("follows page numbers to total_pages, or to ceil(total_count / per_page)", async () => {
    const byTotalPages = pages((p) => ({ kind: "ok", items: kv(p.page === 1 ? 2 : 1, p.page! * 10), info: { page: p.page, per_page: 2, total_pages: 2 } }));
    expect((await paginate(byTotalPages.t, "kv.namespaces.list", P)).coverage).toMatchObject({ status: "complete", pages_fetched: 2, pages_total: 2 });
    expect(byTotalPages.asked.map((p) => [p.page, p.perPage])).toEqual([[1, 100], [2, 100]]);
    const byCount = pages((p) => ({ kind: "ok", items: kv(p.page === 3 ? 1 : 2, p.page! * 10), info: { page: p.page, per_page: 2, total_count: 5 } }));
    const { items, coverage } = await paginate(byCount.t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "complete", pages_fetched: 3, pages_total: 3 });
    expect(items).toHaveLength(5);
  });

  it("a 403 on the first page is denied with the permission, and lists nothing", async () => {
    const { t } = pages(() => ({ kind: "denied", reason: "access_denied", errorCodes: [10000] }));
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "denied", reason: "requires Workers KV Storage Metadata Read", error_codes: [10000], pages_fetched: 0 });
    expect(items).toEqual([]);
  });

  it("page 2 timeout is partial with pages_fetched 1, keeping page 1", async () => {
    const { t } = pages((p) => (p.page === 1 ? { kind: "ok", items: kv(100), info: { page: 1, per_page: 100, total_pages: 2 } } : { kind: "error", reason: "timeout", errorCodes: [] }));
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "partial", pages_fetched: 1, pages_total: 2, reason: "timeout" });
    expect(items).toHaveLength(100);
  });

  it("follows the cursor to its end and checks the items against total_count", async () => {
    const { t, asked } = pages((p) =>
      p.cursor === undefined
        ? { kind: "ok", items: [{ name: "example-bucket-1" }, { name: "example-bucket-2" }], info: { total_count: 3, cursor: "example-cursor-1" } }
        : { kind: "ok", items: [{ name: "example-bucket-3" }], info: { total_count: 3 } },
    );
    const { items, coverage } = await paginate(t, "r2.buckets.list", P);
    expect(coverage).toMatchObject({ status: "complete", pages_fetched: 2, reason: null });
    expect(items).toHaveLength(3);
    expect(asked.map((p) => p.cursor)).toEqual([undefined, "example-cursor-1"]);
  });

  it("an R2 listing that ends before total_count is partial: cf may have dropped the cursor", async () => {
    const buckets = Array.from({ length: 100 }, (_, i) => ({ name: `example-bucket-${i}` }));
    const { t } = pages(() => ({ kind: "ok", items: buckets, info: { total_count: 150, per_page: 100 } }));
    expect((await paginate(t, "r2.buckets.list", P)).coverage).toMatchObject({ status: "partial", reason: "count_mismatch", pages_fetched: 1 });
  });

  it("records the first defined cursor total, even when page one omits it", async () => {
    const { t } = pages((_p, call) => ({
      kind: "ok",
      items: [{ name: `bucket-${call}` }],
      info: call === 1 ? { cursor: "next" } : call === 2 ? { total_count: 4, cursor: "last" } : { total_count: 3 },
    }));
    const { coverage, items } = await paginate(t, "r2.buckets.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "listing_changed", pages_fetched: 2 });
    expect(items).toHaveLength(2);
  });

  it("rejects a bucket repeated under a new cursor even when the count agrees", async () => {
    const { t } = pages((p) => ({
      kind: "ok",
      items: [{ name: "one-bucket" }],
      info: p.cursor ? { total_count: 2 } : { total_count: 2, cursor: "next" },
    }));
    const { coverage, items } = await paginate(t, "r2.buckets.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "listing_changed", pages_fetched: 1 });
    expect(items).toHaveLength(1);
  });

  // cf prints R2's result_info as {"total_count":N}; without that line or that count nothing proves the end.
  it.each([
    ["no result_info line", "", { status: "unsupported", reason: "missing_result_info", pages_fetched: 0 }],
    ["an empty result_info", "result_info: {}", { status: "partial", reason: "total_unknown", pages_fetched: 1 }],
  ])("an R2 listing with %s is not complete", async (_name, stderr, expected) => {
    const stdout = JSON.stringify({ buckets: Array.from({ length: 100 }, (_, i) => ({ name: `example-bucket-${i}` })) });
    const t = cfTransport(async () => ({ stdout, stderr, code: 0, signal: null }), { cwd: "/private/cf" });
    expect((await paginate(t, "r2.buckets.list", P)).coverage).toMatchObject(expected);
  });

  it("records that an R2 listing covers the default jurisdiction only", async () => {
    const { coverage } = await paginate(fixtureTransport(CF), "r2.buckets.list", P);
    expect(coverage).toMatchObject({ status: "complete", target: "jurisdiction=default" });
    expect((await paginate(fixtureTransport(CF), "kv.namespaces.list", P)).coverage.target).toBeUndefined();
  });

  it("passes the plan's per-call timeout to the transport", async () => {
    const timeouts: number[] = [];
    const t = cfTransport(
      async (_f, _a, opts) => (timeouts.push(opts.timeoutMs), { stdout: "[]", stderr: 'result_info: {"page":1,"per_page":100,"total_pages":1}', code: 0, signal: null }),
      { cwd: "/private/cf" },
    );
    await paginate(t, "kv.namespaces.list", P, { maxPages: 100, perCallTimeoutMs: 5_000 });
    await paginate(t, "kv.namespaces.list", P);
    expect(timeouts).toEqual([5_000, 30_000]);
  });

  it("a repeated cursor is partial", async () => {
    const { t, asked } = pages((_p, call) => ({ kind: "ok", items: [{ name: `example-bucket-${call}` }], info: { cursor: "example-cursor-1" } }));
    expect((await paginate(t, "r2.buckets.list", P)).coverage).toMatchObject({ status: "partial", reason: "cursor_repeat", pages_fetched: 2 });
    expect(asked.map((p) => p.cursor)).toEqual([undefined, "example-cursor-1"]);
  });

  it("a page number that does not advance is partial, and the repeated page is dropped", async () => {
    // cf ignored --page: a drift that comes back on every run, unlike a repeated R2 cursor (cursor_repeat).
    const { t } = pages(() => ({ kind: "ok", items: kv(100), info: { page: 1, per_page: 100, total_pages: 3 } }));
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "page_mismatch", pages_fetched: 1 });
    expect(items).toHaveLength(100);
  });

  it("a first page echoed with another number is partial with nothing kept", async () => {
    const { t } = pages(() => ({ kind: "ok", items: kv(100), info: { page: 2, per_page: 100, total_pages: 3 } }));
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "page_mismatch", pages_fetched: 0 });
    expect(items).toEqual([]);
  });

  it("a page whose number cf does not echo is partial: it may repeat page 1", async () => {
    // cf ignoring --page and omitting `page` would return page 1 three times, matching total_pages.
    const { t, asked } = pages(() => ({ kind: "ok", items: kv(100), info: { per_page: 100, total_pages: 3, total_count: 300 } }));
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "page_unconfirmed", pages_fetched: 0 });
    expect(items).toEqual([]);
    expect(asked).toHaveLength(1);
  });

  it("without totals a listing is never complete, even after a short page", async () => {
    expect((await paginate(pages(() => ({ kind: "ok", items: kv(3), info: { page: 1 } })).t, "kv.namespaces.list", P)).coverage).toMatchObject({
      status: "partial",
      reason: "short_page_inferred",
    });
    expect((await paginate(pages(() => ({ kind: "ok", items: kv(100), info: { page: 1 } })).t, "kv.namespaces.list", P)).coverage).toMatchObject({
      status: "partial",
      reason: "total_unknown",
    });
  });

  it("stops at the page limit", async () => {
    const { t, asked } = pages((p) => ({ kind: "ok", items: kv(100, p.page! * 100), info: { page: p.page, per_page: 100, total_pages: 500 } }));
    expect((await paginate(t, "kv.namespaces.list", P, { maxPages: 3 })).coverage).toMatchObject({ status: "partial", reason: "max_pages", pages_fetched: 3 });
    expect(asked).toHaveLength(3);
  });

  // cf pages by offset: a namespace deleted after page 1 shifts page 2 by one, so one item is never seen, yet the
  // items counted agree with the totals the last page reports.
  it("a listing whose totals change between pages is partial, not complete", async () => {
    const { t } = pages((p) =>
      p.page === 1
        ? { kind: "ok", items: kv(100), info: { page: 1, per_page: 100, total_count: 250, total_pages: 3 } }
        : { kind: "ok", items: kv(p.page === 2 ? 100 : 49, p.page === 2 ? 101 : 201), info: { page: p.page, per_page: 100, total_count: 249, total_pages: 3 } },
    );
    const { coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "listing_changed", pages_fetched: 1 });
  });

  it("an item that comes back on a later page is partial, not complete", async () => {
    // One namespace inserted and one deleted between the pages: the totals stay, and page 2 repeats page 1's last item.
    const { t } = pages((p) => ({ kind: "ok", items: kv(100, p.page === 1 ? 0 : 99), info: { page: p.page, per_page: 100, total_count: 200, total_pages: 2 } }));
    const { coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "partial", reason: "listing_changed", pages_fetched: 1 });
  });

  it("fewer items than total_count is partial", async () => {
    const { t } = pages(() => ({ kind: "ok", items: kv(3), info: { page: 1, per_page: 100, total_count: 5, total_pages: 1 } }));
    expect((await paginate(t, "kv.namespaces.list", P)).coverage).toMatchObject({ status: "partial", reason: "count_mismatch" });
  });

  it("an item it cannot map makes the listing unsupported, not complete", async () => {
    const { t } = pages(() => ({ kind: "ok", items: [...kv(2), { key: "renamed-id" }], info: { page: 1, per_page: 100, total_count: 3 } }));
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P);
    expect(coverage).toMatchObject({ status: "unsupported", reason: "unexpected_item_shape" });
    expect(items).toHaveLength(2);
  });
});

describe("paginate bounded concurrency", () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("fetches pages 2..N concurrently under the concurrency limit and commits items in ascending page order", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const delays: Record<number, number> = { 1: 5, 2: 45, 3: 10, 4: 35, 5: 5, 6: 20 };
    const t: Transport = {
      kind: "fixture",
      version: async () => null,
      whoami: async () => ({ authenticated: true, accounts: [] }),
      page: async (_op, p) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await sleep(delays[p.page ?? 1] ?? 5);
          const page = p.page!;
          return {
            kind: "ok",
            items: kv(page === 6 ? 1 : 2, (page - 1) * 2),
            info: { page, per_page: 2, total_pages: 6, total_count: 11 },
          };
        } finally {
          inFlight--;
        }
      },
    };
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P, { maxPages: 100, concurrency: 3 });
    expect(inFlight).toBe(0);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(coverage).toMatchObject({ status: "complete", pages_fetched: 6, pages_total: 6, reason: null });
    expect(items.map((r) => ("id" in r ? r.id : ""))).toEqual(Array.from({ length: 11 }, (_, i) => `kv-${i}`));
  });

  it("reports the first failing page in ascending order even when a later page fails first", async () => {
    let inFlight = 0;
    const t: Transport = {
      kind: "fixture",
      version: async () => null,
      whoami: async () => ({ authenticated: true, accounts: [] }),
      page: async (_op, p) => {
        const page = p.page!;
        inFlight++;
        try {
          if (page === 1) {
            return { kind: "ok", items: kv(2, 0), info: { page: 1, per_page: 2, total_pages: 3 } };
          }
          if (page === 2) {
            // Finishes after page 3, but must still be the reported failure.
            await sleep(40);
            return { kind: "error", reason: "timeout", errorCodes: [] };
          }
          await sleep(5);
          return { kind: "ok", items: kv(2, 4), info: { page: 99, per_page: 2, total_pages: 3 } };
        } finally {
          inFlight--;
        }
      },
    };
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P, { maxPages: 100, concurrency: 2 });
    expect(inFlight).toBe(0);
    expect(coverage).toMatchObject({ status: "partial", reason: "timeout", pages_fetched: 1, pages_total: 3 });
    expect(items).toHaveLength(2);
  });

  it("stops scheduling queued pages once an earlier page fails and awaits in-flight settlement", async () => {
    let inFlight = 0;
    const asked: number[] = [];
    const t: Transport = {
      kind: "fixture",
      version: async () => null,
      whoami: async () => ({ authenticated: true, accounts: [] }),
      page: async (_op, p) => {
        const page = p.page!;
        asked.push(page);
        inFlight++;
        try {
          if (page === 1) {
            return { kind: "ok", items: kv(2, 0), info: { page: 1, per_page: 2, total_pages: 8 } };
          }
          if (page === 2) {
            await sleep(5);
            return { kind: "error", reason: "timeout", errorCodes: [] };
          }
          // Page 3 occupies the second concurrency slot while page 2 fails; pages 4..8 stay queued and must be skipped.
          await sleep(40);
          return { kind: "ok", items: kv(2, (page - 1) * 2), info: { page, per_page: 2, total_pages: 8 } };
        } finally {
          inFlight--;
        }
      },
    };
    const { items, coverage } = await paginate(t, "kv.namespaces.list", P, { maxPages: 100, concurrency: 2 });
    expect(inFlight).toBe(0);
    expect(coverage).toMatchObject({ status: "partial", reason: "timeout", pages_fetched: 1, pages_total: 8 });
    expect(items).toHaveLength(2);
    expect(asked).toEqual([1, 2, 3]);
  });

  it("keeps cursor-paginated operations strictly sequential per page", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const t: Transport = {
      kind: "fixture",
      version: async () => null,
      whoami: async () => ({ authenticated: true, accounts: [] }),
      page: async (_op, p) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await sleep(10);
          if (p.cursor === undefined) {
            return { kind: "ok", items: [{ name: "b-1" }], info: { total_count: 3, cursor: "c-2" } };
          }
          if (p.cursor === "c-2") {
            return { kind: "ok", items: [{ name: "b-2" }], info: { total_count: 3, cursor: "c-3" } };
          }
          return { kind: "ok", items: [{ name: "b-3" }], info: { total_count: 3 } };
        } finally {
          inFlight--;
        }
      },
    };
    const { items, coverage } = await paginate(t, "r2.buckets.list", P, { maxPages: 100, concurrency: 4 });
    expect(maxInFlight).toBe(1);
    expect(coverage).toMatchObject({ status: "complete", pages_fetched: 3, reason: null });
    expect(items).toHaveLength(3);
  });
});
