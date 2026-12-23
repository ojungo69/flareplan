import type { adviceEvidence } from "./advice-evidence.ts";
import { loadCatalog } from "./catalog.ts";
import { separateDatabaseWork } from "./implementation-questions.ts";
import { combineRoles, dependencies, supportsRole } from "./role-search.ts";
import { examplesFor, type designs } from "./choices.ts";

type Option = ReturnType<typeof designs>[number];
type Products = Awaited<ReturnType<typeof adviceEvidence>>["products"];
type Product = Products[number];

// A second store cannot supply an atomicity or consistency guarantee to a KV lookup.
// Leave the job open until the agent separates an independent, stale-tolerant cache.
export function requiresSeparateLookup(required: ReadonlySet<string>, parts: string[]) {
  if (!required.has("key-value")) return false;
  const kv = loadCatalog().products.find(p => p.id === "kv");
  const conflicts = kv?.gaps?.map(g => g.capability).filter(id => required.has(id)) ?? [];
  return conflicts.length > 0 && !separateDatabaseWork(parts, conflicts);
}

function coverage(slugs: string[], products: Products, required: Set<string>, individual = false) {
  const roles = slugs.map(slug => {
    const product = products.find(p => p.slug === slug);
    const capabilities = product?.claims.filter(c => c.basis !== "unverified" && c.kind === "capability").map(c => c.capability) ?? [];
    return { slug, capabilities };
  });
  const mapped = new Set(roles.flatMap(role => role.capabilities));
  if (!individual) for (const dep of dependencies(required)) {
    if (!slugs.includes(dep.product) || !supportsRole(products, dep.product, dep.capability)) mapped.delete(dep.feature);
  }
  return { roles, unmapped: [...required].filter(cap => !mapped.has(cap)) };
}

const preview = (product: Product) => (product.stage?.basis !== "unverified" &&
  (product.stage?.value === "beta" || product.stage?.value === "private-beta")) ||
  product.claims.some(c => c.basis !== "unverified" && c.preview_stage !== undefined);
const knownStage = (product: Product) => !!product.stage && product.stage.basis !== "unverified" &&
  !product.claims.some(c => c.preview_stage !== undefined && c.basis === "unverified");

// A pair is useful only if each side contributes a distinct required capability and the union names every role.
function pairFor(products: Products, required: Set<string>, current: string[]): string[] | undefined {
  if (required.size < 2) return;
  const ordered = [...products.filter(p => current.includes(p.slug)), ...products.filter(p => !current.includes(p.slug))];
  const individual = ordered.map(p => coverage([p.slug], products, required, true));
  if (individual.some(c => !c.unmapped.length)) return;
  for (const [i, first] of individual.entries()) {
    const j = individual.findIndex((second, k) => k > i && first.unmapped.every(cap => !second.unmapped.includes(cap)));
    if (j < 0) continue;
    return [ordered[i]!.slug, ordered[j]!.slug];
  }
}

const sharedGuarantees = new Set([
  "strong-consistency", "atomic-conditional-write", "single-winner", "multi-statement-transaction",
  "per-entity-serialization", "at-least-once-delivery", "dead-letter",
]);

function complementary(products: Products, required: Set<string>, current: string[]) {
  if (required.has("managed-retrieval") && required.has("vector-similarity-search")) return;
  const pair = pairFor(products, required, current);
  if (pair || required.size < 3 || [...required].some(cap => sharedGuarantees.has(cap))) return pair;
  // A required intermediary can have its own job. The caller verifies it and the full union again.
  const support = dependencies(required).map(d => d.product);
  if (!support.length) return;
  const { unmapped } = coverage(support, products, required);
  if (unmapped.length < required.size) return pairFor(products, new Set(unmapped), current);
}

// An explicit role list can omit a job present in the original or recorded requirement.
// Add at most one evidenced option. Never use this to borrow a guarantee across components.
function completeRoles(slugs: string[], products: Products, required: Set<string>, considered: Set<string>) {
  const open = coverage(slugs, products, required).unmapped;
  if (!open.length) return slugs;
  if (open.some(id => sharedGuarantees.has(id))) return;
  if (required.has("managed-retrieval") && required.has("vector-similarity-search")) return;
  const matches = products.filter(p => !slugs.includes(p.slug) && open.every(id => supportsRole(products, p.slug, id)));
  if (matches.length !== 1 || !considered.has(matches[0]!.slug)) return;
  const result = [...slugs, matches[0]!.slug];
  return coverage(result, products, required).unmapped.length ? undefined : result;
}

function chooseRoles(products: Products, current: string[], required: Set<string>, limits: { groups: string[][]; ga: boolean },
  missing: string[], candidates: Option[]): Option | undefined {
  const existing = !missing.length;
  if (existing && limits.groups.length < 2) return;
  const groups = existing ? limits.groups.map(group => group.filter(id => current.includes(id))) : limits.groups;
  const roles = groups.length > 1 ? combineRoles(groups, current, products, limits.ga)
    : complementary(products, required, current);
  if (!roles?.length) return;
  const needed = dependencies(required);
  if (needed.some(r => !supportsRole(products, r.product, r.capability))) return;
  const selected = [...new Set([...roles, ...needed.map(r => r.product)])];
  const considered = new Set([...current, ...candidates.filter(o => o.products.length === 1).flatMap(o => o.products)]);
  const combined = completeRoles(selected, products, required, considered);
  if (!combined || combined.length < 2) return;
  if (existing) {
    if (combined.some(id => !current.includes(id))) return;
    return {
      id: "existing-roles", products: combined,
      when: "The existing products serve these roles in the target environment.",
      benefit: "Keep the current stack if it already covers the work.",
      tradeoff: "Verify the active integrations, limits, failure handling and costs.",
      skip_when: "A required capability is missing or a different implementation removes a material constraint.",
    };
  }
  return {
    id: "complementary-roles", products: combined,
    when: "These roles correspond to independent requirements and their documented conditions hold.",
    benefit: "Each component supplies a capability that would otherwise need separate evidence.",
    tradeoff: "Verify the integration, failure recovery, consistency boundary and total charges separately.",
    skip_when: "A role is optional, already covered outside Cloudflare or incompatible with another.",
  };
}

/** A job without a reviewed product must not keep the others from being designed together, nor look like one that is done. */
function partialRoles(products: Product[], current: string[], required: Set<string>, limits: { groups: string[][]; ga: boolean },
  missing: string[], candidates: Option[]): Option | undefined {
  if (!missing.length) return;
  const possible = new Set([...required].filter(cap => products.some(p => supportsRole(products, p.slug, cap)) &&
    dependencies(new Set([cap])).every(d => supportsRole(products, d.product, d.capability))));
  const joint = chooseRoles(products, current, possible, { ...limits, groups: limits.groups.filter(g => g.length) }, missing, candidates);
  return joint && {
    ...joint, id: "partial-roles",
    when: "These products cover some of the jobs, and their documented conditions hold.",
    benefit: "The covered jobs can be planned while the open ones are researched.",
    skip_when: "An open job turns out to need a different design for the others.",
  };
}

export function compareDesigns(candidates: Option[], products: Products, current: string[], required: Set<string>,
  limits: { groups: string[][]; ga: boolean; omit: Set<string>; partial?: boolean; unconfirmed?: string[]; suppliedVectors?: boolean }) {
  const eligible = products.filter(p => !limits.omit.has(p.slug));
  const baseline = { products: current, ...coverage(current, eligible, required) };
  const choose = limits.groups.every(g => g.length) ? chooseRoles : partialRoles;
  const pair = choose(eligible, current, required, limits, baseline.unmapped, candidates);
  const options = [...candidates];
  if (pair && !options.some(o => o.id === "existing-authority" || (pair.products.every(slug => o.products.includes(slug))
    && (pair.id !== "existing-roles" || o.products.length === pair.products.length)))) {
    options.push(pair);
  }
  const rows = options.map(option => {
    const selected = products.filter(row => option.products.includes(row.slug));
    const absent = option.products.filter(slug => !selected.some(row => row.slug === slug));
    const example_fact_ids = examplesFor(option, required, limits.suppliedVectors);
    const slugs = (matches: (p: Product) => boolean) => selected.filter(matches).map(p => p.slug);
    const previews = slugs(preview);
    const diff = option.products.filter(id => !current.includes(id));
    const check_existing = diff.filter(id => limits.unconfirmed?.includes(id));
    return {
      ...option, ...coverage(option.products, products, required),
      ...(example_fact_ids.length ? { example_fact_ids } : {}),
      added: diff.filter(id => !check_existing.includes(id)), check_existing,
      added_basis: limits.partial ? "incomplete_project" : "reported_products",
      plan_changes: slugs(p => p.access.state === "plan_change"),
      purchases: slugs(p => p.access.state === "additional_purchase" || p.access.requires_add_on === true),
      access_unresolved: [...slugs(p => p.access.state === "plan_needed" || p.access.state === "unverified"), ...absent],
      previews, stage_unresolved: [...slugs(p => !knownStage(p)), ...absent], stage_conflicts: limits.ga ? previews : [], fit: "not_assessed",
    };
  });
  return { baseline, options: rows };
}
