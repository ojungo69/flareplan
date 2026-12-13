import { digestText } from "../../core/canonical.ts";
import { type Fetcher, readInOrder } from "../../core/io.ts";
import { shownText, UNTRUSTED_TEXT_MAX } from "../../core/output.ts";
import { escapeRe } from "../../core/redact.ts";
import { type BlogArchive, readBlogArchive } from "./blog-archive.ts";
import { BODY_LIMIT, type PublicationLink, wholeTokenPrefix } from "./publication-body.ts";
import {
  BLOG, blogItems, CHANGELOG, changelogHeading, cleanText, DISPLAY_LIMIT, type Publication, publicationMetadata, type RecordRead,
  SCAN_LIMIT, sections, WRANGLER, wranglerHeading,
} from "./publication-formats.ts";
import { issue, type ReadCounts, type ReadReason, readPage, type ReadStatus, type Surface } from "./publication-read.ts";
import { isShareableSourceText, redactSourceText } from "./public-text.ts";
import { emptyRange, recordDay } from "./publication-time.ts";

export { DISPLAY_LIMIT, SCAN_LIMIT } from "./publication-formats.ts";

const changelogEntries = (body: string) => sections(body, changelogHeading);
const sources = [
  { source: "changelog", url: CHANGELOG, parse: changelogEntries },
  { source: "blog", url: BLOG, parse: blogItems },
  { source: "wrangler", url: WRANGLER, parse: (body: string) => sections(body, wranglerHeading) },
] as const;
const CHANGELOG_PAGES = 4;
type Source = (typeof sources)[number]["source"];
type MatchField = "title" | "excerpt" | "body" | null;
export type PublicationText = Pick<Publication, "title" | "url" | "excerpt" | "date"> & {
  stable_id: string; body: string; links: PublicationLink[];
};
interface Search {
  pattern: RegExp | null;
  offset: number;
  visit?: (source: Source, text: PublicationText) => void;
}

interface ChangelogArchive { kind: "changelog_pages"; page_limit: number; pages_requested: number; pages_read: number }
export interface PublicationOptions { archiveTopics?: string[]; archive?: boolean; archivePage?: number; publicationOffset?: number }
export interface SourceWindow extends ReadCounts {
  source: Source;
  status: ReadStatus;
  primary_status: ReadStatus;
  primary_examined: number;
  primary_scan_limited: boolean;
  reason?: ReadReason;
  history_complete: false;
  date_range?: ReturnType<typeof emptyRange>;
  examined: number;
  skipped: number;
  matched: number;
  next_offset: number | null;
  scan_limited: boolean;
  archive?: BlogArchive | ChangelogArchive;
  body_search?: { character_limit: number; records_with_body: number; truncated_bodies: number; withheld_bodies: number };
  items: { id: string; stable_id: string; title: string; url: string; excerpt: string; date?: string; matched_in: MatchField }[];
}

function safeText(text: string): string {
  const plain = redactSourceText(text);
  return isShareableSourceText(plain) ? plain : "";
}

// A Changelog tag row consists entirely of product badges immediately below the heading.
function tags(excerpt: string) {
  const line = excerpt.trimStart().split("\n", 1)[0]!;
  const badge = /\[([^\][\r\n]{1,200})\]\(([^()\s]{1,300})\)/g;
  if (line.replace(badge, "").trim()) return [];
  return [...line.matchAll(badge)].map(hit => ({ label: hit[1]!, url: hit[2]! }));
}

type Readable = Publication & { tags: PublicationLink[] };
function readable(record: RecordRead, source: Source): Readable | null {
  if (!record) return null;
  const title = safeText(cleanText(record.title));
  if (!title || !isShareableSourceText(record.url) || shownText(record.url) !== record.url) return null;
  const excerpt = safeText(cleanText(record.excerpt));
  const date = record.date && record.date.length <= 64 && isShareableSourceText(record.date) ? record.date : undefined;
  return { ...record, title, excerpt, date, tags: source === "changelog" && excerpt ? tags(record.excerpt) : [] };
}

function match(record: Publication, pattern: RegExp | null, body: string): { field: MatchField; excerpt: string; completeWords?: string } | null {
  if (!pattern) return { field: null, excerpt: record.excerpt || body };
  for (const [field, text] of [["title", record.title], ["excerpt", record.excerpt], ["body", body]] as const) {
    const hit = pattern.exec(text);
    if (!hit) continue;
    if (field === "title" && pattern.test(shownText(text))) return { field, excerpt: record.excerpt };
    const context = Math.min(70, UNTRUSTED_TEXT_MAX - hit[0].length);
    const start = Math.max(0, hit.index - context);
    const excerpt = shownText(text.slice(start, start + UNTRUSTED_TEXT_MAX));
    if (pattern.test(excerpt)) {
      // Preserve literal searches inside long tokens, but never use a clipped fragment as a product ID.
      const whole = wholeTokenPrefix(text.slice(start), UNTRUSTED_TEXT_MAX);
      const completeWords = start && !/\s/u.test(text[start - 1]!) ? whole.replace(/^\S+/, "") : whole;
      return { field, excerpt, completeWords: completeWords.trim() };
    }
  }
  return null;
}

function bodyForSearch(window: SourceWindow, record: Publication): string {
  const stats = window.body_search;
  if (!stats || !record.body) return "";
  if (record.body.truncated) stats.truncated_bodies++;
  const text = safeText(record.body.text);
  if (text) stats.records_with_body++;
  else if (record.body.text) stats.withheld_bodies++;
  return text;
}

interface Seen { keys: Set<string>; urls: Set<string> }

function unique(window: SourceWindow, raw: RecordRead, seen: Seen, surface: Surface): Readable | null {
  const record = readable(raw, window.source);
  if (!record) {
    window.skipped++;
    issue(window, surface, "unreadable_entries");
    return null;
  }
  if (window.source === "blog" && seen.urls.has(record.url)) return null;
  if (seen.keys.has(record.key)) {
    if (window.source !== "blog") return null;
    issue(window, surface, "duplicate_id");
  }
  seen.keys.add(record.key);
  seen.urls.add(record.url);
  return record;
}

function showMatch(window: SourceWindow, record: Readable, search: Search) {
  const body = bodyForSearch(window, record);
  const hit = match(record, search.pattern, body);
  if (!hit) return;
  window.matched++;
  const show = window.matched > search.offset && window.items.length < DISPLAY_LIMIT;
  if (!show && !search.visit) return;
  const id = digestText(window.source + "\n" + record.key);
  // The original RSS-based id remains usable. Its stable_id also identifies the article after it ages out of RSS.
  const stable_id = window.source === "blog" ? digestText("blog\n" + record.url) : id;
  const { title, url, date, excerpt } = record;
  const links = window.source === "blog" && body && body === record.body?.text ? record.body.links : record.tags;
  search.visit?.(window.source, { stable_id, title, url, date, excerpt: hit.completeWords ?? excerpt, body, links: links ?? [] });
  if (show) window.items.push({ id, stable_id, title, url, excerpt: hit.excerpt, date, matched_in: hit.field });
}

function collect(window: SourceWindow, records: RecordRead[], search: Search | undefined, seen: Seen, surface: Surface): number {
  const remaining = surface === "blog_article" ? records.length : SCAN_LIMIT - window.examined;
  if (records.length > remaining) window.scan_limited = true;
  let added = 0;
  for (const raw of records.slice(0, remaining)) {
    window.examined++;
    const record = unique(window, raw, seen, surface);
    if (!record) continue;
    added++;
    if (!search) continue;
    if (window.date_range) recordDay(window.date_range, record.date);
    showMatch(window, record, search);
  }
  return added;
}

function publicationPage(body: string, parse: (body: string) => RecordRead[], changelogUrl?: string) {
  const metadata = changelogUrl ? publicationMetadata(body) : null;
  if (metadata && metadata.fields.url !== changelogUrl) throw new Error("different Changelog page");
  const records = parse(metadata ? body.slice(0, metadata.start) : body);
  if (!records.length) throw new Error("no publication headings");
  return { records, complete: !changelogUrl || metadata !== null };
}

async function changelogArchive(fetcher: Fetcher, window: SourceWindow, search: Search, seen: Seen): Promise<ChangelogArchive> {
  const archive: ChangelogArchive = { kind: "changelog_pages", page_limit: CHANGELOG_PAGES, pages_requested: 0, pages_read: 0 };
  const urls = Array.from({ length: CHANGELOG_PAGES - 1 }, (_, i) => CHANGELOG + (i + 2) + "/");
  await readInOrder(urls.values(), async url => {
    archive.pages_requested++;
    const page = await readPage(fetcher, window, "changelog_page", url, body => publicationPage(body, changelogEntries, url));
    if (!page) return;
    const added = collect(window, page.records, search, seen, "changelog_page");
    if (!added && page.records.some(r => r && seen.keys.has(r.key))) issue(window, "changelog_page", "repeated_page");
    else if (!page.complete) issue(window, "changelog_page", "incomplete_page");
    else archive.pages_read++;
  });
  return archive;
}

function status(window: SourceWindow, primaryExamined = 0): ReadStatus {
  if (!window.issues.length) return "ok";
  return window.examined || primaryExamined ? "partial" : "unavailable";
}

/** A visitor sees sanitized matches before display pagination, never raw RSS, keys or markup. */
export function readPublicationWindows(fetcher: Fetcher, term: string, options: PublicationOptions = {}, visit?: Search["visit"]): Promise<SourceWindow[]> {
  const offset = options.publicationOffset ?? 0;
  const search = { pattern: term ? new RegExp(escapeRe(term), "iu") : null, offset, visit };
  const archivePage = options.archivePage ?? 1;
  return Promise.all(sources.map(async ({ source, url, parse }) => {
    const window: SourceWindow = {
      source, status: "ok", primary_status: "ok", primary_examined: 0, primary_scan_limited: false, history_complete: false,
      examined: 0, skipped: 0, matched: 0, next_offset: null, scan_limited: false,
      pages_requested: 0, pages_read: 0, issues: [], items: [], date_range: emptyRange(),
    };
    if (source === "blog") window.body_search = { character_limit: BODY_LIMIT, records_with_body: 0, truncated_bodies: 0, withheld_bodies: 0 };
    const seen: Seen = { keys: new Set(), urls: new Set() };
    const page = await readPage(fetcher, window, "primary", url, body => publicationPage(body, parse, source === "changelog" ? url : undefined));
    // Later Blog pages still verify RSS and exclude its URLs. Only this archive page contributes matches.
    const primary = options.archive && source === "blog" && archivePage > 1 ? { ...window, items: [] } : window;
    if (page) {
      collect(primary, page.records, primary === window ? search : undefined, seen, "primary");
      if (!page.complete) issue(window, "primary", "incomplete_page");
    }
    window.primary_status = status(primary);
    window.primary_examined = primary.examined;
    window.primary_scan_limited = primary.scan_limited;
    window.scan_limited = primary.scan_limited;
    if (options.archive && source === "changelog") window.archive = await changelogArchive(fetcher, window, search, seen);
    if (options.archive && source === "blog") {
      const extended = await readBlogArchive(fetcher, window, seen.urls, options.archiveTopics ?? term, archivePage);
      window.archive = extended.archive;
      collect(window, extended.records, search, seen, "blog_article");
    }
    window.status = status(window, window.primary_examined);
    if (offset + window.items.length < window.matched) window.next_offset = offset + window.items.length;
    if (window.issues.length) window.reason = window.issues[0]!.reason;
    return window;
  }));
}
