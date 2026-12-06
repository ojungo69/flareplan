import { DiscoverResult, type Model, type Product } from "../core/schema/model.ts";
import type { Requirement } from "../core/schema/records.ts";
import type { DirectoryEntry } from "./directory.ts";
import { guessCapabilities } from "./lexicon.ts";

export { guessCapabilities } from "./lexicon.ts";

type Candidate = DiscoverResult["candidates"][number];
type Catalog = Model["catalog"];

const PRE_GA = new Set(["beta", "private-beta"]);
const uniq = <T>(xs: T[]) => [...new Set(xs)];
const provides = (p: Product, capability: string) => p.capabilities.some((c) => c.capability === capability);

// Wrangler config keys for products that have no typed Binding variant; the config reader reports them as "other".
const OTHER_KEY_PRODUCT: Record<string, string> = { hyperdrive: "hyperdrive", vectorize: "vectorize", ai: "workers-ai", workflows: "workflows" };

/** Catalog products this project already uses, from every environment's bindings and from the code facts. */
export function productsInUse(m: Model): string[] {
  const used = new Set<string>();
  for (const env of m.config?.environments ?? []) {
    if (env.queue_consumers.length > 0) used.add("queues");
    for (const b of env.bindings) {
      if (b.type === "kv" || b.type === "d1" || b.type === "r2") used.add(b.type);
      else if (b.type === "queue_producer") used.add("queues");
      else if (b.type === "durable_object") used.add("durable-objects");
      else if (b.type === "other") {
        const product = OTHER_KEY_PRODUCT[b.config_key.split(/[.[]/)[0] ?? ""];
        if (product) used.add(product);
      }
    }
  }
  for (const f of m.code.facts) {
    if (f.kind.startsWith("kv.")) used.add("kv");
    else if (f.kind.startsWith("d1.")) used.add("d1");
    else if (f.kind.startsWith("queue.")) used.add("queues");
    else if (f.kind === "do.class") used.add("durable-objects");
  }
  return m.catalog.products.map((p) => p.id).filter((id) => used.has(id));
}

/** The Directory entries that no catalog product accounts for, matched by docs URL (never by name). */
export function unclassifiedProducts(directory: DirectoryEntry[], catalog: Catalog): { slug: string; name: string }[] {
  const known = new Set(catalog.products.map((p) => new URL(p.docs_url).href));
  return directory.filter((e) => !known.has(new URL(e.url).href)).map((e) => ({ slug: e.slug, name: e.name }));
}

interface Mode {
  /** Capabilities nobody here claims cannot be called missing: the product list may be partial. */
  incomplete?: boolean;
  /** An external system's capabilities are not in the catalog, so what it gives is unverified. */
  external?: boolean;
}

function candidate(catalog: Catalog, key: string, kind: Candidate["kind"], ids: string[], needed: string[], mode: Mode = {}): Candidate {
  const chosen = catalog.products.filter((p) => ids.includes(p.id));
  const out: Candidate = { key, kind, products: chosen.map((p) => p.id), satisfies: [], missing: [], unverified: [], facts: [], conditions: [] };
  for (const capability of needed) {
    const claims = chosen.flatMap((p) => p.capabilities.filter((c) => c.capability === capability));
    if (claims.length > 0) {
      // A claim that rests only on a product still in beta is not confirmed for production use.
      const preGa = claims.every((c) => PRE_GA.has(chosen.find((p) => p.id === c.product)?.status.value ?? ""));
      const statusFacts = preGa ? claims.flatMap((c) => chosen.find((p) => p.id === c.product)?.status.fact_ids ?? []) : [];
      (preGa ? out.unverified : out.satisfies).push(capability);
      out.facts.push({ capability, fact_ids: uniq([...claims.flatMap((c) => c.fact_ids), ...statusFacts]) });
      for (const c of claims) if (c.condition !== null) out.conditions!.push({ product: c.product, capability, condition: c.condition });
    } else {
      const gaps = chosen.flatMap((p) => (p.gaps ?? []).filter((g) => g.capability === capability));
      out.facts.push({ capability, fact_ids: uniq(gaps.flatMap((g) => g.fact_ids)) });
      (mode.incomplete || mode.external ? out.unverified : out.missing).push(capability);
    }
  }
  return out;
}

/**
 * Candidate designs for a requirement (spec §10): status quo and minimal change always, other ways to cover what is
 * missing, and keeping an external system when the requirement has one. No scores. `directory` is the product listing
 * already fetched by the caller; without it `unclassified_products` is empty because nothing was checked.
 */
export function discover(req: Requirement, m: Model, directory: DirectoryEntry[] = []): DiscoverResult {
  const catalog = m.catalog;
  const known = new Set(catalog.capabilities.map((c) => c.id));
  // Capabilities the agent wrote win; the lexicon guess only fills in when none are declared.
  const declared = req.input.capabilities.filter((c) => known.has(c));
  const capabilities = uniq(declared.length > 0 ? declared : guessCapabilities(`${req.input.title}\n${req.input.statement}`).map((g) => g.capability));

  const inUse = productsInUse(m);
  const inventoryComplete = m.config !== null && m.config.dynamic.length === 0 && m.config.environments.every((e) => e.unresolved.length === 0);
  const statusQuo = candidate(catalog, "status-quo", "status-quo", inUse, capabilities, { incomplete: !inventoryComplete });
  const candidates: Candidate[] = [statusQuo];

  const rank = (p: Product) => (PRE_GA.has(p.status.value) ? 1 : 0);
  // Greedy cover of what the status quo lacks: the product that closes most of it, GA before beta, then catalog order.
  const unused = catalog.products.filter((p) => !inUse.includes(p.id));
  const score = (rest: string[]) => unused.map((p) => ({ p, n: rest.filter((c) => provides(p, c)).length })).filter((x) => x.n > 0);
  const plan = (first?: Product): string[] => {
    const added: string[] = first ? [first.id] : [];
    let rest = statusQuo.missing.filter((c) => !first || !provides(first, c));
    for (;;) {
      const best = score(rest).filter((x) => !added.includes(x.p.id)).sort((a, b) => b.n - a.n || rank(a.p) - rank(b.p))[0];
      if (!best) break;
      added.push(best.p.id);
      rest = rest.filter((c) => !provides(best.p, c));
    }
    return added;
  };

  const minimal = plan();
  candidates.push(candidate(catalog, "minimal-change", "minimal-change", [...inUse, ...minimal], capabilities, { incomplete: !inventoryComplete }));
  const first = score(statusQuo.missing);
  const top = Math.max(0, ...first.map((x) => x.n));
  for (const { p } of first.filter((x) => x.n === top && x.p.id !== minimal[0])) {
    candidates.push(candidate(catalog, `add-${p.id}`, "new-service", [...inUse, ...plan(p)], capabilities, { incomplete: !inventoryComplete }));
  }

  const { source_of_truth, external_writers } = req.input.semantics;
  if (source_of_truth === "external" || (external_writers ?? []).length > 0) {
    const extra = source_of_truth === "external" ? ["hyperdrive"] : [];
    candidates.push(candidate(catalog, "keep-external", "keep-external", [...inUse, ...extra], capabilities, { external: true }));
  }

  return DiscoverResult.parse({ capabilities, candidates, unclassified_products: unclassifiedProducts(directory, catalog) });
}
