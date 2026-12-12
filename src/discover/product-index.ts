import { readFileSync } from "node:fs";
import { fetchPage } from "../collect/sources/fetcher.ts";
import { isShareableSourceText, redactSourceText } from "../collect/sources/public-text.ts";
import { isPortfolioCanonicalRedirect, PORTFOLIO_URL } from "../collect/sources/portfolio-url.ts";
import { FlareplanError } from "../core/errors.ts";
import { sha256Hex } from "../core/canonical.ts";
import { isPortfolioId, productHomeUrl } from "./product-id.ts";
import { markdownLines, projectQuote } from "../collect/sources/markdown.ts";
import type { Fetcher } from "../core/io.ts";
import { containsHomePath } from "../core/home-path.ts";
import { shownAsIs, shownText } from "../core/output.ts";
import { DIRECTORY_URL, isProductSlug, parseDirectoryDetails } from "./directory.ts";

const DOCS = "https://developers.cloudflare.com/";
export const LLMS_URL = DOCS + "llms.txt";
export { PORTFOLIO_URL };
const sourceUrls = { directory: DIRECTORY_URL, llms: LLMS_URL, portfolio: PORTFOLIO_URL };
export const INDEX_SOURCES = ["directory", "llms", "portfolio"] as const;
type SourceName = keyof typeof sourceUrls;

export interface Listing {
  slug: string;
  name: string;
  description: string;
  category?: string;
}
export interface IndexSource {
  source: SourceName;
  url: string;
  status: "ok" | "offline" | "partial" | "unavailable";
  origin: "live" | "packaged_snapshot";
  entries: number;
  skipped: number | null;
  as_of: string;
  checked_at: string | null;
  source_sha256?: string;
  reason?: "http_status" | "fetch_failed" | "unrecognized_layout" | "unreadable_entries";
}
export interface IndexedProduct {
  kind: "commercial" | "documentation";
  slug: string;
  url: string;
  name: string;
  aliases: string[];
  category: string;
  description: string;
  listings: (Listing & { source: SourceName })[];
}
export interface ProductIndex {
  sources: IndexSource[];
  products: IndexedProduct[];
}
export interface PortfolioFacts {
  as_of: string;
  source_sha256: string;
  entries: Omit<Listing, "description">[];
}
type Snapshot = { as_of: string; directory: Listing[]; llms: Listing[]; portfolio: PortfolioFacts };
let packaged: Snapshot | undefined;

function packagedIndex(): Snapshot {
  packaged ??= JSON.parse(readFileSync(new URL("../../catalog/product-index.json", import.meta.url), "utf8")) as Snapshot;
  return packaged;
}

/** Check the whole external value before clipping, since the end might complete a secret or a home path. */
export function listingText(raw: string): string {
  const text = redactSourceText(projectQuote(raw));
  return containsHomePath(raw) || !isShareableSourceText(text) ? "" : shownText(text);
}

const LLMS_ENTRY = /^[-*] \[([^\]\r\n]{1,200})\]\((?:https:\/\/developers\.cloudflare\.com)?\/([^)\s]{1,480})\/llms\.txt\)/;

/** Parse the bounded link before trimming its independent, potentially long description. */
function llmsListing(line: string, category: string): Listing | undefined {
  const entry = line.trim();
  const hit = LLMS_ENTRY.exec(entry);
  if (!hit) return undefined;
  const suffix = entry.slice(hit[0].length).trimStart();
  if (suffix && !suffix.startsWith(":")) return undefined;
  const description = suffix.slice(1).trim();
  if (/[\r\n\u2028\u2029]/u.test(description)) return undefined;
  const slug = hit[2]!;
  const name = listingText(hit[1]!);
  if (!isProductSlug(slug) || !shownAsIs(DOCS + slug + "/llms.txt") || !name) return undefined;
  return { slug, name, description: listingText(description), category };
}

function plainDirectoryCard(line: string): boolean {
  const text = line.trimStart();
  const separator = text.indexOf("](");
  if (!text.startsWith("[") || separator < 2 || text.slice(0, separator).includes("**")) return false;
  const target = text.slice(separator + 2);
  return target.startsWith(DOCS) || /^\/(?!\/)/.test(target);
}

function directoryRows(body: string) {
  const lines: string[] = [];
  for (const { line, code } of markdownLines(body)) {
    if (!code) lines.push(line);
  }
  const prose = lines.join("\n");
  // Count possible cards independently of the strict reader. A changed prefix makes the source partial.
  // A new opening bracket ends a candidate, so an unmatched prefix is scanned only once.
  let count = lines.reduce((n, line) => n + Number(plainDirectoryCard(line)), 0);
  for (const _ of prose.matchAll(/\[[^*[\]]*\*\*/g)) count++;
  const rows = parseDirectoryDetails(prose).flatMap(({ slug, name, description }) => {
    const root = slug.replace(/\/index\.md$/, "");
    const safeName = listingText(name);
    return root !== "index.md" && shownAsIs(DOCS + root + "/") && safeName ? [{ slug: root, name: safeName, description: listingText(description) }] : [];
  });
  return { rows, skipped: Math.max(0, count - rows.length) };
}

const PORTFOLIO_CARD = /^\s*\[\s*\*\*([^*\]\n]{1,200})\*\*([^\]\n]{0,500})\]\((?:https:\/\/www\.cloudflare\.com)?\/products\/([^/()?#\s]{1,100})\/?\)\s*$/;

function portfolioRows(body: string) {
  const rows: Listing[] = [];
  let count = 0;
  let category = "";
  for (const { line, code } of markdownLines(body)) {
    if (code) continue;
    if (!/^\s*\[\s*\*\*/.test(line)) {
      const group = /^(?:#{1,6}\s+)?([\p{L}\p{N}][\p{L}\p{N} /+&,-]{0,79})$/u.exec(line.trim());
      if (group) category = listingText(group[1]!);
      continue;
    }
    count++;
    const card = PORTFOLIO_CARD.exec(line);
    if (!card) continue;
    const slug = "product:" + card[3]!;
    const name = listingText(card[1]!);
    if (isPortfolioId(slug) && name && shownAsIs(productHomeUrl(slug))) {
      rows.push({ slug, name, category, description: listingText(card[2]!) });
    }
  }
  return { rows, skipped: count - rows.length };
}

export function readListings(source: SourceName, body: string): { rows: Listing[]; skipped: number } {
  if (source === "directory") return directoryRows(body);
  if (source === "portfolio") return portfolioRows(body);
  const rows: Listing[] = [];
  let count = 0;
  let category = "";
  for (const { line, code } of markdownLines(body)) {
    if (code) continue;
    if (line.startsWith("## ")) category = listingText(line.slice(3));
    if (!/^\s*[-*]\s+\[/.test(line)) continue;
    count++;
    const row = llmsListing(line, category);
    if (row) rows.push(row);
  }
  return { rows, skipped: count - rows.length };
}

/** fetchPage validates content, size, status and allowed hosts. Check the final location for this particular source too. */
export async function readScopedPage(fetcher: Fetcher, url: string, accepts: (finalUrl: string) => boolean) {
  let resolved = url;
  const page = await fetchPage(async (requested) => {
    const response = await fetcher(requested);
    if (!accepts(response.finalUrl)) throw new Error("document_scope");
    resolved = response.finalUrl;
    return response;
  }, url);
  return { body: page.body, url: resolved };
}

function fetchReason(error: unknown): "http_status" | "fetch_failed" {
  return error instanceof FlareplanError && error.code === "E_FETCH_FAILED" && /^http_\d{3}$/.test(error.info.got ?? "") ? "http_status" : "fetch_failed";
}

function snapshotListing(source: SourceName) {
  const snapshot = packagedIndex();
  if (source !== "portfolio") return { rows: snapshot[source], as_of: snapshot.as_of };
  const { entries, as_of, source_sha256 } = snapshot.portfolio;
  return { rows: entries.map((entry) => ({ ...entry, description: "" })), as_of, source_sha256 };
}

function fallbackListing(source: SourceName, checkedAt: string | null, reason?: IndexSource["reason"]) {
  const { rows, ...observed } = snapshotListing(source);
  return { rows, info: {
    source, url: sourceUrls[source], skipped: null, status: checkedAt === null ? "offline" : "unavailable",
    origin: "packaged_snapshot", ...observed, checked_at: checkedAt, ...(reason ? { reason } : {}),
  } as const };
}

async function readListing(fetcher: Fetcher, source: SourceName, options: { offline?: boolean; now: string }) {
  if (options.offline) return fallbackListing(source, null);
  const url = sourceUrls[source];
  try {
    const page = await readScopedPage(fetcher, url, (final) => final === url || (source === "directory" && final === url + "index.md"));
    const { rows, skipped } = readListings(source, page.body);
    if (!rows.length) return fallbackListing(source, options.now, "unrecognized_layout");
    return { rows, info: {
      source, url, skipped, status: skipped ? "partial" : "ok", origin: "live", as_of: options.now, checked_at: options.now,
      ...(source === "portfolio" ? { source_sha256: sha256Hex(page.body) } : {}),
      ...(skipped ? { reason: "unreadable_entries" as const } : {}),
    } as const };
  } catch (e) {
    return fallbackListing(source, options.now, fetchReason(e));
  }
}

export const bySlug = (a: { slug: string }, b: { slug: string }) => a.slug < b.slug ? -1 : Number(a.slug > b.slug);

/** Each index falls back independently. A cached listing never overrides a name or description just read live. */
export async function readProductIndex(fetcher: Fetcher, options: { offline?: boolean; now: string; scope?: "all" | "commercial" | "documentation" }): Promise<ProductIndex> {
  const selected = INDEX_SOURCES.filter((s) => {
    if (options.scope === "commercial") return s === "portfolio";
    if (options.scope === "documentation") return s !== "portfolio";
    return true;
  });
  const reads = await Promise.all(selected.map((source) => readListing(fetcher, source, options)));
  const sources = reads.map(({ info, rows }) => ({ ...info, entries: new Set(rows.map((row) => row.slug)).size }));
  const found = new Map<string, IndexedProduct>();
  for (const { info, rows } of reads.toSorted((a, b) => Number(b.info.origin === "live") - Number(a.info.origin === "live"))) {
    for (const row of rows) {
      let product = found.get(row.slug);
      if (!product) {
        product = { kind: info.source === "portfolio" ? "commercial" : "documentation", slug: row.slug, url: productHomeUrl(row.slug), name: row.name, description: "", category: "", aliases: [], listings: [] };
        found.set(row.slug, product);
      }
      product.description ||= row.description;
      product.category ||= row.category ?? "";
      product.listings.push({ ...row, source: info.source });
    }
  }
  const products = [...found.values()].sort(bySlug);
  for (const p of products) p.aliases = [...new Set(p.listings.map((l) => l.name))].filter((n) => n !== p.name);
  return { products, sources };
}

// Take the path as written. The URL constructor alone would normalize an encoded traversal or a backslash before validation.
const PAGE_PATH = /^(?:[a-z0-9][a-z0-9._-]{0,99}\/)*[a-z0-9][a-z0-9._-]{0,99}\/?$/i;

export const isDocsPageUrl = (url: string): boolean => url.startsWith(DOCS) && shownAsIs(url) && PAGE_PATH.test(url.slice(DOCS.length));

/** Product indexes are navigation, including the concatenated llms-full variant. */
export const isProductIndexUrl = (url: string): boolean => /\/llms(?:-full)?\.txt\/?$/i.test(url);

function commercialOwner(home: string) {
  const source = new URL(home);
  return (url: string): boolean => {
    if (url === home || url === home.slice(0, -1)) return true;
    if (!shownAsIs(url) || url.includes("?") || url.includes("#") || !URL.canParse(url)) return false;
    const target = new URL(url);
    // fetchPage separately checks that a caller starts at the public sale page before it accepts this destination.
    return target.href === url && isPortfolioCanonicalRedirect(source, target);
  };
}

/** Previously listed children still bound a parent's evidence if a live listing shrinks. They do not establish current membership. */
export function productPageFilter(product: Pick<IndexedProduct, "slug">, products: readonly Pick<IndexedProduct, "slug">[]) {
  const roots = new Set(products.map((p) => p.slug));
  if (!roots.has(product.slug)) return () => false;
  if (isPortfolioId(product.slug)) return commercialOwner(productHomeUrl(product.slug));
  const snapshot = packagedIndex();
  for (const listing of [...snapshot.directory, ...snapshot.llms]) roots.add(listing.slug);
  return (url: string): boolean => {
    if (!isDocsPageUrl(url)) return false;
    const path = url.slice(DOCS.length);
    let slug = path.replace(/\/$/, "");
    for (;;) {
      if (roots.has(slug)) return slug === product.slug;
      const slash = slug.lastIndexOf("/");
      if (slash < 0) return false;
      slug = slug.slice(0, slash);
    }
  };
}

export function productOwnsUrl(product: Pick<IndexedProduct, "slug">, url: string, products: readonly Pick<IndexedProduct, "slug">[]): boolean {
  return productPageFilter(product, products)(url);
}
