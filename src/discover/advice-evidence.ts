import { checkSeedFacts } from "../collect/sources/facts.ts";
import { isShareableSourceText, isShareableSourceUrl } from "../collect/sources/public-text.ts";
import type { Fetcher } from "../core/io.ts";
import { shownAsIs, untrustedText } from "../core/output.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { loadSeedFacts } from "./catalog.ts";
import { catalogReferences, verifiedPassage } from "./catalog-check.ts";
import { planAccess, planFactIds, type PlanInput } from "./plan-access.ts";
import { productHomeUrl } from "./product-id.ts";
import type { IndexedProduct } from "./product-index.ts";

interface Selection {
  slug: string;
  listing?: IndexedProduct;
  role?: string;
}

// These are the precise claims each architectural role uses, even if the query did not name the service.
const roleClaims: Record<string, string[]> = {
  sandbox: ["isolated-code-execution", "isolated-linux-commands"], "dynamic-workers": ["runtime-worker-loading", "isolated-code-execution"],
  artifacts: ["git-compatible-repositories"], containers: ["container-image-runtime"],
  kv: ["key-value"], d1: ["single-winner"], "durable-objects": ["per-entity-serialization"],
  r2: ["object-storage"], images: ["image-transformation"], stream: ["video-streaming"],
  queues: ["async-messaging", "at-least-once-delivery"], workflows: ["durable-multistep-execution"],
  k2: ["durable-event-replay"], "basin-pipelines": ["streaming-ingestion"],
  "basin-sql": ["iceberg-analytics"], "basin-catalog": ["iceberg-catalog"],
  "ai-gateway": ["model-gateway"], "ai-search": ["managed-retrieval"], vectorize: ["vector-similarity-search"],
  "workers-ai": ["ai-inference"], "agent-memory": ["agent-memory"], hyperdrive: ["external-db-acceleration"],
  flagship: ["feature-rollout"], "waiting-room": ["visitor-admission"], turnstile: ["form-bot-check"],
};

function cite(entries: Untrusted[], source: string, text: string | null | undefined, provenance: Untrusted["provenance"] = "documented") {
  if (!text || !shownAsIs(text) || !isShareableSourceText(text)) return null;
  entries.push({ source, text, provenance });
  return source;
}

function passages(ids: Set<string>, facts: ReadonlyMap<string, SourceFact>, offline: boolean, untrusted: Untrusted[], offset: number) {
  return [...ids].map((id, i) => {
    const fact = facts.get(id);
    const passage = verifiedPassage(fact);
    const key = "facts[" + (offset + i) + "].";
    const usable = fact && fact.freshness !== "unavailable";
    return {
      id, freshness: offline ? "snapshot" : fact?.freshness ?? "unavailable",
      fetched_at: usable ? fact.fetched_at : null, needs_review: fact?.needs_review ?? false,
      suspicious_content: usable ? fact.suspicious_content : null,
      url_ref: fact && isShareableSourceUrl(fact.url) ? cite(untrusted, key + "url", fact.url) : null,
      quote_ref: cite(untrusted, key + "quote", passage?.text),
      ...(passage?.normalized ? { link_marker_normalized: true } : {}),
      ...(fact?.applies_to && fact.applies_to !== "unspecified" ? { scope_ref: cite(untrusted, key + "scope", fact.applies_to, "inferred") } : {}),
    };
  });
}

interface Reading { fetcher: Fetcher; now: string; offline: boolean }

export async function adviceReferences(ids: Set<string>, options: Reading, untrusted: Untrusted[], offset = 0) {
  const checks = options.offline ? null : await checkSeedFacts(ids, options.fetcher, options.now);
  const facts = checks ? new Map([...checks].map(([id, value]) => [id, value.fact]))
    : new Map(loadSeedFacts().filter(f => ids.has(f.id)).map(f => [f.id, f]));
  const evidence = passages(ids, facts, options.offline, untrusted, offset);
  const missing = new Set(evidence.filter(f => !f.url_ref || !f.quote_ref || f.suspicious_content).map(f => f.id));
  for (const id of missing) facts.delete(id);
  return { verified: facts, facts: evidence, unresolved: [...missing] };
}

/** Fetch each cited page once. A failed online read cannot inherit a packaged plan or maturity judgment. */
export async function adviceEvidence(
  selected: Selection[], capabilities: Set<string>, plans: PlanInput,
  options: Reading & { blocked: ReadonlySet<string> }, untrusted: Untrusted[],
) {
  const references = selected.map(({ slug, listing, role }) => {
    const ids = new Set(capabilities);
    const separateUse = role === "public-web-results" || role === "browser-control";
    if (role && !separateUse && role !== "single-service" && role !== "recover-database") {
      for (const id of roleClaims[slug] ?? []) if (!options.blocked.has(id)) ids.add(id);
    }
    return catalogReferences(listing ?? { url: productHomeUrl(slug) }, ids);
  });
  const ids = new Set(selected.flatMap(({ slug }, i) => [...references[i]!.ids, ...planFactIds(slug, capabilities)]));
  const { verified, facts, unresolved } = await adviceReferences(ids, options, untrusted);
  const products = selected.map(({ slug, listing }, i) => {
    const { condition, ...access } = planAccess(slug, plans, verified, capabilities);
    const key = "products[" + i + "].";
    const { stage, claims } = references[i]!;
    const unavailable = (ref: { fact_ids: string[] }) => ref.fact_ids.some(id => !verified.has(id));
    const reading = options.offline ? "snapshot" : "rechecked";
    const basis = (ref: { fact_ids: string[] }) => unavailable(ref) ? "unverified" : reading;
    return {
      slug, listed_in: listing?.listings.map(row => row.source) ?? [],
      name_ref: cite(untrusted, key + "name", listing?.name),
      url_ref: cite(untrusted, key + "url", listing?.url),
      summary_ref: cite(untrusted, key + "summary", listing && untrustedText(listing.description)),
      access: { ...access, basis: access.fact_ids.length ? basis(access) : "unverified", condition_ref: cite(untrusted, key + "condition", condition, "inferred") },
      stage: stage ? { ...stage, basis: basis(stage) } : null,
      claims: claims.map(({ kind, capability, fact_ids, condition, preview_stage }, j) => ({
        kind, capability, fact_ids, basis: basis({ fact_ids }), ...(preview_stage ? { preview_stage } : {}),
        condition_ref: cite(untrusted, key + "claims[" + j + "].condition", condition, "inferred"),
      })),
    };
  });
  return { products, facts, unresolved };
}
