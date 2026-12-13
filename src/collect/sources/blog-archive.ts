import sax from "sax";
import { z } from "zod";
import { type Fetcher, readInOrder } from "../../core/io.ts";
import { digestText } from "../../core/canonical.ts";
import { markdownBody, wholeTokenPrefix } from "./publication-body.ts";
import { EXCERPT_WINDOW, type Publication, publicationMetadata } from "./publication-formats.ts";
import { issue, type ReadCounts, readPage } from "./publication-read.ts";
import { isShareableSourceUrl } from "./public-text.ts";

const SITE = "https://blog.cloudflare.com/";
const INDEX = SITE + "sitemap.xml";
const SHARDS = 8;
const URLS_PER_SHARD = 2500;
const RECENT_ARTICLES = 12;
const MATCHING_ARTICLES = 12;
const CONTINUATION_ARTICLES = RECENT_ARTICLES + MATCHING_ARTICLES;
const SHARD_URL = /^https:\/\/blog\.cloudflare\.com\/sitemap-posts(?:-[1-9]\d{0,4})?\.xml$/;
const OTHER_SITEMAP = /^https:\/\/blog\.cloudflare\.com\/sitemap-[a-z][a-z0-9-]*\.xml$/;
const LANGUAGE_URL = /^https:\/\/blog\.cloudflare\.com\/[a-z]{2}-[a-z]{2}\//i;
const ARTICLE_URL = /^https:\/\/blog\.cloudflare\.com\/[a-z0-9][a-z0-9._-]{0,250}\/?$/i;
const ISO_DATE = /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d))?$/;
const calendarDay = z.iso.date();
const bad = () => { throw new Error("unreadable publication format"); };

interface Locator { loc: string; lastmod: string }
interface Sitemap { rows: Locator[]; limited: boolean }

/** Only direct loc and lastmod fields count. The image and translation elements have their own URLs. */
function parseSitemap(body: string, index: boolean): Sitemap {
  const root = index ? "sitemapindex" : "urlset";
  const child = index ? "sitemap" : "url";
  const limit = index ? 256 : URLS_PER_SHARD;
  const stack: string[] = [];
  const rows: Locator[] = [];
  const options = { position: false, strictEntities: true };
  const parser = sax.parser(true, options);
  let row: Locator | null = null;
  let limited = false;
  parser.ondoctype = bad;
  parser.onerror = bad;
  parser.onopentag = ({ name }) => {
    stack.push(name);
    if (stack.length > 32 || (stack.length === 1 && name !== root)) bad();
    if (stack.length === 2) {
      if (name !== child) bad();
      if (rows.length < limit) row = { loc: "", lastmod: "" };
      else limited = true;
    }
  };
  const text = (chunk: string) => {
    const field = stack[2];
    if (!row || stack.length !== 3 || (field !== "loc" && field !== "lastmod")) return;
    row[field] += chunk.slice(0, 513 - row[field].length);
  };
  parser.ontext = text;
  parser.oncdata = text;
  parser.onclosetag = () => {
    if (row && stack.length === 2) {
      rows.push({ loc: row.loc.length > 512 ? "" : row.loc.trim(), lastmod: row.lastmod.length > 512 ? "" : row.lastmod.trim() });
      row = null;
    }
    stack.pop();
  };
  parser.write(body).close();
  if (!rows.length) bad();
  return { rows, limited };
}

// Recheck each HTTP response. Keep only a bounded copy of the extracted fields, never the XML or a search result.
const parsedShards = new Map<string, string>();
function parseShard(body: string): Sitemap {
  if (!body.isWellFormed()) return parseSitemap(body, false);
  const key = digestText(body);
  const hit = parsedShards.get(key);
  if (hit) return JSON.parse(hit) as Sitemap;
  const parsed = parseSitemap(body, false);
  const fields = JSON.stringify(parsed);
  if (!parsed.limited && fields.length <= 256 * 1024) {
    if (parsedShards.size >= SHARDS) parsedShards.delete(parsedShards.keys().next().value!);
    parsedShards.set(key, fields);
  }
  return parsed;
}

function timestamp(value: string): number | null {
  if (!ISO_DATE.test(value) || !calendarDay.safeParse(value.slice(0, 10)).success) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function article(body: string, url: string): Publication {
  const metadata = publicationMetadata(body);
  if (metadata?.fields.url !== url) return bad();
  const m = metadata.fields;
  if (typeof m.headline !== "string" || !m.headline.trim() || m.headline.length > 2000 || typeof m.description !== "string" ||
    typeof m.datePublished !== "string" || timestamp(m.datePublished) === null) return bad();
  return { key: url, url, title: m.headline, excerpt: wholeTokenPrefix(m.description, EXCERPT_WINDOW), date: m.datePublished, body: markdownBody(body.slice(0, metadata.start), m.headline) };
}

export interface BlogArchive {
  kind: "blog_sitemaps";
  page: number;
  next_page: number | null;
  continuation_article_limit: number;
  shard_limit: number;
  urls_per_shard_limit: number;
  shards_listed: number | null;
  shards_read: number;
  sitemaps_complete: boolean;
  english_urls: number | null;
  undated_urls: number;
  recent_article_limit: number;
  matching_slug_limit: number;
  articles_requested: number;
  articles_read: number;
  articles_unread: number | null;
  article_scope: "headline_description_and_body";
}

function shardUrls(sitemap: Sitemap, archive: BlogArchive, counts: ReadCounts): string[] {
  const urls = new Set<string>();
  for (const { loc } of sitemap.rows) {
    if (SHARD_URL.test(loc)) {
      if (urls.has(loc)) issue(counts, "blog_sitemap_index", "repeated_page");
      urls.add(loc);
    } else if (!OTHER_SITEMAP.test(loc)) issue(counts, "blog_sitemap_index", "unreadable_entries");
  }
  archive.shards_listed = urls.size;
  if (!urls.size) issue(counts, "blog_sitemap_index", "unreadable_format");
  if (sitemap.limited || urls.size > SHARDS) issue(counts, "blog_sitemap_index", "archive_limit");
  return [...urls].slice(0, SHARDS);
}

function addLocators(sitemap: Sitemap, locators: Map<string, number | null>, counts: ReadCounts): void {
  if (sitemap.limited) issue(counts, "blog_sitemap_shard", "archive_limit");
  for (const { loc, lastmod } of sitemap.rows) {
    if (LANGUAGE_URL.test(loc)) continue;
    if (!ARTICLE_URL.test(loc) || !isShareableSourceUrl(loc)) {
      issue(counts, "blog_sitemap_shard", "unreadable_entries");
      continue;
    }
    const url = loc.endsWith("/") ? loc : loc + "/";
    const modified = timestamp(lastmod);
    const previous = locators.get(url);
    if (previous === undefined || (modified ?? -1) > (previous ?? -1)) locators.set(url, modified);
  }
}

function compareUrls(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

async function inventory(fetcher: Fetcher, counts: ReadCounts, archive: BlogArchive) {
  const locators = new Map<string, number | null>();
  const map = await readPage(fetcher, counts, "blog_sitemap_index", INDEX, body => parseSitemap(body, true));
  if (!map) return locators;
  const seen = new Set<string>();
  await readInOrder(shardUrls(map, archive, counts).values(), async url => {
    const part = await readPage(fetcher, counts, "blog_sitemap_shard", url, parseShard);
    if (!part) return;
    const fingerprint = digestText(part.rows.map(row => row.loc).sort(compareUrls).join("\n"));
    if (seen.has(fingerprint)) {
      issue(counts, "blog_sitemap_shard", "repeated_page");
      return;
    }
    seen.add(fingerprint);
    archive.shards_read++;
    addLocators(part, locators, counts);
  });
  archive.sitemaps_complete = archive.shards_read > 0 && !counts.issues.some(i => i.surface === "blog_sitemap_index" || i.surface === "blog_sitemap_shard");
  if (archive.sitemaps_complete) archive.english_urls = locators.size;
  return locators;
}

function articleSelection(locators: Map<string, number | null>, feedUrls: ReadonlySet<string>, term: string | string[], page: number) {
  const candidates = [...locators].filter(([url]) => !feedUrls.has(url)).sort(([a, am], [b, bm]) => (bm ?? -1) - (am ?? -1) || compareUrls(a, b));
  const recent = candidates.slice(0, RECENT_ARTICLES);
  const phrases = [term].flat().map(t => t.toLowerCase().trim().replace(/[\s._-]+/g, " ")).filter(Boolean);
  const rest = candidates.slice(RECENT_ARTICLES);
  // Reserve one existing sitemap URL per topic before filling the rest in date order.
  const preferred = new Set<number>();
  const slugs = rest.map(([url]) => url.slice(SITE.length, -1).toLowerCase().replace(/[._-]+/g, " "));
  for (const phrase of phrases) {
    const at = slugs.findIndex(slug => slug.includes(phrase));
    if (at >= 0) preferred.add(at);
    if (preferred.size === MATCHING_ARTICLES) break;
  }
  for (let i = 0; i < slugs.length && preferred.size < MATCHING_ARTICLES; i++) {
    if (phrases.some(phrase => slugs[i]!.includes(phrase))) preferred.add(i);
  }
  const first = [...recent, ...rest.filter((_, i) => preferred.has(i))];
  if (page === 1) return { candidates, selected: first, nextPage: first.length < candidates.length ? 2 : null };
  const remaining = rest.filter((_, i) => !preferred.has(i));
  const start = (page - 2) * CONTINUATION_ARTICLES;
  const end = start + CONTINUATION_ARTICLES;
  return { candidates, selected: remaining.slice(start, end), nextPage: end < remaining.length ? page + 1 : null };
}

export async function readBlogArchive(fetcher: Fetcher, counts: ReadCounts, feedUrls: ReadonlySet<string>, term: string | string[], page: number) {
  const archive: BlogArchive = {
    kind: "blog_sitemaps", page, next_page: null, continuation_article_limit: CONTINUATION_ARTICLES, shard_limit: SHARDS, urls_per_shard_limit: URLS_PER_SHARD, shards_listed: null, shards_read: 0, sitemaps_complete: false,
    english_urls: null, undated_urls: 0, recent_article_limit: RECENT_ARTICLES, matching_slug_limit: MATCHING_ARTICLES,
    articles_requested: 0, articles_read: 0, articles_unread: null, article_scope: "headline_description_and_body",
  };
  const locators = await inventory(fetcher, counts, archive);
  archive.undated_urls = [...locators.values()].filter(t => t === null).length;
  const { candidates, selected, nextPage } = articleSelection(locators, feedUrls, term, page);
  archive.next_page = nextPage;
  archive.articles_requested = selected.length;
  const records: Publication[] = [];
  const batchSize = 3;
  const offsets = Array.from({ length: Math.ceil(selected.length / batchSize) }, (_, i) => i * batchSize);
  await readInOrder(offsets.values(), async at => {
    const batch = await Promise.all(selected.slice(at, at + batchSize).map(([url]) =>
      readPage(fetcher, counts, "blog_article", url, body => article(body, url))));
    for (const record of batch) if (record) records.push(record);
  });
  archive.articles_read = records.length;
  if (archive.english_urls !== null) archive.articles_unread = candidates.length - records.length;
  return { archive, records };
}
