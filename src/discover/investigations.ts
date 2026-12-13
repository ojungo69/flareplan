import type { citePages } from "../commands/products.ts";
import type { adviceEvidence } from "./advice-evidence.ts";
import { localQuery } from "./product-search.ts";
import { directRoleMatcher, type recentOptions } from "./recent-options.ts";
import { canInvestigate, type compareRoles } from "./role-comparisons.ts";
import { distinctAdditions, type roleSearches } from "./role-search.ts";

type Roles = ReturnType<typeof roleSearches>;
type Job = Roles[number]["terms"];
type Lead = Awaited<ReturnType<typeof recentOptions>>["leads"][number];
type Reading = ReturnType<typeof citePages> & { slug: string };
type Products = Awaited<ReturnType<typeof adviceEvidence>>["products"];

// Multiple references in one story do not establish which product supplies the feature.
function subject(lead: Lead, listed: Set<string>) {
  if (lead.unresolved_tags) return null;
  const named = lead.product_links.filter(link => link.title_subject);
  if (named.length === 1 && listed.has(named[0]!.product)) return named[0]!.product;
  const tags = lead.product_links.filter(link => link.kind === "changelog_tag");
  const ids = tags.length ? tags.map(l => l.product) : [...new Set([
    ...lead.product_ids, ...lead.product_links.filter(l => l.in_passage).map(l => l.product),
  ])];
  if (ids.length !== 1 || !listed.has(ids[0]!)) return null;
  return ids[0]!;
}

type Trail = {
  role_index: number | null;
  phrase: string;
  product: string | null;
  basis: "new_listing" | "changelog_tag" | "blog_link" | "name" | "article_only";
  leads: Lead[];
};

function forJob(role: number | null, job: Job, additions: string[], leads: Lead[], listed: Set<string>) {
  if (!canInvestigate(job) || job.formConflict || !job.phrase) return [];
  const found = new Map<string | null, Trail>();
  for (const lead of leads) {
    if (role === null ? !lead.direct_match : !lead.direct_role_indexes.includes(role)) continue;
    if (lead.product_ids.some(id => job.omit.has(id)) || lead.product_links.some(l => job.omit.has(l.product))) continue;
    const product = subject(lead, listed);
    const previous = found.get(product);
    if (previous) {
      previous.leads.push(lead);
      continue;
    }
    const link = lead.product_links.find(l => l.product === product);
    found.set(product, { role_index: role, phrase: job.phrase, product, leads: [lead],
      basis: product ? link?.kind ?? "name" : "article_only" });
  }
  for (const product of additions) {
    if (!listed.has(product) || job.omit.has(product) || found.has(product)) continue;
    found.set(product, { role_index: role, phrase: job.phrase, product, basis: "new_listing", leads: [] });
  }
  return [...found.values()].slice(0, 2);
}

/** Look up each job's best lead before spending the remaining budget on second choices. */
export function launchResearch(terms: Job, roles: Roles, leads: Lead[], fresh: string[], listed: Set<string>, current: string[]) {
  const jobs = roles.length
    ? roles.map(r => forJob(r.index, r.terms, distinctAdditions(r.new_listings, current), leads, listed))
    : [forJob(null, terms, distinctAdditions(fresh, current), leads, listed)];
  const trails = jobs.flatMap(rows => rows.slice(0, 1)).concat(jobs.flatMap(rows => rows.slice(1)));
  const focus = new Map<string, string[]>();
  for (const { product, phrase } of trails) {
    if (!product || (!focus.has(product) && focus.size >= 2)) continue;
    focus.set(product, [...focus.get(product) ?? [], phrase]);
  }
  return { trails, focus: new Map([...focus].map(([id, phrases]) => [id, localQuery(phrases.join(". "))])) };
}

function documentCheck(row: Reading | undefined, trail: Trail, quotes: Map<string, string>) {
  if (!row) return { documentation: trail.product ? "not_read" : "unidentified", document_match: null };
  const pages = row.pages.filter(p => ["overview", "detail", "commercial_page"].includes(p.role));
  const valid = pages.filter(p => p.status === "ok" && p.suspicious_content === false);
  const matches = directRoleMatcher(trail.phrase);
  const hit = row.excerpts.find(e => valid.some(p => p.url_ref === e.url_ref) && matches(quotes.get(e.quote_ref) ?? ""));
  if (hit) return { documentation: "direct_match", document_match: { quote_ref: hit.quote_ref, url_ref: hit.url_ref } };
  if (!pages.some(p => p.status === "ok")) return { documentation: "unavailable", document_match: null };
  const incomplete = row.pages.some(p => p.status !== "ok" || p.suspicious_content !== false);
  return { documentation: incomplete ? "incomplete" : "no_match_in_sample", document_match: null };
}

export function investigations(trails: Trail[], alternatives: ReturnType<typeof compareRoles>, products: Products,
  readings: Reading[], quotes: Map<string, string>) {
  if (alternatives.options.some(o => o.id === "existing-authority")) return [];
  return trails.map(trail => {
    const { product, basis, role_index, leads } = trail;
    const job = alternatives.role_comparisons.find(r => r.role_index === role_index);
    const row = readings.find(r => r.slug === product);
    const evidence = products.find(p => p.slug === product);
    const conditions = row?.condition_excerpts ?? [];
    return {
      role_index, product, basis, keep_products: job?.keep_products ?? [],
      announcement_refs: leads.map(l => l.ref), condition_refs: conditions.map(c => c.quote_ref),
      review_topics: [...new Set([...leads.flatMap(l => l.review_topics), ...conditions.flatMap(c => c.topics)])],
      ...documentCheck(row, trail, quotes), access: evidence?.access.state ?? "unverified",
      fit: "not_assessed",
    };
  });
}
