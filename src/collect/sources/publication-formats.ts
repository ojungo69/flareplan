import sax from "sax";
import { HIDDEN, markdownLines, toPlainText } from "./markdown.ts";
import { BODY_INPUT_LIMIT, type BodyText, rssBody, wholeTokenPrefix } from "./publication-body.ts";

export const CHANGELOG = "https://developers.cloudflare.com/changelog/";
export const BLOG = "https://blog.cloudflare.com/rss/";
export const WRANGLER = "https://raw.githubusercontent.com/cloudflare/workers-sdk/main/packages/wrangler/CHANGELOG.md";
export const SCAN_LIMIT = 500;
export const DISPLAY_LIMIT = 5;
export const EXCERPT_WINDOW = 4000;

export interface Publication {
  key: string;
  title: string;
  url: string;
  excerpt: string;
  date?: string;
  body?: BodyText;
}
export type RecordRead = Publication | null;
type Heading = (line: string, previous: string) => RecordRead | undefined;

// The raw source stays outside Actions and findings. Limit links to article paths on the source's own site.
const blogLink = /^https:\/\/blog\.cloudflare\.com\/(?:[a-z0-9][a-z0-9._-]*\/){1,5}$/i;
// Changelog slugs preserve case and include identifiers and versions such as v4.1.
const changelogLink = /^https:\/\/developers\.cloudflare\.com\/changelog\/post\/[a-zA-Z0-9][\w-]*(?:\.[a-zA-Z0-9][\w-]*)*\/$/;
const changelogDate = /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/;
export const cleanText = (text: string) => toPlainText(text).replace(HIDDEN, "").replace(/\s+/g, " ").trim();

export function changelogHeading(line: string, previous: string): RecordRead | undefined {
  if (!line.startsWith("[<h2>")) return undefined;
  const link = /^\[<h2>(.{1,1000})<\/h2>\]\(([^)\s]{1,300})\)$/.exec(line);
  if (!link || !changelogLink.test(link[2]!)) return null;
  const date = changelogDate.test(previous) ? previous : undefined;
  return { title: link[1]!, url: link[2]!, key: link[2]!, excerpt: "", date };
}

export function wranglerHeading(line: string): RecordRead | undefined {
  if (!/^## \d/.test(line)) return undefined;
  const release = /^## (\d+\.\d+\.\d+(?:[-+][a-z0-9.+-]{1,64})?)( \[DEPRECATED\])?$/i.exec(line);
  return release ? { title: "Wrangler " + release[1] + (release[2] ?? ""), url: WRANGLER, key: release[1]!, excerpt: "" } : null;
}

/** A standalone Changelog date belongs to the next heading. Keep it as prose if followed by ordinary text. */
function* sectionLines(body: string, heading: Heading) {
  let previous = "";
  let pendingDate = "";
  for (const { line, code } of markdownLines(body)) {
    if (code) continue;
    const trimmed = line.trimEnd();
    if (!trimmed && pendingDate) continue;
    const next = heading(trimmed, previous);
    if (pendingDate && next === undefined) yield { line: pendingDate, next: undefined };
    pendingDate = heading === changelogHeading && changelogDate.test(trimmed) ? trimmed : "";
    previous = trimmed || previous;
    if (!pendingDate) yield { line, next };
  }
  if (pendingDate) yield { line: pendingDate, next: undefined };
}

/** A heading owns only the lines up to the next entry. One extra record signals the scan limit. */
export function sections(body: string, heading: Heading): RecordRead[] {
  const records: RecordRead[] = [];
  let current: RecordRead = null;
  for (const { line, next } of sectionLines(body, heading)) {
    if (next !== undefined) {
      records.push(next);
      if (records.length > SCAN_LIMIT) break;
      current = next;
    } else if (current) {
      const room = EXCERPT_WINDOW - current.excerpt.length;
      current.excerpt += line.length < room ? line + "\n" : wholeTokenPrefix(line, room);
      if (line.length >= room) current = null;
    }
  }
  return records;
}

/** RSS text and CDATA are data. Only direct fields of channel/item are read, even if an article embeds XML. */
export function blogItems(body: string): RecordRead[] {
  const records: RecordRead[] = [];
  const stack: string[] = [];
  let fields: Map<string, string> | null = null;
  const truncated = new Set<string>();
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
    if (!fields || stack.length !== 4 || !key || !["title", "link", "guid", "description", "pubDate", "content:encoded"].includes(key)) return;
    const previous = fields.get(key) ?? "";
    const limit = key === "content:encoded" ? BODY_INPUT_LIMIT : EXCERPT_WINDOW;
    if (previous.length + value.length > limit) truncated.add(key);
    fields.set(key, previous + value.slice(0, limit - previous.length));
  };
  parser.ontext = text;
  parser.oncdata = text;
  parser.onclosetag = () => {
    if (fields && stack.length === 3) {
      const title = fields.get("title")?.trim();
      const url = fields.get("link")?.trim();
      const valid = title && url && url.length <= 300 && blogLink.test(url) && !["title", "link", "guid", "pubDate"].some(k => truncated.has(k));
      const markup = fields.get("content:encoded");
      const body = markup ? rssBody(markup, truncated.has("content:encoded")) : undefined;
      const excerpt = wholeTokenPrefix(fields.get("description") ?? "", EXCERPT_WINDOW, truncated.has("description"));
      records.push(valid ? { title, url, body, key: fields.get("guid")?.trim() || url, excerpt, date: fields.get("pubDate")?.trim() } : null);
      fields = null;
      truncated.clear();
    }
    stack.pop();
  };
  parser.write(body).close();
  return records;
}

/** Cloudflare's Markdown renderer ends each Blog article and paginated Changelog page with its own JSON-LD. */
export function publicationMetadata(body: string): { fields: Record<string, unknown>; start: number } | null {
  const marker = "\n```json\n";
  const fence = "\n```";
  const start = body.lastIndexOf(marker);
  if (start < 0) return null;
  const tail = body.slice(start + marker.length).trimEnd();
  if (tail.length > 64 * 1024 || !tail.endsWith(fence)) return null;
  try {
    const fields: unknown = JSON.parse(tail.slice(0, -fence.length));
    if (!fields || typeof fields !== "object" || !("@type" in fields) || fields["@type"] !== "BlogPosting" ||
      !("url" in fields) || typeof fields.url !== "string") return null;
    return { fields: fields as Record<string, unknown>, start };
  } catch {
    return null;
  }
}
