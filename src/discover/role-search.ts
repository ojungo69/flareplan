import type { adviceEvidence } from "./advice-evidence.ts";
import { goalQuery } from "./goal.ts";
import type { ProductIndex } from "./product-index.ts";
import { relevance, searchProducts } from "./product-search.ts";
import { dependencies } from "./dependencies.ts";

export { dependencies } from "./dependencies.ts";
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

function rankRole(terms: ReturnType<typeof goalQuery>, directory: ProductIndex, added: Set<string>) {
  if (!terms.phrase) return [];
  // Several matching terms in a new official listing can outweigh a product reviewed for the job. In a listing that
  // was there at the review, the same words are a coincidence: Durable Objects describes itself with "object storage".
  const rows = searchProducts(directory.products, terms)
    .filter(p => !terms.omit.has(p.slug))
    .map(p => ({ id: p.slug, matched: supportedCandidate(terms, p.url),
      direct: Math.max(1, ...p.listings.map(l => relevance(l.name + " " + l.description, terms))) }));
  const reviewed = rows.some(p => p.matched);
  const coincidence = (p: typeof rows[number]) => Number(reviewed && !p.matched && !added.has(p.id));
  return rows.toSorted((a, b) => coincidence(a) - coincidence(b) || b.direct - a.direct);
}

/** Search each need independently, before applying any combined-query limits. Input text stays local. */
export function roleSearches(roles: ReturnType<typeof goalQuery>[], directory: ProductIndex, current: string[], added: Set<string>, complete: boolean) {
  return roles.map((terms, index) => {
    const ranked = rankRole(terms, directory, added);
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

/**
 * Preserve all jobs for a shared product in a single bounded documentation read. Read the product reviewed for a job. The
 * other candidates share a word with it at most, so they are worth a read only while the job has no such product.
 */
export function researchFocus(roles: RoleSearches, products: Products, omit: Set<string>, extra: Map<string, { phrase: string }>) {
  const targets = new Map<string, string[]>();
  const open = new Set<string>();
  for (const role of roles) {
    const [reviewed] = supporters(role, products, omit);
    const first = reviewed ?? role.candidates[0];
    if (first) targets.set(first, [...(targets.get(first) ?? []), role.terms.phrase]);
    if (!reviewed) for (const id of role.candidates) open.add(id);
  }
  for (const [slug, focus] of extra) {
    const primary = targets.get(slug);
    if (primary && !primary.includes(focus.phrase)) primary.push(focus.phrase);
  }
  return { priority: new Map([...targets].map(([slug, phrases]) => [slug, goalQuery(phrases.join(". "))])), open };
}

export function supportsRole(products: Products, id: string, capability: string) {
  return products.find(p => p.slug === id)?.claims.some(c =>
    c.capability === capability && c.kind === "capability" && c.basis !== "unverified");
}

/** Candidates reviewed for everything a job asks for, once what they cannot run without is available too. */
function supporters({ candidates, terms }: RoleSearches[number], products: Products, omit: Set<string>) {
  const available = dependencies(terms.capabilities).every(r => !omit.has(r.product) && supportsRole(products, r.product, r.capability));
  const primary = primaryCapabilities(terms.capabilities);
  if (terms.formConflict || !available || !primary.length) return [];
  return candidates.filter(id => primary.every(cap => supportsRole(products, id, cap)));
}

export function roleEvidence(roles: RoleSearches, products: Products, researched: string[], omit: Set<string>) {
  return roles.map(role => {
    const { terms, ...row } = role;
    return { ...row, new_listings: row.new_listings?.slice(0, 2) ?? null,
      inferred_capabilities: [...terms.capabilities], supported_by: supporters(role, products, omit),
      required_products: [...new Set(dependencies(terms.capabilities).map(r => r.product))],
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
