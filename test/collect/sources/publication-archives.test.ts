import sax from "sax";
import { expect, it, vi } from "vitest";
import type { Fetcher } from "../../../src/core/io.ts";
import { fixtureFetcher } from "../../../src/collect/sources/fetcher.ts";
import { readPublicationWindows } from "../../../src/collect/sources/publications.ts";

const site = "https://blog.cloudflare.com/";
const changelog = "https://developers.cloudflare.com/changelog/";
const wrangler = "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/packages/wrangler/CHANGELOG.md";
const rss = site + "rss/";
const index = site + "sitemap.xml";
const shard = site + "sitemap-posts.xml";
const older = site + "older-storage/";
const recent = site + "latest-article/";
const first = site + "rss-entry/";
const date = "2026-10-03T10:00:00.000Z";
const metadata = (url: string, headline: string, description: string) =>
  "# " + headline + "\n\n```json\n" + JSON.stringify({ "@context": "https://schema.org", "@type": "BlogPosting", url, headline, description, datePublished: date }) + "\n```";
const sitemap = (urls: string[], root = "urlset") => {
  const tag = root === "urlset" ? "url" : "sitemap";
  return `<${root}>` + urls.map(url => `<${tag}><loc>${url}</loc><lastmod>2026-12-01T12:00:00.000Z</lastmod></${tag}>`).join("") + `</${root}>`;
};
const post = (id: number) => `Nov 1, 2026\n\n[<h2>Storage update ${id}</h2>](${changelog}post/2026-11-01-sample-${id}/)\n\nObject storage release.`;
const changelogPage = (page: number, id = page) => post(id) + "\n\n```json\n" + JSON.stringify({
  "@type": "BlogPosting", url: page === 1 ? changelog : changelog + page + "/",
}) + "\n```";
const base = {
  [rss]: `<rss><channel><item><title>Storage RSS launch</title><link>${first}</link><guid>example-guid</guid></item></channel></rss>`,
  [changelog]: changelogPage(1), [changelog + "2/"]: changelogPage(2), [changelog + "3/"]: changelogPage(3), [changelog + "4/"]: changelogPage(4),
  [wrangler]: "## 4.3.0\n\nStorage release.",
  [index]: sitemap([site + "sitemap-tags.xml", shard], "sitemapindex"),
  [shard]: sitemap([recent, older.slice(0, -1), first.slice(0, -1), site + "ja-jp/older-storage"]),
  [recent]: metadata(recent, "A new release", "Storage metadata from the article."),
  [older]: metadata(older, "A storage launch", "Details about the older release."),
};
async function research(term: string, pages: Record<string, string> = base, options: Parameters<typeof readPublicationWindows>[2] = { archive: true }, override?: Fetcher) {
  const reads: string[] = [];
  const fetcher = override ?? fixtureFetcher(pages);
  const windows = await readPublicationWindows(url => { reads.push(url.href); return fetcher(url); }, term, options);
  return { reads, windows, blog: windows.find(w => w.source === "blog")!, changes: windows.find(w => w.source === "changelog")! };
}

it("preserves version numbers, case and underscores in current and archived Changelog links", async () => {
  const names = ["orbit-v4.1-flash", "Orbit-v5.12.0", "Orbit_reports", "orbit_reports"];
  const pages: Record<string, string> = { ...base };
  const expected = names.map((name, i) => {
    const number = i + 1;
    const page = number === 1 ? changelog : changelog + number + "/";
    pages[page] = changelogPage(number).replace("sample-" + number, name);
    return changelog + "post/2026-11-01-" + name + "/";
  });
  const { changes, reads } = await research("storage", pages);
  expect(changes).toMatchObject({ status: "ok", primary_status: "ok", matched: 4, skipped: 0, issues: [] });
  expect(changes.items.map(row => row.url)).toEqual(expected);
  expect(new Set(changes.items.map(row => row.stable_id)).size).toBe(4);
  expect(reads.some(url => url.startsWith(changelog + "post/"))).toBe(false);
});

it.each([".hidden", "update.", "bad..slug", "nested/path", "update?next=1", "update#other", "bad%20link"])(
  "keeps a malformed Changelog path partial alongside a valid release (%s)", async name => {
    const invalid = post(2).replace("2026-11-01-sample-2", name);
    const pages = { ...base, [changelog]: invalid + "\n\n" + changelogPage(1).replace("sample-1", "orbit-v4.1") };
    const { changes } = await research("storage", pages, { archive: false });
    expect(changes).toMatchObject({
      status: "partial", primary_status: "partial", examined: 2, skipped: 1, matched: 1,
      issues: [{ surface: "primary", reason: "unreadable_entries", count: 1 }],
      items: [{ url: changelog + "post/2026-11-01-orbit-v4.1/" }],
    });
  });

it("reads the current sitemap every time and reuses parsing only for identical public XML", async () => {
  const a = site + "demo-archive-one/";
  const b = site + "demo-archive-two/";
  const pages = { ...base, [shard]: sitemap([a]), [a]: metadata(a, "First demo", "Example"),
    [b]: metadata(b, "Next demo", "Example") };
  const spy = vi.spyOn(sax, "parser");
  try {
    const firstRead = await research("demo", pages);
    const calls = spy.mock.calls.length;
    spy.mockClear();
    const same = await research("demo", pages);
    expect(spy.mock.calls.length).toBeLessThan(calls);
    expect(same.reads).toEqual(firstRead.reads);
    expect(same.reads).toContain(shard);
    expect(same.blog).toEqual(firstRead.blog);
    const changed = await research("demo", { ...pages, [shard]: sitemap([b]) });
    expect(changed.reads).toContain(b);
    expect(changed.reads).not.toContain(a);
    const unreadable = await research("demo", { ...pages, [shard]: "<urlset>" });
    expect(unreadable.blog.status).toBe("partial");
    expect(unreadable.reads).not.toContain(b);
  } finally {
    spy.mockRestore();
  }
});

it("reads older Changelog pages and Blog articles listed outside RSS, preserving source dates and coverage", async () => {
  const { reads, blog, changes } = await research("storage");
  expect(blog).toMatchObject({ status: "ok", primary_status: "ok", history_complete: false, examined: 3, matched: 3, pages_read: 5, pages_requested: 5, issues: [],
    archive: { kind: "blog_sitemaps", shards_listed: 1, shards_read: 1, english_urls: 3, articles_requested: 2, articles_read: 2, articles_unread: 0, article_scope: "headline_description_and_body" } });
  expect(changes).toMatchObject({ status: "ok", examined: 4, archive: { kind: "changelog_pages", page_limit: 4, pages_read: 3, pages_requested: 3 } });
  expect(blog.items).toContainEqual(expect.objectContaining({ url: older, date, title: "A storage launch" }));
  expect(reads).not.toContain(first);
  expect(reads.some(url => url.includes("?") || url.includes("ja-jp") || url.includes("tags.xml"))).toBe(false);
});

it("keeps query-dependent requests inside the published article URLs and discloses eligible unread articles", async () => {
  const recentUrls = Array.from({ length: 18 }, (_, i) => site + "a-recent-" + i.toString().padStart(2, "0") + "/");
  const oldUrls = Array.from({ length: 20 }, (_, i) => site + "stored-wood-" + i.toString().padStart(2, "0") + "/");
  const all = [...recentUrls, ...oldUrls];
  const pages = { ...base, [shard]: sitemap(all), ...Object.fromEntries(all.map(url => [url, metadata(url, "A catalog release", "stored wood is available.")])) };
  const { blog, reads } = await research("stored wood", pages);
  expect(blog).toMatchObject({ status: "ok", matched: 24,
    archive: { english_urls: 38, articles_requested: 24, articles_read: 24, articles_unread: 14 } });
  expect(reads.filter(url => recentUrls.includes(url))).toHaveLength(12);
  expect(reads.filter(url => oldUrls.includes(url))).toHaveLength(12);
  expect(reads.every(url => Object.hasOwn(pages, url))).toBe(true);
  const unrelated = await research("unlisted phrase", pages);
  expect(unrelated.blog).toMatchObject({ status: "ok", history_complete: false, matched: 0, archive: { articles_read: 12, articles_unread: 26 } });
});

it("pages beyond recent and slug matches, including older body-only mentions when RSS fills the first display", async () => {
  const urls = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => site + prefix + i.toString().padStart(2, "0") + "/");
  const ordinary = urls("announcement-", 40);
  const boosted = urls("signal-", 14);
  const feed = urls("feed-", 8);
  const all = [...ordinary, ...boosted];
  const bodyOnly = new Set([ordinary[13], ordinary[38]]);
  const pages = {
    ...base, [shard]: sitemap([...all, ...feed].reverse()),
    [rss]: "<rss><channel>" + feed.map(url => `<item><title>Signal release</title><link>${url}</link></item>`).join("") + "</channel></rss>",
    ...Object.fromEntries(all.map(url => [url, metadata(url, "New release", "Overview").replace("\n\n```json", bodyOnly.has(url) ? "\n\nA signal in the body.\n\n```json" : "\n\n```json")])),
  };
  const page = (archivePage: number, publicationOffset = 0) => research("signal", pages, { archive: true, archivePage, publicationOffset });
  const firstPage = await page(1);
  expect(firstPage.blog).toMatchObject({ matched: 8, next_offset: 5, archive: { page: 1, next_page: 2, articles_requested: 24 } });
  expect(firstPage.blog.items.map(i => i.url)).toEqual(feed.slice(0, 5));
  const moreHits = await page(1, 5);
  expect(moreHits.blog).toMatchObject({ matched: 8, next_offset: null });
  expect(moreHits.blog.items.map(i => i.url)).toEqual(feed.slice(5));

  const second = await page(2);
  const last = await page(3);
  expect(second.blog).toMatchObject({ matched: 1, next_offset: null, items: [{ url: ordinary[13], matched_in: "body" }], archive: { page: 2, next_page: 3, articles_requested: 24 } });
  expect(last.blog).toMatchObject({ matched: 1, items: [{ url: ordinary[38], matched_in: "body" }], archive: { page: 3, next_page: null, articles_requested: 6 } });
  const articlesRead = [firstPage, second, last].flatMap(p => p.reads.filter(url => all.includes(url)));
  expect(articlesRead.toSorted()).toEqual(all.toSorted());
  expect((await page(4)).blog).toMatchObject({ matched: 0, items: [], archive: { page: 4, next_page: null, articles_requested: 0 } });
});

it("preserves headlines from healthy windows when pages repeat, a shard is denied and another article is malformed", async () => {
  const denied = site + "sitemap-posts-2.xml";
  const pages = { ...base, [index]: sitemap([shard, denied], "sitemapindex"), [changelog + "3/"]: changelogPage(3, 2), [older]: metadata(recent, "Wrong item", "Storage.") };
  const fixture = fixtureFetcher(pages);
  const { blog, changes } = await research("storage", pages, { archive: true }, u => u.href === denied
    ? Promise.resolve({ status: 403, contentType: "text/plain", body: "", finalUrl: u.href }) : fixture(u));
  expect(blog).toMatchObject({ status: "partial", matched: 2, primary_status: "ok", archive: { shards_listed: 2, shards_read: 1, articles_read: 1, english_urls: null, articles_unread: null } });
  expect(blog.issues).toEqual(expect.arrayContaining([
    { surface: "blog_sitemap_shard", reason: "access_denied", count: 1 }, { surface: "blog_article", reason: "unreadable_format", count: 1 },
  ]));
  expect(changes).toMatchObject({ status: "partial", matched: 3, issues: [{ surface: "changelog_page", reason: "repeated_page", count: 1 }] });
  expect(blog.items.map(i => i.url)).toEqual([first, recent]);
});

it("retains RSS hits when a sitemap truncates and archive hits when the latest feed is unavailable", async () => {
  const truncated = await research("storage", { ...base, [shard]: "<urlset><url><loc>" + older + "</loc></url>" });
  expect(truncated.blog).toMatchObject({ status: "partial", matched: 1, archive: { shards_read: 0, english_urls: null, articles_unread: null } });
  expect(truncated.reads).not.toContain(older);
  const deniedFeed = await research("storage", { ...base, [rss]: "unreadable", [first]: metadata(first, "Storage article", "") });
  expect(deniedFeed.blog).toMatchObject({ status: "partial", primary_status: "unavailable", matched: 3 });
});

it("reports the primary scan budget separately from archive reads and retains its limit on later pages", async () => {
  const feed = (count: number) => "<rss><channel>" + Array.from({ length: count }, (_, i) => `<item><title>Release ${i}</title><link>${site}sample-${i}/</link></item>`).join("") + "</channel></rss>";
  const pages = { ...base, [rss]: feed(500), [shard]: sitemap([first]), [first]: metadata(first, "Independent announcement", "") };
  const { blog } = await research("independent announcement", pages);
  expect(blog).toMatchObject({ examined: 501, primary_examined: 500, primary_scan_limited: false, scan_limited: false, matched: 1, items: [{ url: first }], archive: { articles_read: 1 } });
  const olderUrls = Array.from({ length: 13 }, (_, i) => `${site}older-${i.toString().padStart(2, "0")}/`);
  const last = olderUrls.at(-1)!;
  const continuation = { ...pages, [rss]: feed(501), [shard]: sitemap(olderUrls), [last]: metadata(last, "Independent announcement", "") };
  const second = await research("independent announcement", continuation, { archive: true, archivePage: 2 });
  expect(second.blog).toMatchObject({ examined: 1, primary_examined: 500, primary_scan_limited: true, scan_limited: true, matched: 1, items: [{ url: last }] });
  const next = await research("independent announcement", {
    ...continuation, [rss]: base[rss]!.replace("</item>", "<pubDate>2026-12-13</pubDate></item>"),
  }, { archive: true, archivePage: 2 });
  expect(next.blog).toMatchObject({ examined: 1, matched: 1, items: [{ url: last }],
    date_range: { dated: 2, newest_day: "2026-12-13", oldest_day: "2026-10-03" } });
});

it("uses real calendar dates for sitemap lastmod and article publication, including leap days across a timezone boundary", async () => {
  const impossible = "2026-02-30T23:00:00-08:00";
  const leap = "2024-02-29T23:00:00-08:00";
  const pages = { ...base, [shard]: sitemap([older, recent]).replace("2026-12-01T12:00:00.000Z", impossible).replace("2026-12-01T12:00:00.000Z", leap),
    [older]: base[older]!.replace(date, impossible), [recent]: base[recent]!.replace(date, leap) };
  const { blog } = await research("storage", pages);
  expect(blog).toMatchObject({ status: "partial", archive: { undated_urls: 1, articles_read: 1, articles_unread: 1 }, issues: [{ surface: "blog_article", reason: "unreadable_format", count: 1 }] });
  expect(blog.items.some(item => item.url === older)).toBe(false);
  expect(blog.items.find(item => item.url === recent)?.date).toBe(leap);
});

it("does not confuse latest-window success with full history and keeps an ordinary lookup bounded", async () => {
  const { blog, reads } = await research("storage", base, { archive: false });
  expect(new Set(reads)).toEqual(new Set([rss, changelog, wrangler]));
  expect(blog).toMatchObject({ history_complete: false, pages_requested: 1, pages_read: 1, primary_status: "ok" });
  expect(blog.archive).toBeUndefined();
});

it("matches visible article prose beyond the RSS summary and the archive metadata", async () => {
  const content = "<p>A short introduction.</p><p>Testing the frozen adapter during the release.</p><script>hidden sample term</script>";
  const pages = { ...base, [rss]: base[rss]!.replace("</item>", "<content:encoded><![CDATA[" + content + "]]></content:encoded></item>"),
    [older]: metadata(older, "Catalog changes", "A brief summary.").replace("\n\n```json", "\n\nThe frozen adapter ships today.\n\n```json") };
  const { blog } = await research("frozen adapter", pages);
  expect(blog.items.map(i => [i.url, i.matched_in])).toEqual([[first, "body"], [older, "body"]]);
  expect(blog.items.every(i => i.excerpt.includes("frozen adapter"))).toBe(true);
  expect(blog.body_search).toMatchObject({ character_limit: 16000, records_with_body: 2 });
  expect((await research("hidden sample term", pages)).blog.matched).toBe(0);
});

it("marks a Changelog page cut off after an otherwise readable entry as incomplete", async () => {
  const pages = { ...base, [changelog + "2/"]: post(2) + "\n\nSome of the remaining records were cut off." };
  expect((await research("storage", pages)).changes).toMatchObject({
    status: "partial", issues: [{ surface: "changelog_page", reason: "incomplete_page", count: 1 }],
  });
});

it("retains readable entries on a truncated Changelog front page and drops entries attributed to a different page", async () => {
  const pages = { ...base, [changelog]: post(1), [changelog + "2/"]: changelogPage(99, 2) };
  const { changes } = await research("storage", pages);
  expect(changes).toMatchObject({ primary_status: "partial", status: "partial", matched: 3, archive: { pages_read: 2 } });
  expect(changes.items.map(item => item.title)).toEqual(["Storage update 1", "Storage update 3", "Storage update 4"]);
  const latest = (await research("storage", { ...base, [changelog]: changelogPage(99, 1) }, { archive: false })).changes;
  expect(latest).toMatchObject({ primary_status: "unavailable", status: "unavailable", matched: 0, items: [] });
});

it("attributes the date immediately before a Changelog heading only to that entry", async () => {
  const grouped = post(1) + "\n\nDec 4, 2026\n\nA date in the article itself.\n\n" + changelogPage(1, 2).replace("Nov 1, 2026", "Dec 3, 2026");
  const pages = { ...base, [changelog]: grouped };
  const latest = await research("Dec 3, 2026", pages, { archive: false });
  expect(latest.changes.matched).toBe(0);
  const articles = (await research("", pages, { archive: false })).changes.items;
  expect(articles[0]?.excerpt).toContain("Dec 4, 2026");
  expect(articles[1]?.date).toBe("Dec 3, 2026");
});

it("reports sitemap limits, rejects repeated shards and retains results from independently readable surfaces", async () => {
  const shard2 = site + "sitemap-posts-2.xml";
  const pages = { ...base, [index]: sitemap([shard, shard2], "sitemapindex"), [shard2]: base[shard]! };
  const repeated = (await research("storage", pages)).blog;
  expect(repeated).toMatchObject({ status: "partial", archive: { sitemaps_complete: false, shards_read: 1 }, issues: [{ surface: "blog_sitemap_shard", reason: "repeated_page", count: 1 }] });
  const many = Array.from({ length: 2501 }, (_, i) => site + "ja-jp/article-" + i);
  const limited = (await research("storage", { ...base, [shard]: sitemap(many) })).blog;
  expect(limited).toMatchObject({ status: "partial", matched: 1, archive: { sitemaps_complete: false }, issues: [{ surface: "blog_sitemap_shard", reason: "archive_limit", count: 1 }] });
});

it("counts truncated bodies and excludes text in metadata, code, navigation, and inline hidden markup", async () => {
  const plain = "ordinary words ".repeat(1200);
  const markup = "<p style='display:none'>skip this phrase.</p><p>" + plain + "past the bound</p>";
  const pages = { ...base, [rss]: base[rss]!.replace("</item>", "<content:encoded><![CDATA[" + markup + "]]></content:encoded></item>"),
    [older]: metadata(older, "Catalog changes", "Short summary.").replace("# Catalog changes", "---\nlabel: skip this phrase\n---\n\n# Catalog changes\n\nVisible article.\n<style>skip this phrase</style>\n\n## Related tags\nskip this phrase") };
  const hidden = (await research("skip this phrase", pages)).blog;
  expect(hidden).toMatchObject({ matched: 0, body_search: { truncated_bodies: 1 } });
  expect((await research("past the bound", pages)).blog.matched).toBe(0);
});

it("does not attribute a substituted article response to the requested Blog URL", async () => {
  const get = fixtureFetcher(base);
  const { blog } = await research("storage", base, { archive: true }, async url => {
    const response = await get(url);
    return url.href === older ? { ...response, finalUrl: recent } : response;
  });
  expect(blog.status).toBe("partial");
  expect(blog.items.map(i => i.url)).not.toContain(older);
});

it.each([rss, shard])("rejects a substituted publication surface at %s", async substituted => {
  const get = fixtureFetcher(base);
  const { blog } = await research("storage", base, { archive: true }, async url => {
    const response = await get(url);
    return url.href === substituted ? { ...response, finalUrl: site + "other-resource/" } : response;
  });
  expect(blog.status).toBe("partial");
  expect(blog.issues).toContainEqual(expect.objectContaining({ reason: "unexpected_redirect" }));
  expect(blog.items.map(i => i.url)).not.toContain(substituted === rss ? first : older);
});

it("retains distinct URLs sharing one RSS GUID and exposes the collision", async () => {
  const fields = (url: string, title: string) => `<item><guid>reused-guid</guid><link>${url}</link><title>${title}</title></item>`;
  const pages = { ...base, [rss]: `<rss><channel>${fields(first, "First")}${fields(older, "Other announcement")}</channel></rss>` };
  const rows = await research("", pages, { archive: false });
  expect(rows.blog).toMatchObject({ matched: 2, primary_status: "partial", issues: [expect.objectContaining({ reason: "duplicate_id" })] });
  expect(rows.blog.items[0]!.id).toBe(rows.blog.items[1]!.id);
  expect(rows.blog.items[0]!.stable_id).not.toBe(rows.blog.items[1]!.stable_id);
  expect((await research("other announcement", pages, { archive: false })).blog.items.map(i => i.url)).toEqual([older]);
});

it("never parses clipped RSS identity fields or matches a contact fragment at a description boundary", async () => {
  const term = "uniqu";
  const detail = "word ".repeat(799) + term + "e-contact" + "@" + "example.invalid";
  const pages = { ...base, [rss]: base[rss]!.replace("</item>", `<description>${detail}</description></item>`), [older]: metadata(older, "Archive launch", detail) };
  expect((await research(term, pages)).blog.matched).toBe(0);
  const tooLong = { ...base, [rss]: base[rss]!.replace("example-guid", "sample-".repeat(700)) };
  expect((await research("storage", tooLong, { archive: false })).blog).toMatchObject({ status: "partial", skipped: 1, matched: 0 });
});
