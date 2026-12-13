import type { adviceEvidence } from "./advice-evidence.ts";
import { goalQuery } from "./goal.ts";
import type { ProductIndex } from "./product-index.ts";
import { relevance, searchProducts } from "./product-search.ts";

// These edges follow the scope of the product citations. A role match alone cannot drop a required consumer or store.
const requiredProducts = [
  { feature: "object-event-notifications", product: "queues", capability: "async-messaging" },
  { feature: "iceberg-analytics", product: "basin-catalog", capability: "iceberg-catalog" },
  { feature: "iceberg-analytics", product: "r2", capability: "object-storage" },
  { feature: "iceberg-catalog", product: "r2", capability: "object-storage" },
  { feature: "streaming-ingestion", product: "r2", capability: "object-storage" },
];

export const dependencies = (required: Set<string>) => requiredProducts.filter(r => required.has(r.feature));
export const matchingAdditions = (found: string[], complete: boolean) => found.length || complete ? found : null;

/** Keep the individual listings for research. Spend the two comparison slots on distinct new names. */
export const listingKey = (id: string) => id.replace(/^product:/, "");
export function distinctAdditions(listings: string[] | null, known: string[]) {
  const seen = new Set(known.map(listingKey));
  const alternatives: string[] = [];
  for (const id of listings ?? []) {
    const key = listingKey(id);
    if (seen.has(key)) continue;
    seen.add(key);
    alternatives.push(id);
    if (alternatives.length === 2) break;
  }
  return alternatives;
}

function primaryCapabilities(required: Set<string>) {
  const other = new Set(dependencies(required).map(d => d.capability));
  return [...required].filter(cap => !other.has(cap));
}

function supportedCandidate(terms: ReturnType<typeof goalQuery>, url: string) {
  const coverage = terms.hints.get(url)?.capabilities;
  return coverage && primaryCapabilities(terms.capabilities).every(cap => coverage.some(c => c.capability === cap));
}

function rankRole(terms: ReturnType<typeof goalQuery>, directory: ProductIndex) {
  if (!terms.phrase) return [];
  // Several matching terms in a new official listing can outweigh a familiar vocabulary hint.
  return searchProducts(directory.products, terms)
    .filter(p => !terms.omit.has(p.slug))
    .map(p => ({ id: p.slug, matched: supportedCandidate(terms, p.url),
      direct: Math.max(1, ...p.listings.map(l => relevance(l.name + " " + l.description, terms))) }))
    .toSorted((a, b) => b.direct - a.direct);
}

/** Search each need independently, before applying any combined-query limits. Input text stays local. */
export function roleSearches(roles: ReturnType<typeof goalQuery>[], directory: ProductIndex, current: string[], added: Set<string>, complete: boolean) {
  return roles.map((terms, index) => {
    const ranked = rankRole(terms, directory);
    const top = ranked.slice(0, 3);
    const mapped = ranked.find(p => p.matched);
    if (mapped && !top.includes(mapped)) top[2] = mapped;
    const candidates = top.map(p => p.id);
    const fresh = ranked.filter(p => added.has(p.id)).map(p => p.id);
    const existing = ranked.filter(p => current.includes(p.id)).slice(0, 2).map(p => p.id);
    return { index, terms, candidates, current: existing, new_listings: matchingAdditions(fresh, complete) };
  });
}

type RoleSearches = ReturnType<typeof roleSearches>;
type Products = Awaited<ReturnType<typeof adviceEvidence>>["products"];

/** Preserve all jobs for a shared product in a single bounded documentation read. */
export function researchFocus(roles: RoleSearches, extra: Map<string, { phrase: string }>) {
  const targets = new Map<string, string[]>();
  for (const { candidates, terms } of roles) {
    const first = candidates[0];
    if (first) targets.set(first, [...(targets.get(first) ?? []), terms.phrase]);
  }
  for (const [slug, focus] of extra) {
    const primary = targets.get(slug);
    if (primary && !primary.includes(focus.phrase)) primary.push(focus.phrase);
  }
  return new Map([...targets].map(([slug, phrases]) => [slug, goalQuery(phrases.join(". "))]));
}

export function supportsRole(products: Products, id: string, capability: string) {
  return products.find(p => p.slug === id)?.claims.some(c =>
    c.capability === capability && c.kind === "capability" && c.basis !== "unverified");
}

export function roleEvidence(roles: RoleSearches, products: Products, researched: string[], omit: Set<string>) {
  return roles.map(({ terms, ...row }) => {
    const inferred_capabilities = [...terms.capabilities];
    const requires = dependencies(terms.capabilities);
    const available = requires.every(r => !omit.has(r.product) && supportsRole(products, r.product, r.capability));
    const primary = primaryCapabilities(terms.capabilities);
    const supported_by = row.candidates.filter(id => !terms.formConflict && available && primary.length &&
      primary.every(cap => supportsRole(products, id, cap)));
    return { ...row, new_listings: row.new_listings?.slice(0, 2) ?? null,
      inferred_capabilities, supported_by, required_products: [...new Set(requires.map(r => r.product))],
      researched: row.candidates.find(id => researched.includes(id)) ?? null };
  });
}

/** At most four groups of three candidates each. Restrict a design to evidence-backed roles only. */
export function combineRoles(groups: string[][], current: string[], products: Products, ga: boolean) {
  if (groups.length < 2 || groups.some(g => !g.length)) return;
  let variants: string[][] = [[]];
  for (const ids of groups) {
    variants = variants.flatMap(path => ids.map(id => path.includes(id) ? path : [...path, id]));
  }
  // A known blocker breaks ties before the number of additions. Unknown plan and stage stay unresolved.
  const blocked = new Set(products.filter(p => p.access.state === "plan_change" ||
    (ga && p.stage && p.stage.basis !== "unverified" && p.stage.value !== "generally-available")).map(p => p.slug));
  const changes = (row: string[]) => row.filter(id => !current.includes(id)).length;
  const blockers = (row: string[]) => row.filter(id => blocked.has(id)).length;
  return variants.toSorted((a, b) => blockers(a) - blockers(b) || changes(a) - changes(b) || a.length - b.length)[0];
}
