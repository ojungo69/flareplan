import { expect, it } from "vitest";
import { monitoredIndexSource } from "../../scripts/product-index-health.ts";
import { indexHealth } from "../../src/discover/listing-changes.ts";
import type { ProductIndex } from "../../src/discover/product-index.ts";

const now = "2026-12-12T03:30:00.000Z";
function index(slugs: string[], live = true): ProductIndex {
  return {
    sources: (["directory", "llms", "portfolio"] as const).map(source => ({ source, url: "https://developers.cloudflare.com/", status: live ? "ok" : "offline", origin: live ? "live" : "packaged_snapshot", entries: slugs.length, skipped: live ? 0 : null, as_of: now, checked_at: live ? now : null })),
    products: slugs.map(slug => ({ slug, kind: "documentation", url: `https://developers.cloudflare.com/${slug}/`, name: slug, aliases: [], category: "", description: "", listings: [{ source: "directory", slug, name: slug, description: "" }, { source: "llms", slug, name: slug, description: "" }, { source: "portfolio", slug, name: slug, description: "" }] })),
  };
}

it("counts a new listing and reports missing listings without declaring products retired", () => {
  const report = indexHealth(index(["old", "kept"], false), index(["kept", "future"]));
  expect(report.healthy).toBe(true);
  expect(report.new_listings).toEqual(["future"]);
  expect(report.no_longer_listed).toEqual(["old"]);
});
it("does not convert partial reads or a parser collapse into an absence report", () => {
  const old = index(Array.from({ length: 110 }, (_, i) => "service-" + i), false);
  const partial = index(["future"]);
  partial.sources[0]!.status = "partial";
  const report = indexHealth(old, partial);
  expect(report.healthy).toBe(false);
  expect(report.no_longer_listed).toBeNull();
});

it("flags a large count drop even when all parsers returned readable rows", () => {
  const before = index(Array.from({ length: 110 }, (_, i) => "service-" + i), false);
  const read = index(["remaining"]);
  expect(read.sources.every(source => source.status === "ok")).toBe(true);
  const report = indexHealth(before, read);
  expect(report).toMatchObject({ healthy: false, no_longer_listed: null });
  expect(report.sources.map(monitoredIndexSource)).toContainEqual(expect.objectContaining({
    source: "directory", status: "ok", packaged_entries: 110, needs_review: true, health_problem: "index_shrank",
  }));
});

it("probes every listed identity and reports an unreadable source without printing source content", async () => {
  const { auditResearch } = await import("../../scripts/product-index-health.ts");
  const sample = index(["one", "two"]);
  const rows = await auditResearch(async url => ({
    status: url.pathname.startsWith("/one/") ? 200 : 404, contentType: "text/markdown", finalUrl: url.href,
    body: "# Example\n\nAn example product processes scheduled jobs independently.",
  }), sample, now);
  expect(rows.checked).toBe(2);
  expect(rows.with_excerpts).toBe(1);
  expect(rows.without_excerpts).toEqual(["two"]);
  expect(JSON.stringify(rows)).not.toContain("processes scheduled jobs");
});

it("rechecks every catalog reference once and exposes no page text in the audit", async () => {
  const { auditCatalog } = await import("../../scripts/product-index-health.ts");
  const { loadCatalog, loadSeedFacts } = await import("../../src/discover/catalog.ts");
  const catalog = loadCatalog();
  const cited = new Set(catalog.products.flatMap(p => [...p.capabilities, ...p.gaps ?? [], p.status].flatMap(c => c.fact_ids)));
  const { allPlanFactIds } = await import("../../src/discover/plan-access.ts");
  for (const id of allPlanFactIds()) cited.add(id);
  const { designExamples } = await import("../../src/discover/choices.ts");
  for (const { id } of designExamples) cited.add(id);
  const target = loadSeedFacts().find(f => f.id === "SF-d1-batch-atomic")!;
  const pages = new Set<string>();
  const result = await auditCatalog(async url => {
    expect(pages.has(url.href)).toBe(false);
    pages.add(url.href);
    return {
      body: "# Heading\n\n" + target.context, contentType: "text/markdown", finalUrl: url.href,
      status: url.href === target.url ? 200 : 403,
    };
  }, now);
  expect(pages.size).toBe(new Set(loadSeedFacts().filter(f => cited.has(f.id)).map(f => f.url)).size);
  expect(result).toMatchObject({ healthy: false, checked: cited.size, confirmed: 1 });
  expect(result.unconfirmed).toHaveLength(cited.size - 1);
  expect(result.unconfirmed).toContainEqual(expect.objectContaining({ id: "SF-sandbox-artifacts-example", freshness: "unavailable" }));
  expect(result.unconfirmed).toContainEqual(expect.objectContaining({ id: "SF-dynamic-workflows-example", freshness: "unavailable" }));
  expect(result.unconfirmed).toContainEqual(expect.objectContaining({ id: "SF-pages-form-handler", freshness: "unavailable" }));
  expect(result.unconfirmed).toContainEqual(expect.objectContaining({ id: "SF-status-artifacts", freshness: "unavailable" }));
  expect(result.unconfirmed).toContainEqual(expect.objectContaining({ id: "SF-plan-sandbox", freshness: "unavailable" }));
  expect(JSON.stringify(result)).not.toContain("Heading");
  expect(JSON.stringify(result)).not.toContain(target.context);
});
