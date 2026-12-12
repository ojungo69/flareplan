import { describe, expect, it } from "vitest";
import type { SourceWindow } from "../../src/collect/sources/publications.ts";
import { publicationHealth } from "../../scripts/product-index-health.ts";

const window = (source: SourceWindow["source"]): SourceWindow => ({
  source, status: "ok", primary_status: "ok", primary_examined: 20, primary_scan_limited: true, examined: 20, skipped: 0, matched: 20, scan_limited: true,
  history_complete: false, next_offset: null, pages_requested: 1, pages_read: 1, issues: [],
  items: [{ id: "example", stable_id: "example", matched_in: null, url: "https://blog.cloudflare.com/example/", title: "Synthetic article title", excerpt: "Synthetic article body" }],
});

function archiveWindows(): SourceWindow[] {
  const changelog = window("changelog");
  changelog.archive = { kind: "changelog_pages", page_limit: 4, pages_requested: 3, pages_read: 3 };
  const blog = window("blog");
  blog.body_search = { character_limit: 16000, records_with_body: 2, withheld_bodies: 0, truncated_bodies: 0 };
  blog.archive = { kind: "blog_sitemaps", shard_limit: 8, urls_per_shard_limit: 2500, shards_listed: 1, shards_read: 1,
    sitemaps_complete: true, english_urls: 25, undated_urls: 0, recent_article_limit: 12, matching_slug_limit: 12,
    continuation_article_limit: 24, page: 1, next_page: 2,
    articles_requested: 3, articles_read: 3, articles_unread: 2, article_scope: "headline_description_and_body" };
  return [changelog, blog, window("wrangler")];
}

describe("the scheduled announcement check", () => {
  it("tracks bounded source reads without retaining page text or implying full history", () => {
    const windows = archiveWindows();
    const report = publicationHealth(windows, 25);
    expect(report).toMatchObject({ healthy: true, history_complete: false,
      sources: expect.arrayContaining([expect.objectContaining({ source: "blog", status: "ok", examined: 20, scan_limited: true })]) });
    expect(JSON.stringify(report)).not.toContain("Synthetic article");
    expect(JSON.stringify(report)).not.toContain("https://blog.cloudflare.com/example/");
  });

  it("exposes the newest dated sample separately from read status and flags a sharp inventory drop", () => {
    const sources = archiveWindows();
    const blog = sources.find(s => s.source === "blog")!;
    const older = { ...blog.items[0]!, date: "Thu, 10 Dec 2026 14:02:57 GMT" };
    const newer = { ...blog.items[0]!, date: "2026-12-11T10:00:00Z" };
    blog.items = [older, { ...older, date: "unreadable" }, newer, { ...older, date: "Tue, 30 Feb 2027 10:00:00 GMT" }];
    const report = publicationHealth(sources, 25);
    expect(report.sources.find(s => s.source === "blog")).toMatchObject({ newest_sampled_publication_day: "2026-12-11" });
    expect(report.sources.find(s => s.source === "wrangler")).toMatchObject({ newest_sampled_publication_day: null });
    expect(publicationHealth(sources, 100)).toMatchObject({ healthy: false, sources: expect.arrayContaining([
      expect.objectContaining({ source: "blog", status: "ok", health_problem: "blog_inventory_shrank" }),
    ]) });
  });

  it("flags an unexercised archive, missing Blog prose or incomplete older Changelog pages", () => {
    expect(publicationHealth([window("changelog"), window("blog"), window("wrangler")], 25).healthy).toBe(false);
    const sources = archiveWindows();
    const changelog = sources[0]!.archive;
    const blog = sources[1]!.archive;
    if (changelog?.kind !== "changelog_pages" || blog?.kind !== "blog_sitemaps") throw Error("archive fixture required");
    blog.english_urls = 0;
    expect(publicationHealth(sources, 25).healthy).toBe(false);
    blog.english_urls = 25;
    blog.articles_read = 0;
    expect(publicationHealth(sources, 25).healthy).toBe(false);
    blog.articles_read = 3;
    sources[1]!.body_search!.records_with_body = 0;
    expect(publicationHealth(sources, 25).healthy).toBe(false);
    sources[1]!.body_search!.records_with_body = 2;
    changelog.pages_read = 0;
    expect(publicationHealth(sources, 25).healthy).toBe(false);
  });

  it("flags missing, partial and empty sources, while preserving coverage for the other sources", () => {
    const complete = archiveWindows();
    expect(publicationHealth(complete.slice(1), 25).healthy).toBe(false);
    expect(publicationHealth(complete.map(s => s.source === "blog" ? { ...s, examined: 0 } : s), 25).healthy).toBe(false);
    expect(publicationHealth(complete.map(s => s.source === "blog" ? { ...s, status: "partial" as const, skipped: 1 } : s), 25))
      .toMatchObject({ healthy: false, sources: expect.arrayContaining([expect.objectContaining({ source: "wrangler", status: "ok" })]) });
  });
});
