import { isShareableSourceUrl } from "../collect/sources/public-text.ts";
import { makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Fetcher } from "../core/io.ts";
import { type EnvelopeParts, shownAsIs } from "../core/output.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { loadSeedFacts } from "../discover/catalog.ts";
import { checkComparison, hasCurrentCitations, verificationSummary } from "../discover/catalog-check.ts";
import { indexHealth } from "../discover/listing-changes.ts";
import { isProductId, productHomeUrl } from "../discover/product-id.ts";
import { INDEX_SOURCES, type IndexedProduct, type ProductIndex, readProductIndex } from "../discover/product-index.ts";
import { RESEARCH_LIMITS, researchProduct } from "../discover/product-research.ts";
import { localQuery, type LocalQuery, relevance, searchProducts } from "../discover/product-search.ts";
import { type Command, runCommand, unsignedFlag } from "./context.ts";
import { publicationFlags, publicationOptions, publicationResults } from "./publications.ts";

export const productFlags = { ...publicationFlags, offline: "boolean", verify: "boolean", query: "string", offset: "string", limit: "string" } as const;
export interface SearchOptions {
  query?: string;
  offline?: boolean;
  offset?: number;
  limit?: number;
  now: string;
}
const invalid = (path: string, expected: string) => new FlareplanError("E_VALIDATION", { path, expected });

function queryOf(query: string | undefined, required = false) {
  if (query === undefined && !required) return undefined;
  const term = query?.trim();
  if (!term || term.length > 300) throw invalid("--query", "a local search term of 1 to 300 characters");
  return term;
}

export function sourceActions(index: ProductIndex): Action[] {
  return index.sources.filter((s) => s.status === "unavailable" || s.status === "partial").map((s) => makeAction("product-index-" + s.source, {
    kind: "fetch_source", actor: "agent", template: "products.index-unavailable", params: { source: s.source }, argv: ["products", "list"],
    doneWhen: "an online search reads the named index and its status is ok with no skipped listings",
  }));
}

function reference(untrusted: Untrusted[], source: string, text: string, provenance: Untrusted["provenance"] = "documented"): string {
  untrusted.push({ source, text, provenance });
  return source;
}

function catalogHint(query: LocalQuery, url: string, prefix: string, untrusted: Untrusted[]) {
  const hint = query.hints.get(url);
  if (!hint) return undefined;
  const claims = hint.capabilities.map(({ capability, condition, fact_ids, preview_stage }, i) => {
    const key = `${prefix}.catalog_hint.claims[${i}]`;
    const condition_ref = condition === null ? null : reference(untrusted, key + ".condition", condition, "inferred");
    const facts = fact_ids.map((id, j) => {
      const fact = loadSeedFacts().find(f => f.id === id);
      const url_ref = fact && isShareableSourceUrl(fact.url) && shownAsIs(fact.url)
        ? reference(untrusted, `${key}.facts[${j}].url`, fact.url) : null;
      return { id, fetched_at: fact?.fetched_at ?? null, url_ref };
    });
    return { capability, condition_ref, facts, ...(preview_stage ? { preview_stage } : {}) };
  });
  return { source: "packaged_catalog", provenance: "inferred", checked_at: hint.checked_at, claims };
}

function productItem(p: IndexedProduct, row: number, untrusted: Untrusted[], query: LocalQuery) {
  const prefix = `products[${row}]`;
  const ref = (key: string, value: string) => reference(untrusted, prefix + "." + key, value);
  // One copy per field value even where both indexes publish precisely the same description.
  const values = new Map<string, string>();
  const listing_matches: { field: string; ref: string }[] = [];
  function field(key: string, value: string) {
    if (!value) return null;
    const existing = values.get(value);
    if (existing) return existing;
    const result = ref(key, value);
    values.set(value, result);
    if (relevance(value, query)) listing_matches.push({ field: key.split(".").at(-1)!, ref: result });
    return result;
  }
  const name_ref = field("name", p.name)!;
  const description_ref = field("description", p.description);
  const category_ref = field("category", p.category);
  const listings = p.listings.slice(0, 8).map((l, i) => ({
    source: l.source, name_ref: field(`listings[${i}].name`, l.name),
    description_ref: field(`listings[${i}].description`, l.description), category_ref: field(`listings[${i}].category`, l.category ?? ""),
  }));
  const page_ref = ref("url", p.url);
  const page = p.kind === "commercial" ? { commercial_page_ref: page_ref } : { docs_ref: page_ref };
  const catalog_hint = catalogHint(query, p.url, prefix, untrusted);
  const match = query.workloads.get(p.url);
  const workload_hint = match && {
    source: "packaged_terms", provenance: "inferred",
    term_ref: reference(untrusted, prefix + ".workload_hint.term", match.term, "inferred"),
  };
  return { slug: p.slug, kind: p.kind, name_ref, description_ref, category_ref, page_ref, ...page, listing_count: p.listings.length, listing_matches, listings, catalog_hint, workload_hint };
}

function scopeSummary(index: ProductIndex): string {
  return index.sources.map((s) => `${s.source} ${s.origin} ${s.as_of.slice(0, 10)} (${s.status})`).join(", ");
}

function searchWindow(options: SearchOptions) {
  const query = queryOf(options.query);
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(offset) || offset < 0) throw invalid("--offset", "a nonnegative safe integer");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw invalid("--limit", "an integer from 1 to 100");
  return { offset, limit, query };
}

function renderSearch(index: ProductIndex, { offset, limit, query }: ReturnType<typeof searchWindow>): EnvelopeParts {
  const terms = localQuery(query);
  const matched = searchProducts(index.products, terms);
  const untrusted: Untrusted[] = [];
  const items = matched.slice(offset, offset + limit).map((p, i) => productItem(p, i, untrusted, terms));
  const next_offset = offset + items.length < matched.length ? offset + items.length : null;
  return {
    results: [{ scope: "listed_products", sources: index.sources, inventory_size: index.products.length, total: matched.length, offset, limit, next_offset, items }],
    actions: sourceActions(index), untrusted, errors: [],
    summary: `${items.length} of ${matched.length} matching listings at offset ${offset}. ${next_offset === null ? "End of results." : "Next offset " + next_offset + "."} ${scopeSummary(index)}.`,
  };
}

/** Requirement discovery uses this renderer on its already-read index. */
export function indexedProductSearchParts(index: ProductIndex, options: SearchOptions): EnvelopeParts {
  return renderSearch(index, searchWindow(options));
}

/** Validate the request before contacting the official indexes. The search term stays local. */
export async function productSearchParts(fetcher: Fetcher, options: SearchOptions): Promise<EnvelopeParts> {
  const window = searchWindow(options);
  return renderSearch(await readProductIndex(fetcher, options), window);
}

type Evidence = "related_sources_only" | "listing_only" | "listing_unknown" | "not_listed" | "no_matching_excerpts" | "documentation_unavailable" | "source_excerpts";
function evidenceAction(slug: string, evidence: Exclude<Evidence, "source_excerpts">, hasQuery: boolean) {
  const spec = { kind: "fetch_source", actor: "agent" } as const;
  if (evidence === "listing_unknown") return makeAction("listing-" + slug, {
    ...spec, template: "products.listing-unknown", argv: ["products", "compare", slug],
    options: ["Retry online once the official listings are readable. Review a significantly smaller source against its dated snapshot. For MCP, start flareplan-mcp with --allow-network."],
    doneWhen: "a live index lists the slug, or all three sources parse without skipped listings and coverage of any source that previously listed it is confirmed against the reviewed snapshot",
  });
  if (evidence === "listing_only") return makeAction("research-" + slug, {
    ...spec, template: "products.read-product-docs", argv: ["products", "compare", slug, ...(hasQuery ? ["--query", "<requirement keywords>"] : [])],
    doneWhen: "the online comparison has read product documentation, or a reviewed decision records why evidence could not be obtained",
  });
  const options = ["Inspect a product-specific primary document for the requirement. Record a supported quote or explicitly defer the option in the decision."];
  if (evidence === "related_sources_only") options.unshift("Confirm whether the related material applies to this particular offering before recording a capability.");
  if (evidence === "not_listed") options.unshift("Look for the product in recent official announcements with products search --query <product name> --updates.");
  return makeAction("research-" + slug, {
    ...spec, template: evidence === "not_listed" ? "products.unlisted" : "products.inspect-documentation",
    argv: ["sources", "show", "<official product documentation URL>", "--grep", "<requirement keyword>"],
    options,
    doneWhen: "a product-specific source documents the requirement, or the decision records that the option was deferred for lack of evidence",
  });
}

type Research = Awaited<ReturnType<typeof researchProduct>>;
function comparisonEvidence(product: IndexedProduct | undefined, research: Research | undefined, missing: Evidence): Evidence {
  if (!product) return missing;
  if (!research) return "listing_only";
  if (research.excerpts.length) return "source_excerpts";
  if (research.related_excerpts.length) return "related_sources_only";
  return research.matched_excerpts === null ? "documentation_unavailable" : "no_matching_excerpts";
}

export function citePages(research: Research | undefined, row: number, untrusted: Untrusted[]) {
  const pages = (research?.pages ?? []).map(({ url, requested, ...page }, i) => {
    const prefix = `products[${row}].pages[${i}]`;
    const requested_url_ref = reference(untrusted, prefix + ".requested_url", requested);
    const url_ref = url === requested ? requested_url_ref : reference(untrusted, prefix + ".resolved_url", url);
    return { ...page, url_ref, requested_url_ref, resolved_url_ref: page.status === "ok" ? url_ref : null };
  });
  const byRequest = new Map(research?.pages.map((p, i) => [p.requested, pages[i]!]));
  function cite(hits: Research["excerpts"], group: string) {
    return hits.map((ex, i) => {
      const prefix = `products[${row}].${group}[${i}]`;
      const source = byRequest.get(ex.requested)!;
      return { quote_ref: reference(untrusted, prefix + ".quote", ex.text), heading_ref: ex.heading ? reference(untrusted, prefix + ".heading", ex.heading) : null,
        url_ref: source.url_ref, ...(ex.requested !== ex.url ? { requested_url_ref: source.requested_url_ref } : {}), fetched_at: ex.fetched_at };
    });
  }
  const conditions = research?.condition_excerpts ?? [];
  const condition_excerpts = cite(conditions, "condition_excerpts").map((row, i) => ({ ...row, topics: conditions[i]!.topics }));
  return { pages, excerpts: cite(research?.excerpts ?? [], "excerpts"), related_excerpts: cite(research?.related_excerpts ?? [], "related_excerpts"), condition_excerpts };
}

/** Share a response when the overview, a catalog fact or two news lookups need the same source. */
export function comparisonFetcher(fetcher: Fetcher): Fetcher {
  const requests = new Map<string, ReturnType<Fetcher>>();
  return (url) => {
    const result = requests.get(url.href) ?? fetcher(url);
    requests.set(url.href, result);
    return result;
  };
}

type ListingSource = ProductIndex["sources"][number]["source"];
interface MissingListing {
  listing_scope: ListingSource[];
  listing_sources_requiring_review: ListingSource[];
}

async function missingListingScope(index: ProductIndex, fetcher: Fetcher, now: string): Promise<MissingListing> {
  const snapshot = await readProductIndex(fetcher, { now, offline: true });
  const sources = indexHealth(snapshot, index).sources;
  return {
    listing_scope: sources.filter(s => !s.needs_review).map(s => s.source),
    listing_sources_requiring_review: sources.filter(s => s.needs_review).map(s => s.source),
  };
}

async function comparisonParts(read: Fetcher, slugs: string[], options: SearchOptions & { verify?: boolean }): Promise<EnvelopeParts> {
  const fetcher = comparisonFetcher(read);
  const index = await readProductIndex(fetcher, options);
  const terms = localQuery(options.query);
  const actions = sourceActions(index);
  const untrusted: Untrusted[] = [];
  const products = new Map(index.products.map((p) => [p.slug, p]));
  const results = await Promise.all(slugs.map(async (slug, row) => {
    const product = products.get(slug);
    const research = product && !options.offline ? await researchProduct(fetcher, product, index, terms, options.now) : undefined;
    const news = research?.search_news && product ? await publicationResults({ now: options.now, fetcher }, product.name,
      ["products", "search", "--query", "<official product name>"], { prefix: `products[${row}].recent_publications` }) : undefined;
    return { slug, product, research, news };
  }));
  const absent = slugs.some(slug => !products.has(slug)) ? await missingListingScope(index, fetcher, options.now) : undefined;
  const checks = options.verify
    ? await checkComparison(results.map(r => r.product), terms.capabilities, fetcher, options.now, untrusted, actions) : [];
  const items = results.map(({ slug, product, research, news }, row) => {
    const missingInfo = product ? undefined : absent;
    const listing_scope = missingInfo?.listing_scope ?? [];
    const missing: Evidence = INDEX_SOURCES.every((s) => listing_scope.includes(s)) ? "not_listed" : "listing_unknown";
    const item = product ? productItem(product, row, untrusted, terms) : { slug, ...missingInfo };
    const evidence = comparisonEvidence(product, research, missing);
    const check = checks[row];
    const action_ids = [...(check?.action_ids ?? [])];
    if (evidence !== "source_excerpts" && !(evidence === "no_matching_excerpts" && hasCurrentCitations(check))) {
      const action = evidenceAction(slug, evidence, Boolean(terms.phrase));
      actions.push(action);
      action_ids.push(action.id);
    }
    const sources = citePages(research, row, untrusted);
    if (news) {
      untrusted.push(...news.untrusted);
      for (const action of news.actions) if (!actions.some((a) => a.id === action.id)) actions.push(action);
    }
    const documentation_links = (research?.documentation_links ?? []).map((doc, i) => {
      const prefix = `products[${row}].documentation_links[${i}]`;
      return { relationship: doc.relationship, ...(doc.candidate_slug ? { candidate_slug: doc.candidate_slug } : {}), url_ref: reference(untrusted, prefix + ".url", doc.url), label_ref: doc.label ? reference(untrusted, prefix + ".label", doc.label) : null };
    });
    return { ...item, evidence, fit: "not_assessed", action_ids, ...sources, documentation_links, ...(check ? { catalog_check: check } : {}),
      ...(news ? { recent_publications: news.fields.updates } : {}), related_matched_excerpts: research?.related_matched_excerpts ?? null,
      documentation_links_total: research?.documentation_links_total ?? null, matched_excerpts: research?.matched_excerpts ?? null, detail_candidates: research?.detail_candidates ?? null };
  });
  return {
    results: [{ scope: results.some((r) => r.product?.kind === "commercial") ? "product_sources" : "product_documentation", sources: index.sources, limits: RESEARCH_LIMITS, items }], actions, untrusted, errors: [],
    summary: `${verificationSummary(checks)}${items.length} products, ${items.reduce((n, p) => n + p.excerpts.length, 0)} direct and ${items.reduce((n, p) => n + p.related_excerpts.length, 0)} related excerpts shown. ${scopeSummary(index)}.`,
  };
}

function checkComparisonIds(args: string[]) {
  if (args.length < 1 || args.length > 5 || new Set(args).size !== args.length || !args.every((s) => isProductId(s) && shownAsIs(productHomeUrl(s)))) {
    throw invalid("argv", "one to five distinct, safe product slugs as shown by products list");
  }
}

export const products: Command = (argv, ctx) => runCommand(ctx, "products", argv, productFlags, async ({ flags, positionals: [sub, ...args] }) => {
  if (!["list", "search", "compare"].includes(sub ?? "")) throw invalid("argv", "products list, search, or compare");
  const news = flags.updates || flags.archive;
  const publications = publicationOptions(flags);
  if (news && (sub !== "search" || flags.offline)) throw invalid(flags.archive ? "--archive" : "--updates", "use online products search with a local query to read official announcements");
  const options = { offline: flags.offline === true, verify: flags.verify === true, now: ctx.now, query: queryOf(typeof flags.query === "string" ? flags.query : undefined, sub === "search") };
  if (options.verify && (sub !== "compare" || !options.query || options.offline)) throw invalid("--verify", "an online product comparison with --query");
  if (sub === "compare") {
    if (flags.limit !== undefined || flags.offset !== undefined) throw invalid("argv", "pagination only for list and search");
    checkComparisonIds(args);
    return { parts: await comparisonParts(ctx.fetcher, args, options) };
  }
  if (args.length || (sub === "list" && options.query)) throw invalid("argv", "products list or products search --query <term>");
  const parts = await productSearchParts(ctx.fetcher, { ...options, offset: unsignedFlag(flags, "offset"), limit: unsignedFlag(flags, "limit") });
  if (news) {
    const updates = await publicationResults(ctx, options.query!, ["products", "search", "--query", "<requirement keywords>"], publications);
    Object.assign(parts.results[0] as object, updates.fields);
    parts.actions.push(...updates.actions);
    parts.untrusted!.push(...updates.untrusted);
    parts.summary += updates.summary;
  }
  return { parts };
});
