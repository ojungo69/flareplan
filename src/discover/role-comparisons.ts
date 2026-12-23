import { loadCatalog } from "./catalog.ts";
import type { compareDesigns } from "./design-comparison.ts";
import { directRoleMatcher, type recentOptions } from "./recent-options.ts";
import { dependencies, distinctAdditions, listingKey, matchingAdditions, type roleEvidence, type roleSearches } from "./role-search.ts";

type Alternatives = ReturnType<typeof compareDesigns>;
type Roles = ReturnType<typeof roleEvidence>;
type Leads = Awaited<ReturnType<typeof recentOptions>>["leads"];

// A secondary reference to an excluded product does not invalidate a different named provider.
export function leadSubject(lead: Leads[number]) {
  if (lead.unresolved_tags) return null;
  const named = lead.product_links.filter(link => link.title_subject);
  if (named.length === 1) return named[0]!.product;
  const tags = lead.product_links.filter(link => link.kind === "changelog_tag");
  const ids = tags.length ? tags.map(l => l.product) : [...new Set([
    ...lead.product_ids, ...lead.product_links.filter(l => l.in_passage).map(l => l.product),
  ])];
  return ids.length === 1 ? ids[0]! : null;
}

export function allowedLead(lead: Leads[number], omit: Set<string>) {
  const product = leadSubject(lead);
  return product ? !omit.has(product) : !lead.product_ids.some(id => omit.has(id));
}

type Path = Alternatives["baseline"];
type Source = { url_ref: string; quote_ref: string };
type Reading = {
  slug: string;
  excerpts: Source[];
  pages: { url_ref: string; status: string; suspicious_content: boolean | null }[];
};
interface Context {
  leads: Leads;
  healthy: boolean;
  readings: Reading[];
  quotes: Map<string, string>;
  searches: ReturnType<typeof roleSearches>;
  required: ReadonlySet<string>;
}

function appliesToJob(option: string | undefined, role: Roles[number], searches: Context["searches"]) {
  const { writes, imageFlow } = searches[role.index]!.terms;
  if (writes.size && option === "managed-tables") return writes.size === 1 && writes.has("iceberg-write");
  if (writes.size && option === "analytical-storage") return writes.size === 1 && writes.has("parquet-write");
  if (!role.inferred_capabilities.includes("image-transformation")) return true;
  const { directions, undecided } = imageFlow;
  if (!directions.length && !undecided) return true;
  const step = !undecided && directions.length === 1 ? directions[0] : undefined;
  if (option === "image-ingest") return step === "upload";
  if (option === "image-variants") return step === "delivery";
  return option !== "image-processing" || !directions.length;
}

function mapRoles<T extends Path>(path: T, roles: Roles, searches: Context["searches"], option?: string) {
  const has = (id: string) => path.products.includes(id);
  const mapped_role_indexes: number[] = [];
  const unmapped_role_indexes: number[] = [];
  for (const role of roles) {
    const mapped = role.supported_by.some(has) && role.required_products.every(has) && appliesToJob(option, role, searches);
    (mapped ? mapped_role_indexes : unmapped_role_indexes).push(role.index);
  }
  return { ...path, mapped_role_indexes, unmapped_role_indexes };
}

type Reference = ReturnType<typeof mapRoles> & { id: string };
const coversRoles = (path: Reference) => !path.unmapped.length && !path.unmapped_role_indexes.length;
const coversAnyRole = (path: Reference) => path.mapped_role_indexes.length > 0;

// Order by joint coverage only. No implication about unverified constraints or deployment readiness.
type Option = Alternatives["options"][number] & { unmapped_role_indexes?: number[] };
function readyForComparison(row: Option) {
  return !row.unmapped.length && !row.unmapped_role_indexes?.length &&
    !row.plan_changes.length && !row.stage_conflicts.length;
}

function ordered<T extends Option>(options: T[], multiple: boolean) {
  if (!multiple || options.some(o => o.id === "existing-authority")) return options;
  const pendingTiming = options.some(o => o.id === "image-processing");
  const eligible = (row: T) => readyForComparison(row) && !(pendingTiming && (row.id === "image-ingest" || row.id === "image-variants"));
  const first = (row: T) => eligible(row) && !row.purchases.length;
  if (options.some(first)) return options.toSorted((a, b) => Number(first(b)) - Number(first(a)));
  // A partial design can already require the same purchase as its complete extension.
  const head = options[0];
  if (!head?.purchases.length || eligible(head)) return options;
  const extension = options.find(row => eligible(row) && head.products.every(id => row.products.includes(id)) &&
    row.purchases.every(id => head.purchases.includes(id)));
  return extension ? [extension, ...options.filter(row => row !== extension)] : options;
}

function referenceFor(baseline: Reference, options: Reference[]) {
  if (coversRoles(baseline)) return baseline;
  return options.find(coversRoles) ?? [baseline, ...options].find(coversAnyRole);
}

/** Preserve any component still needed by a different job, including shared stores and intermediaries. */
function keepProducts(reference: Reference | undefined, roles: Roles, focus: Roles[number], required: ReadonlySet<string>) {
  if (!reference) return [];
  const retained = new Set(roles.filter(r => r.index !== focus.index && reference.mapped_role_indexes.includes(r.index))
    .flatMap(r => [...r.supported_by, ...r.required_products]));
  // The supplied roles can omit a capability present in the goal or in a recorded requirement.
  const other = new Set(required);
  for (const capability of focus.inferred_capabilities) other.delete(capability);
  const needs = dependencies(other);
  for (const { slug, capabilities } of reference.roles) {
    if (capabilities.some(cap => other.has(cap)) ||
        needs.some(dep => dep.product === slug && capabilities.includes(dep.capability))) retained.add(slug);
  }
  return reference.products.filter(id => retained.has(id));
}

// A role phrase cannot override an explicit exclusion, even before a new listing has capability claims.
function excluded(terms: Context["searches"][number]["terms"]) {
  const { refused, capabilities } = terms;
  if (!refused.size) return false;
  if (dependencies(capabilities).some(d => refused.has(d.product))) return true;
  return [...capabilities].some(cap => {
    const providers = loadCatalog().products.filter(p => p.capabilities.some(c => c.capability === cap));
    return providers.length > 0 && providers.every(p => refused.has(p.id));
  });
}

export function canInvestigate(terms: Context["searches"][number]["terms"]) {
  return !terms.declinedEmbedding && !terms.declinedModel && !terms.declinedFeature && !excluded(terms);
}

function documents(role: Roles[number], context: Context, known: string[]) {
  if (!context.readings.length) return [];
  const seen = new Set(known.map(listingKey));
  const direct = directRoleMatcher(context.searches[role.index]!.terms.phrase);
  return context.readings.flatMap(({ slug, excerpts, pages }) => {
    if (seen.has(listingKey(slug)) || !role.candidates.includes(slug) || role.supported_by.includes(slug)) return [];
    const hit = excerpts.find(ex => pages.some(p => p.url_ref === ex.url_ref && p.status === "ok" && p.suspicious_content === false) &&
      direct(context.quotes.get(ex.quote_ref) ?? ""));
    if (!hit) return [];
    seen.add(listingKey(slug));
    return [{ product: slug, quote_ref: hit.quote_ref, url_ref: hit.url_ref }];
  });
}

function comparisons(roles: Roles, reference: Reference | undefined, current: string[], context: Context) {
  const { leads, healthy } = context;
  const inReference = (id: string) => reference?.products.includes(id) ?? false;
  const known = [...current, ...reference?.products ?? []];
  return roles.flatMap(role => {
    const { terms, new_listings } = context.searches[role.index]!;
    const { omit } = terms;
    if (!canInvestigate(terms)) return [];
    const supported_alternatives = role.supported_by.filter(id => !inReference(id));
    const fresh = distinctAdditions(new_listings, known);
    const announcement_refs = leads.filter(lead => lead.direct_role_indexes.includes(role.index) &&
      allowedLead(lead, omit)).map(lead => lead.ref);
    const documentation_matches = documents(role, context, known);
    if (!supported_alternatives.length && !fresh.length && !announcement_refs.length && !documentation_matches.length) return [];
    return [{
      role_index: role.index, reference: reference?.id ?? null,
      other_role_indexes: roles.filter(r => r.index !== role.index).map(r => r.index),
      reference_products: role.supported_by.filter(inReference),
      keep_products: keepProducts(reference, roles, role, context.required),
      supported_alternatives, listing_candidates: matchingAdditions(fresh, healthy),
      announcement_refs, documentation_matches, fit: "not_assessed",
    }];
  });
}

/** Compare one job at a time. Listing and article matches never add a product to a design. */
export function compareRoles(designs: Alternatives, roles: Roles, context: Context) {
  const multiple = roles.length > 1 || context.required.size > 1;
  if (!roles.length) return { ...designs, options: ordered(designs.options, multiple), role_comparisons: [] };
  const baseline = mapRoles(designs.baseline, roles, context.searches);
  const options = ordered(designs.options.map(o => mapRoles(o, roles, context.searches, o.id)), multiple);
  if (options.some(o => o.id === "existing-authority")) return { baseline, options, role_comparisons: [] };
  const reference = referenceFor({ ...baseline, id: "baseline" }, options);
  return { baseline, options, role_comparisons: comparisons(roles, reference, baseline.products, context) };
}
