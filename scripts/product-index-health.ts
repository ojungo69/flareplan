import { pathToFileURL } from "node:url";
import { checkSeedFacts } from "../src/collect/sources/facts.ts";
import { allPlanFactIds } from "../src/discover/plan-access.ts";
import { loadCatalog } from "../src/discover/catalog.ts";
import { designExamples } from "../src/discover/choices.ts";
import { verifiedPassage } from "../src/discover/catalog-check.ts";
import { httpFetcher } from "../src/collect/sources/fetcher.ts";
import { readPublicationWindows, type SourceWindow } from "../src/collect/sources/publications.ts";
import { readInOrder, type Fetcher } from "../src/core/io.ts";
import { localQuery } from "../src/discover/product-search.ts";
import { researchProduct } from "../src/discover/product-research.ts";
import { readProductIndex, type ProductIndex } from "../src/discover/product-index.ts";

import { indexHealth } from "../src/discover/listing-changes.ts";

/** Recheck claims, gaps, stages, plan conditions and integration examples from the same public pages. */
export async function auditCatalog(fetcher: Fetcher, now: string) {
  const { products, capabilities } = loadCatalog();
  const ids = new Set(products.flatMap(p => [...p.capabilities, ...p.gaps ?? [], p.status].flatMap(c => c.fact_ids)));
  for (const example of designExamples) ids.add(example.id);
  const planFacts = allPlanFactIds();
  for (const id of planFacts) ids.add(id);
  const checks = await checkSeedFacts(ids, fetcher, now);
  const unconfirmed = [...ids].flatMap(id => {
    const check = checks.get(id);
    if (verifiedPassage(check?.fact)) return [];
    return [{ id, freshness: check?.fact.freshness ?? "unavailable", needs_review: check?.fact.needs_review ?? false, reason: check?.reason }];
  });
  return {
    healthy: ids.size > 0 && !unconfirmed.length, products: products.length, capabilities: capabilities.length,
    plan_references: planFacts.length, checked: ids.size, confirmed: ids.size - unconfirmed.length, unconfirmed,
  };
}

/** Exercise the same bounded source reader as products compare. Record coverage without copying page content. */
export async function auditResearch(fetcher: Fetcher, index: ProductIndex, now: string) {
  const remaining = index.products.values();
  const rows: { slug: string; excerpts: number; related_excerpts: number; pages_read: number; pages_unavailable: number }[] = [];
  const query = localQuery(undefined);
  // Each of the four workers finishes one product before taking the next from the shared iterator.
  function worker() {
    return readInOrder(remaining, async product => {
      const result = await researchProduct(fetcher, product, index, query, now);
      const ok = result.pages.filter(page => page.status === "ok").length;
      rows.push({ slug: product.slug, excerpts: result.excerpts.length, related_excerpts: result.related_excerpts.length,
        pages_read: ok, pages_unavailable: result.pages.length - ok });
    });
  }
  await Promise.all(Array.from({ length: Math.min(4, index.products.length) }, worker));
  rows.sort((a, b) => a.slug < b.slug ? -1 : Number(a.slug > b.slug));
  return { checked: rows.length, with_excerpts: rows.filter(row => row.excerpts > 0).length,
    related_only: rows.filter(row => row.excerpts === 0 && row.related_excerpts > 0).map(row => row.slug),
    without_excerpts: rows.filter(row => row.excerpts === 0 && row.related_excerpts === 0).map(row => row.slug), rows };
}

export function monitoredIndexSource(source: ReturnType<typeof indexHealth>["sources"][number]) {
  let health_problem: string | null = null;
  if (source.needs_review) {
    health_problem = source.status === "ok" && source.origin === "live" ? "index_shrank" : source.reason ?? "index_needs_review";
  }
  return { ...source, health_problem };
}

// Dated count in docs/eval/product-coverage.md. Use the same 75% review threshold as the product indexes.
const BLOG_URLS_ON_2026_12_12 = 3716;

function publicationProblem(window: SourceWindow, previousBlogUrls: number): string | null {
  if (window.status !== "ok") return window.reason ?? "incomplete_read";
  if (!window.examined) return "no_entries";
  if (window.source === "wrangler") return null;
  const archive = window.archive;
  if (window.source === "changelog") {
    if (archive?.kind !== "changelog_pages" || !archive.pages_read || archive.pages_read !== archive.pages_requested) return "changelog_archive_unread";
    return null;
  }
  if (archive?.kind !== "blog_sitemaps" || !archive.sitemaps_complete || !archive.english_urls) return "blog_inventory_unverified";
  if (archive.english_urls < previousBlogUrls * 0.75) return "blog_inventory_shrank";
  if (!archive.articles_read || archive.articles_requested !== archive.articles_read) return "blog_archive_articles_unread";
  return window.body_search?.records_with_body ? null : "blog_prose_unread";
}

function publicationTime(date: string): number {
  const iso = /^(\d{4}-\d\d-(\d\d))(?=T|$)/.exec(date);
  if (iso) {
    const day = new Date(iso[1] + "T00:00:00Z");
    return day.getUTCDate() === Number(iso[2]) ? Date.parse(date) : Number.NaN;
  }
  const named = /\b(?:(\d{1,2}) [A-Z][a-z]{2} \d{4}|[A-Z][a-z]{2} (\d{1,2}), \d{4})\b/.exec(date);
  if (!named) return Number.NaN;
  const midnight = new Date(named[0] + " 00:00:00 GMT");
  if (midnight.getUTCDate() !== Number(named[1] ?? named[2])) return Number.NaN;
  return date === named[0] ? midnight.getTime() : Date.parse(date);
}

function newestSampledDay(items: SourceWindow["items"]): string | null {
  let latest = -Infinity;
  for (const { date } of items) {
    if (!date) continue;
    const value = publicationTime(date);
    if (Number.isFinite(value)) latest = Math.max(latest, value);
  }
  return Number.isFinite(latest) ? new Date(latest).toISOString().slice(0, 10) : null;
}

/** The scheduled check measures the archive and the reader. An HTTP success alone does not exercise either. */
export function publicationHealth(windows: SourceWindow[], previousBlogUrls = BLOG_URLS_ON_2026_12_12) {
  const sources = windows.map(window => {
    const { items, ...coverage } = window;
    return { ...coverage, newest_sampled_publication_day: newestSampledDay(items), health_problem: publicationProblem(window, previousBlogUrls) };
  });
  const missing_sources = (["changelog", "blog", "wrangler"] as const).filter(name => !sources.some(s => s.source === name));
  const healthy = missing_sources.length === 0 && sources.every(source => source.health_problem === null);
  return { healthy, history_complete: false, blog_url_reference_count: previousBlogUrls, missing_sources, sources };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const now = new Date().toISOString();
  const fetcher = httpFetcher();
  const [snapshot, live, windows] = await Promise.all([
    readProductIndex(fetcher, { now, offline: true }),
    readProductIndex(fetcher, { now }),
    readPublicationWindows(fetcher, "", { archive: true }),
  ]);
  const report = indexHealth(snapshot, live);
  const full = process.argv.includes("--evidence");
  const evidence = full ? await auditResearch(fetcher, live, now) : undefined;
  const catalog = full ? await auditCatalog(fetcher, now) : undefined;
  const publications = publicationHealth(windows);
  const healthy = report.healthy && publications.healthy && (catalog?.healthy ?? true);
  process.stdout.write(JSON.stringify({ ...report, sources: report.sources.map(monitoredIndexSource), healthy, indexes_healthy: report.healthy, checked_at: now, publications, evidence, catalog }, null, 2) + "\n");
  if (!healthy) process.exitCode = 1;
}
