import { markdownLines, pageSentences, splitSections } from "../collect/sources/markdown.ts";
import { isPortfolioCanonicalRedirect, isPortfolioSlug, PORTFOLIO_URL } from "../collect/sources/portfolio-url.ts";
import { isSuspicious } from "../collect/sources/suspicious.ts";
import type { Fetcher } from "../core/io.ts";
import { shownAsIs } from "../core/output.ts";
import { isShareableSourceText } from "../collect/sources/public-text.ts";
import { type IndexedProduct, isDocsPageUrl, isProductIndexUrl, listingText, type ProductIndex, productPageFilter, readScopedPage } from "./product-index.ts";
import { localQuery, type LocalQuery, relevance } from "./product-search.ts";
import { reviewTopics } from "./release-signals.ts";

export const RESEARCH_LIMITS = { detail_pages_per_product: 1, related_docs_pages_per_commercial_product: 1, excerpts_per_product: 4, condition_excerpts_per_product: 3, documentation_links_per_product: 6, characters_per_document: 180_000 } as const;
type PageRole = "overview" | "index" | "detail" | "commercial_page" | "commercial_redirect" | "related_documentation";
interface PageRead {
  role: PageRole;
  url: string;
  requested: string;
  relationship?: string;
  status: "ok" | "unavailable";
  fetched_at: string | null;
  scan_limited: boolean;
  suspicious_content: boolean | null;
  body: string;
}
interface Excerpt {
  requested: string;
  text: string;
  heading: string;
  url: string;
  fetched_at: string;
  score: number;
}

/** A Markdown paragraph may continue after an ordinary line ending. Keep only a window ending at a blank line. */
function completeParagraphWindow(body: string, max: number): string {
  const prefix = body.slice(0, max);
  let end = 0;
  for (const separator of prefix.matchAll(/\n[^\S\r\n]*\r?\n/g)) end = separator.index + separator[0].length;
  return prefix.slice(0, end);
}

async function read(fetcher: Fetcher, role: PageRole, url: string, accepts: (finalUrl: string) => boolean, now: string): Promise<PageRead> {
  try {
    const page = await readScopedPage(fetcher, url, accepts);
    const max = RESEARCH_LIMITS.characters_per_document;
    const scan_limited = page.body.length > max;
    const body = scan_limited ? completeParagraphWindow(page.body, max) : page.body;
    // Only a complete scan can rule out suspicious content.
    const suspicious_content = isSuspicious(body) || (scan_limited ? null : false);
    return { role, url: page.url, requested: url, status: "ok", fetched_at: now, scan_limited, body, suspicious_content };
  } catch {
    return { role, url, requested: url, status: "unavailable", fetched_at: null, scan_limited: false, suspicious_content: null, body: "" };
  }
}

/** Cloudflare pages prepend agent instructions and navigation, and append fenced JSON-LD. Neither is product evidence. */
function article(body: string): string {
  const withoutHeader = body.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
  const lines = [...markdownLines(withoutHeader)].map(({ line, code }) => code ? "" : line);
  const firstHeading = lines.findIndex((line) => /^ {0,3}#\s/.test(line));
  return lines.slice(Math.max(0, firstHeading)).join("\n");
}

function linkUrl(target: string, base: string, owned: (url: string) => boolean): string | undefined {
  if (/[%\\?]/.test(target) || target.split("/").includes("..") || target.startsWith("#") || target.startsWith("//")) return undefined;
  try {
    const url = new URL(target, base);
    url.hash = "";
    return owned(url.href) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

const pageKey = (url: string) => url.replace(/(?:\/index\.md|\/)$/, "");
const link = /\[([^\][\n]{1,240})\]\(([^()\s]{1,300})\)/g;

type DetailLinks = Map<string, { url: string; score: number }>;
function collectDetailLinks(page: PageRead, root: string, owned: (url: string) => boolean, query: LocalQuery, best: DetailLinks) {
  for (const { line, code } of markdownLines(page.body)) {
    if (code) continue;
    for (const match of line.matchAll(link)) {
      const url = linkUrl(match[2]!, page.url, owned);
      if (!url || pageKey(url) === pageKey(root) || isProductIndexUrl(url)) continue;
      const key = pageKey(url);
      const description = page.role === "index" ? line.slice(match.index + match[0].length) : "";
      const score = relevance(match[1]! + " " + description, query);
      const previous = best.get(key);
      if (!previous || score > previous.score) best.set(key, { url, score });
    }
  }
}

function firstMatchOffset(text: string, query: LocalQuery): number {
  let hit = text.length;
  for (const translation of query.translations) {
    const index = text.search(translation);
    if (index >= 0) hit = Math.min(hit, index);
  }
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (match.index >= hit) break;
    if (relevance(match[0], query)) return match.index;
  }
  return hit === text.length ? 0 : hit;
}

function quoteWindow(text: string, query: LocalQuery): string {
  // Check the complete unit before clipping, including anything a shortened window would disguise.
  if (!isShareableSourceText(text)) return "";
  if (text.length <= 300) return shownAsIs(text) ? text : "";
  // A long paragraph can match at the end. Return an exact substring the reader can pass straight to sources add.
  const hit = firstMatchOffset(text, query);
  const start = Math.max(0, hit - 65);
  const prefix = start === 0 ? 0 : text.slice(start, hit).search(/\s/);
  const from = start > 0 && prefix >= 0 ? start + prefix + 1 : start;
  const window = text.slice(from, from + 300);
  const boundary = window.lastIndexOf(" ");
  const result = (from + window.length < text.length && boundary > 0 ? window.slice(0, boundary) : window).trim();
  return shownAsIs(result) ? result : "";
}

function commercialArticle(body: string): string {
  const kept: string[] = [];
  let excludedLevel: number | undefined;
  for (const section of splitSections(article(body))) {
    if (excludedLevel !== undefined && section.level > excludedLevel) continue;
    excludedLevel = undefined;
    if (/^(?:related (?:products|services|resources)|resources|other products|more products)\b/i.test(section.heading)) {
      excludedLevel = section.level;
      continue;
    }
    kept.push(section.heading ? "#".repeat(section.level) + " " + section.heading : "", section.text);
  }
  return kept.join("\n\n");
}

function excerptScore(text: string, heading: string, query: LocalQuery, marketed: boolean): number | null {
  if (marketed && /^(?:category\s*:|this is the markdown version of\b)/i.test(text)) return null;
  if (text.length < 12 || text === heading) return null;
  const score = relevance(text, query);
  return query.phrase && !score ? null : score;
}

type Condition = Excerpt & { topics: ReturnType<typeof reviewTopics> };

// A visible sentence about a limit can matter even when the query only named the job.
// These passages never participate in capability matching or plan verification.
function recordCondition(hits: Condition[], page: PageRead, text: string, heading: string) {
  if (!page.fetched_at || page.suspicious_content !== false || hits.length >= RESEARCH_LIMITS.condition_excerpts_per_product) return;
  if (text === heading || text.length < 12 || /^(?:category\s*:|this is the markdown version of\b)/i.test(text)) return;
  const topics = reviewTopics("", text);
  if (!topics.some(t => !hits.some(hit => hit.topics.includes(t)))) return;
  if (!shownAsIs(text) || !isShareableSourceText(text)) return;
  hits.push({ requested: page.requested, url: page.url, fetched_at: page.fetched_at, heading, text, topics, score: 0 });
}

function excerpts(page: PageRead, query: LocalQuery, conditions?: Condition[]): Excerpt[] {
  if (!page.fetched_at) return [];
  const out: Excerpt[] = [];
  const marketed = page.role === "commercial_page" || page.role === "commercial_redirect";
  const content = marketed ? commercialArticle(page.body) : article(page.body);
  let previousHeading: string | undefined;
  let publicHeading = false;
  for (const { text, heading } of pageSentences(content)) {
    if (heading !== previousHeading) {
      previousHeading = heading;
      publicHeading = shownAsIs(heading) && isShareableSourceText(heading);
    }
    if (!publicHeading) continue;
    if (conditions) recordCondition(conditions, page, text, heading);
    const score = excerptScore(text, heading, query, marketed);
    if (score === null) continue;
    const quote = quoteWindow(text, query);
    if (quote) out.push({ requested: page.requested, text: quote, heading, url: page.url, fetched_at: page.fetched_at, score });
  }
  return out;
}

/** Nested directory entries often share the parent product's page index. Only links owned by this product are followed. */
function indexFor(product: IndexedProduct, index: ProductIndex) {
  let nearest: IndexedProduct | undefined;
  for (const p of index.products) {
    if (product.url.startsWith(p.url) && p.listings.some((l) => l.source === "llms") && (!nearest || p.url.length > nearest.url.length)) nearest = p;
  }
  return (nearest ?? product).url + "llms.txt";
}

type DocsRelationship = "linked_by_commercial_page" | "matching_docs_slug_after_sales_redirect" | "matching_docs_slug" | "matching_docs_name";
interface DocumentationLink { url: string; label: string; relationship: DocsRelationship; candidate_slug?: string }

/** A link on a market page identifies related reading. It does not confer its target's capabilities on the offering. */
function linkedDocumentation(page: PageRead): DocumentationLink[] | undefined {
  if (!page.fetched_at) return undefined;
  const found = new Map<string, DocumentationLink>();
  for (const { line, code } of markdownLines(article(page.body))) {
    if (code) continue;
    for (const match of line.matchAll(link)) {
      const url = linkUrl(match[2]!, page.url, isDocsPageUrl);
      if (url && !isProductIndexUrl(url) && !found.has(url)) found.set(url, { url, label: listingText(match[1]!), relationship: "linked_by_commercial_page" });
    }
  }
  return [...found.values()];
}

function rankedExcerpts(hits: Excerpt[]) {
  const distinct = new Map<string, Excerpt>();
  for (const ex of hits.sort((a, b) => b.score - a.score)) {
    if (!distinct.has(ex.text)) distinct.set(ex.text, ex);
  }
  return { total: distinct.size, shown: [...distinct.values()].slice(0, RESEARCH_LIMITS.excerpts_per_product) };
}

function researchResult(pages: PageRead[], hits: Excerpt[], detail_candidates: number | null, condition_excerpts: Condition[] = [],
  related?: { links?: DocumentationLink[]; hits: Excerpt[]; searchNews: boolean }) {
  const primaryRead = pages.some((p) => ["overview", "detail", "commercial_page"].includes(p.role) && p.status === "ok");
  const own = rankedExcerpts(hits);
  const secondary = rankedExcerpts(related?.hits ?? []);
  return {
    pages: pages.map(({ body, ...page }) => page),
    detail_candidates, documentation_links_total: related?.links?.length ?? null,
    documentation_links: (related?.links ?? []).slice(0, RESEARCH_LIMITS.documentation_links_per_product),
    matched_excerpts: primaryRead ? own.total : null, excerpts: own.shown, condition_excerpts,
    related_excerpts: secondary.shown, related_matched_excerpts: secondary.total, search_news: related?.searchNews === true,
  };
}

function commercialRelation(requested: string, target: string): string | undefined {
  if (!shownAsIs(target)) return undefined;
  if (pageKey(target) === pageKey(requested)) return "requested_product";
  const end = new URL(target);
  if (end.href !== target || end.search || end.hash) return undefined;
  if (isPortfolioCanonicalRedirect(new URL(requested), end)) return "same_product_canonical_redirect";
  if (target.startsWith(PORTFOLIO_URL) && isPortfolioSlug(target.slice(PORTFOLIO_URL.length).replace(/\/$/, ""))) return "other_commercial_product_redirect";
  return undefined;
}

function inferredDoc(page: PageRead, product: IndexedProduct, index: ProductIndex): DocumentationLink[] {
  const redirected = page.role === "commercial_redirect";
  const slug = redirected ? page.url.slice(PORTFOLIO_URL.length).replace(/\/$/, "") : product.slug.slice("product:".length);
  const docs = index.products.filter(p => p.kind === "documentation");
  const byPath = docs.find(p => p.slug === slug);
  if (byPath) return [{ url: byPath.url, label: byPath.name, candidate_slug: byPath.slug, relationship: redirected ? "matching_docs_slug_after_sales_redirect" : "matching_docs_slug" }];
  const named = redirected ? index.products.find(p => p.slug === "product:" + slug) : product;
  if (!named) return [];
  const sameName = docs.filter(p => [p.name, ...p.aliases].some(name => name.toLowerCase() === named.name.toLowerCase()));
  const candidate = sameName.length === 1 ? sameName[0] : undefined;
  return candidate ? [{ url: candidate.url, label: candidate.name, candidate_slug: candidate.slug, relationship: "matching_docs_name" }] : [];
}

function relatedLink(links: DocumentationLink[], query: LocalQuery): DocumentationLink | undefined {
  // A single explicit link, or a documented subject match, can direct supplemental reading. Each keeps its own source.
  if (links.length === 1) return links[0];
  return links.map(doc => ({ doc, score: relevance(doc.label + " " + new URL(doc.url).pathname, query) + Number(/documentation/i.test(doc.label)) }))
    .filter(row => row.score > 0).sort((a, b) => b.score - a.score)[0]?.doc;
}

function acceptsRelatedPage(link: DocumentationLink, target: string): boolean {
  if (!isDocsPageUrl(target) || isProductIndexUrl(target)) return false;
  if (pageKey(link.url) === pageKey(target)) return true;
  // A publisher may move a linked guide within the same Docs family. Its resolved URL is visible and the
  // passages stay in related_excerpts. A path inferred from a slug needs an exact match.
  return link.relationship === "linked_by_commercial_page" && new URL(link.url).pathname.split("/")[1] === new URL(target).pathname.split("/")[1];
}

async function researchCommercial(fetcher: Fetcher, product: IndexedProduct, index: ProductIndex, query: LocalQuery, now: string) {
  const page = await read(fetcher, "commercial_page", product.url, (url) => commercialRelation(product.url, url) !== undefined, now);
  if (page.status !== "ok") return researchResult([page], [], null);
  page.relationship = commercialRelation(product.url, page.url);
  if (page.relationship === "other_commercial_product_redirect") page.role = "commercial_redirect";
  const pages = [page];
  const conditions: Condition[] = [];
  const direct = excerpts(page, query, page.role === "commercial_page" ? conditions : undefined);
  const substantive = direct.length > 0 || excerpts(page, localQuery(undefined)).length > 0;
  const own = page.role === "commercial_page" ? direct : [];
  const hits = page.role === "commercial_redirect" ? direct : [];
  const links = linkedDocumentation(page) ?? [];
  if (!substantive && !links.length) links.push(...inferredDoc(page, product, index));
  const doc = own.length ? undefined : relatedLink(links, query);
  if (doc) {
    const related = await read(fetcher, "related_documentation", doc.url,
      (url) => acceptsRelatedPage(doc, url), now);
    related.relationship = doc.relationship;
    pages.push(related);
    hits.push(...excerpts(related, query));
  }
  return researchResult(pages, own, null, conditions, { links, hits, searchNews: !substantive });
}

/** At most the overview, its index, and one relevant secondary document, even if the official source lists thousands. */
export async function researchProduct(fetcher: Fetcher, product: IndexedProduct, index: ProductIndex, query: LocalQuery, now: string) {
  const owned = productPageFilter(product, index.products);
  if (product.kind === "commercial") return researchCommercial(fetcher, product, index, query, now);
  const substantive = (url: string) => owned(url) && !isProductIndexUrl(url);
  const indexUrl = indexFor(product, index);
  const [overview, links] = await Promise.all([
    read(fetcher, "overview", product.url, substantive, now),
    read(fetcher, "index", indexUrl, (final) => final === indexUrl, now),
  ]);
  const pages = [overview, links];
  const conditions: Condition[] = [];
  const hits = excerpts(overview, query, conditions);
  const best: DetailLinks = new Map();
  for (const page of [links, overview]) collectDetailLinks(page, product.url, owned, query, best);
  const candidates = [...best.values()].filter((candidate) => candidate.score || !query.phrase);
  const selected = candidates.toSorted((a, b) => b.score - a.score)[0];
  let detailUrl = selected?.url;
  if (!detailUrl && overview.status === "unavailable") detailUrl = product.url + "index.md";
  if (detailUrl && (query.phrase || !hits.length)) {
    const detail = await read(fetcher, "detail", detailUrl, substantive, now);
    pages.push(detail);
    hits.push(...excerpts(detail, query, conditions));
  }
  const examined = overview.status === "ok" || links.status === "ok";
  return researchResult(pages, hits, examined ? candidates.length : null, conditions);
}
