import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addFact, syncFacts } from "../../../src/collect/sources/facts.ts";
import { fixtureFetcher } from "../../../src/collect/sources/fetcher.ts";
import { type Ledger, openLedger } from "../../../src/core/ledger.ts";
import { resolveStateRoot } from "../../../src/core/paths.ts";

// A page carrying this marker makes the page splitter throw, the way a 300k-sentence paragraph once overflowed the
// stack. The matcher itself no longer has a known input that throws, so the throw is injected.
// It also counts the splits, which cost a full pass over each page.
const { UNREADABLE, splits } = vi.hoisted(() => ({ UNREADABLE: "<!-- flareplan-test: matcher throws on this page -->", splits: { runs: 0 } }));
vi.mock("../../../src/collect/sources/markdown.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/collect/sources/markdown.ts")>();
  return {
    ...real,
    pageUnits: (md: string) => {
      splits.runs++;
      if (md.includes(UNREADABLE)) throw new RangeError("Maximum call stack size exceeded");
      return real.pageUnits(md);
    },
  };
});

// Counts runs of the suspicious-content detector, which costs a full pass over each page.
const { detector } = vi.hoisted(() => ({ detector: { runs: 0 } }));
vi.mock("../../../src/collect/sources/suspicious.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/collect/sources/suspicious.ts")>();
  return {
    ...real,
    isSuspicious: (text: string) => {
      detector.runs++;
      return real.isSuspicious(text);
    },
  };
});

const doc = (rel: string) => readFileSync(fileURLToPath(new URL(`../../../fixtures/docs/${rel}`, import.meta.url)), "utf8");
const KV_URL = "https://developers.cloudflare.com/kv/concepts/how-kv-works/";
const D1_URL = "https://developers.cloudflare.com/d1/best-practices/query-d1/";
const PAGES = { [KV_URL]: doc("raw/consistency-semantics--kv-how.md"), [D1_URL]: doc("raw/consistency-semantics--d1-query.md") };

let base: string;
let ledger: Ledger;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-sync-isolation-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  await mkdir(join(base, "repo"));
  ledger = await openLedger(await resolveStateRoot({ repo: join(base, "repo") }));
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

describe("syncFacts on a page the matcher cannot read", () => {
  it("makes only that page's fact unavailable with a reason code, and still refreshes and writes the others", async () => {
    const add = (url: string, key: string, quote: string) => addFact(ledger, fixtureFetcher(PAGES), { url, key, quote, claim: "A claim." }, "2026-12-06T12:00:00.000Z");
    // Facts sync in ID order, so the unreadable d1 page comes first and the kv fact after it.
    const d1 = await add(D1_URL, "d1-conditional", "D1 applies the check and the write together.");
    const kv = await add(KV_URL, "kv-atomic-guidance", "values must be read and written in a single transaction");
    const rows = await syncFacts(ledger, fixtureFetcher({ [D1_URL]: `${UNREADABLE}\n${PAGES[D1_URL]}`, [KV_URL]: doc("kv-how.changed.md") }), "2026-12-06T12:01:00.000Z");
    expect(rows).toEqual([
      { id: d1.id, freshness: "unavailable", needs_review: false, changed: true, reason: "unreadable_page" },
      { id: kv.id, freshness: "current", needs_review: true, changed: true },
    ]);
    expect(JSON.stringify(rows)).not.toContain("Maximum call stack");
    expect(await ledger.read("SourceFact", d1.id)).toMatchObject({ freshness: "unavailable", context: d1.context, fetched_at: d1.fetched_at });
    expect(await ledger.read("SourceFact", kv.id)).toMatchObject({ needs_review: true, fetched_at: "2026-12-06T12:01:00.000Z", parent_revision: kv.revision });
  });
});

describe("syncFacts on a page that several facts cite", () => {
  it("splits the page and runs the suspicious-content detector once for it, not once per fact", async () => {
    const add = (key: string, quote: string) => addFact(ledger, fixtureFetcher(PAGES), { url: KV_URL, key, quote, claim: "A claim." }, "2026-12-06T12:00:00.000Z");
    await add("kv-atomic-guidance", "values must be read and written in a single transaction");
    await add("kv-atomic-operations", "KV is not ideal for applications where you need support for atomic operations");
    await add("kv-durable-objects", "If you need stronger consistency guarantees, consider using Durable Objects.");
    detector.runs = 0;
    splits.runs = 0;
    const rows = await syncFacts(ledger, fixtureFetcher(PAGES), "2026-12-06T12:01:00.000Z");
    expect(rows.map((r) => r.freshness)).toEqual(["current", "current", "current"]);
    expect([detector.runs, splits.runs]).toEqual([1, 1]);
  });
});
