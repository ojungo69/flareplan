import sax from "sax";
import { digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import type { Fetcher } from "../../core/io.ts";
import { shownText } from "../../core/output.ts";
import { containsHomePath } from "../../core/paths.ts";
import { redactOutput } from "../../core/redact.ts";
import { fetchPage } from "./fetcher.ts";
import { HIDDEN, markdownLines, toPlainText } from "./markdown.ts";

const CHANGELOG = "https://developers.cloudflare.com/changelog/";
const BLOG = "https://blog.cloudflare.com/rss/";
const WRANGLER = "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/packages/wrangler/CHANGELOG.md";
export const SCAN_LIMIT = 500;
export const DISPLAY_LIMIT = 5;
const EXCERPT_WINDOW = 4000;

interface Publication {
  key: string;
  title: string;
  url: string;
  excerpt: string;
  date?: string;
}
type RecordRead = Publication | null;
type Heading = (line: string, previous: string) => RecordRead | undefined;

// The raw source stays outside Actions and findings. Limit links to article paths on the source's own site.
const blogLink = /^https:\/\/blog\.cloudflare\.com\/(?:[a-z0-9][a-z0-9._-]*\/){1,5}$/i;
const changelogLink = /^https:\/\/developers\.cloudflare\.com\/changelog\/post\/[a-z0-9][a-z0-9-]*\/$/;
const cleanText = (text: string) => toPlainText(text).replace(HIDDEN, "").replace(/\s+/g, " ").trim();

function changelogHeading(line: string, previous: string): RecordRead | undefined {
  if (!line.startsWith("[<h2>")) return undefined;
  const link = /^\[<h2>(.{1,1000})<\/h2>\]\(([^)\s]{1,300})\)$/.exec(line);
  if (!link || !changelogLink.test(link[2]!)) return null;
  const date = /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(previous) ? previous : undefined;
  return { title: link[1]!, url: link[2]!, key: link[2]!, excerpt: "", date };
}

function wranglerHeading(line: string): RecordRead | undefined {
  if (!/^## \d/.test(line)) return undefined;
  const release = /^## (\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]{1,64})?)( \[DEPRECATED\])?$/i.exec(line);
  return release ? { title: "Wrangler " + release[1] + (release[2] ?? ""), url: WRANGLER, key: release[1]!, excerpt: "" } : null;
}

/** A heading owns only the lines up to the next entry. One extra record signals the scan limit. */
function sections(body: string, heading: Heading): RecordRead[] {
  const records: RecordRead[] = [];
  let current: RecordRead = null;
  let previous = "";
  for (const { line, code } of markdownLines(body)) {
    if (code) continue;
    const trimmed = line.trimEnd();
    const next = heading(trimmed, previous);
    if (trimmed) previous = trimmed;
    if (next !== undefined) {
      records.push(next);
      if (records.length > SCAN_LIMIT) break;
      current = next;
    } else if (current && current.excerpt.length < EXCERPT_WINDOW) {
      current.excerpt += line.slice(0, EXCERPT_WINDOW - current.excerpt.length) + "\n";
    }
  }
  return records;
}

/** RSS text and CDATA are data. Only direct fields of channel/item are read, even if an article embeds XML. */
function blogItems(body: string): RecordRead[] {
  const records: RecordRead[] = [];
  const stack: string[] = [];
  let fields: Map<string, string> | null = null;
  const options = { position: false, strictEntities: true };
  const parser = sax.parser(true, options);
  const reject = () => { throw new Error("unsupported feed"); };
  parser.ondoctype = reject;
  parser.onerror = reject;
  parser.onopentag = ({ name }) => {
    stack.push(name);
    if (stack.length > 64) reject();
    if (stack.length === 3 && stack[0] === "rss" && stack[1] === "channel" && name === "item" && records.length <= SCAN_LIMIT) fields = new Map();
  };
  const text = (value: string) => {
    const key = stack[3];
    if (!fields || stack.length !== 4 || !key || !["title", "link", "guid", "description", "pubDate"].includes(key)) return;
    const previous = fields.get(key) ?? "";
    fields.set(key, previous + value.slice(0, EXCERPT_WINDOW - previous.length));
  };
  parser.ontext = text;
  parser.oncdata = text;
  parser.onclosetag = () => {
    if (fields && stack.length === 3) {
      const title = fields.get("title")?.trim();
      const url = fields.get("link")?.trim();
      const valid = title && url && url.length <= 300 && blogLink.test(url);
      records.push(valid ? { title, url, key: fields.get("guid")?.trim() || url, excerpt: fields.get("description") ?? "", date: fields.get("pubDate")?.trim() } : null);
      fields = null;
    }
    stack.pop();
  };
  parser.write(body).close();
  return records;
}

const sources = [
  { source: "changelog", url: CHANGELOG, parse: (body: string) => sections(body, changelogHeading) },
  { source: "blog", url: BLOG, parse: blogItems },
  { source: "wrangler", url: WRANGLER, parse: (body: string) => sections(body, wranglerHeading) },
] as const;

interface SourceWindow {
  source: (typeof sources)[number]["source"];
  status: "ok" | "partial" | "unavailable";
  reason?: "fetch_failed" | "size_limit" | "unreadable_format" | "unreadable_entries";
  examined: number;
  skipped: number;
  matched: number;
  scan_limited: boolean;
  items: { id: string; title: string; url: string; excerpt: string; date?: string }[];
}

function readable(record: RecordRead): Publication | null {
  if (!record) return null;
  const title = cleanText(record.title);
  if (!title || containsHomePath(title) || containsHomePath(record.url) || shownText(record.url) !== record.url) return null;
  const plain = cleanText(record.excerpt);
  const excerpt = containsHomePath(plain) ? "" : redactOutput(plain, { accountIds: [] });
  const date = record.date && record.date.length <= 64 && !containsHomePath(record.date) ? record.date : undefined;
  return { ...record, title, excerpt, date };
}

function collect(window: SourceWindow, records: RecordRead[], term: string): void {
  const seen = new Set<string>();
  window.scan_limited = records.length > SCAN_LIMIT;
  for (const raw of records.slice(0, SCAN_LIMIT)) {
    window.examined++;
    const record = readable(raw);
    if (!record) {
      window.skipped++;
      continue;
    }
    if (seen.has(record.key)) continue;
    seen.add(record.key);
    const { title, excerpt, url, date } = record;
    const at = excerpt.toLowerCase().indexOf(term);
    if (!title.toLowerCase().includes(term) && at < 0) continue;
    window.matched++;
    if (window.items.length < DISPLAY_LIMIT) {
      const id = digestText(window.source + "\n" + record.key);
      window.items.push({ id, title, url, excerpt: excerpt.slice(Math.max(0, at - 70)), date });
    }
  }
  if (window.skipped > 0) {
    window.status = "partial";
    window.reason = "unreadable_entries";
  }
}

export function readPublicationWindows(fetcher: Fetcher, term: string): Promise<SourceWindow[]> {
  return Promise.all(sources.map(async ({ source, url, parse }) => {
    const window: SourceWindow = { source, status: "ok", examined: 0, skipped: 0, matched: 0, scan_limited: false, items: [] };
    let body: string;
    try {
      body = (await fetchPage(fetcher, url)).body;
    } catch (error) {
      const tooLarge = error instanceof FlareplanError && error.info.got === "too_large";
      return { ...window, status: "unavailable", reason: tooLarge ? "size_limit" : "fetch_failed" };
    }
    try {
      const records = parse(body);
      if (records.length === 0) return { ...window, status: "unavailable", reason: "unreadable_format" };
      collect(window, records, term.toLowerCase());
      return window;
    } catch {
      return { ...window, status: "unavailable", reason: "unreadable_format" };
    }
  }));
}
