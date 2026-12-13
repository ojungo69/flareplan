import { sha256Hex } from "../core/canonical.ts";
import { Key } from "../core/schema/common.ts";
import { currentEvidence, isProjectCapability } from "./catalog.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { DiscoverResult, type Model, type Product } from "../core/schema/model.ts";
import type { Requirement } from "../core/schema/records.ts";
import type { DirectoryEntry } from "./directory.ts";
import { goalQuery } from "./goal.ts";
import { dependencies } from "./dependencies.ts";

export { guessCapabilities } from "./lexicon.ts";

type Candidate = DiscoverResult["candidates"][number];
type Catalog = Model["catalog"];

const PRE_GA = new Set(["beta", "private-beta"]);
const uniq = <T>(xs: T[]) => [...new Set(xs)];
const provides = (p: Product, capability: string, facts: Model["facts"], allowPreview = false) =>
  (allowPreview || !stageLimitsClaim(p, facts)) &&
  p.capabilities.some(c => c.capability === capability && (allowPreview || !c.preview_stage) && currentEvidence(c, facts));

/** A known preview or an unverified GA claim leaves production suitability open. An unknown stage makes no GA claim. */
const stageLimitsClaim = (p: Product, facts: Model["facts"]) =>
  PRE_GA.has(p.status.value) || (p.status.value === "generally-available" && !currentEvidence(p.status, facts));

// Wrangler config keys for products that have no typed Binding variant; the config reader reports them as "other".
const OTHER_KEY_PRODUCT: Record<string, string> = {
  hyperdrive: "hyperdrive", vectorize: "vectorize", ai: "workers-ai", workflows: "workflows", artifacts: "artifacts",
  browser: "browser-run", images: "images", stream: "stream", worker_loaders: "dynamic-workers", send_email: "email-service",
};

export function envProducts(env: NonNullable<Model["config"]>["environments"][number]): Set<string> {
  const used = new Set<string>();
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
  return used;
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

/** True when the environments bind different products, so "this project uses X" holds only for some of them. */
export function environmentsDiffer(m: Pick<Model, "config">): boolean {
  const sets = (m.config?.environments ?? []).map(envProducts);
  return sets.some((s) => !sameSet(s, sets[0]!));
}

/** The catalog product a code fact belongs to; undefined for facts that name none (env.use, handler, fetch.external). */
export function factProduct(kind: string): string | undefined {
  if (kind.startsWith("kv.")) return "kv";
  if (kind.startsWith("d1.")) return "d1";
  if (kind.startsWith("queue.")) return "queues";
  return kind === "do.class" ? "durable-objects" : undefined;
}

const PRODUCT_CONFIG_KEYS: Record<string, readonly string[]> = {
  kv: ["kv_namespaces"],
  d1: ["d1_databases"],
  r2: ["r2_buckets"],
  queues: ["queues", "queues.producers", "queues.consumers"],
  "durable-objects": ["durable_objects", "durable_objects.bindings", "migrations", "exports"],
};

function envMayHaveProduct(env: NonNullable<Model["config"]>["environments"][number], product: string): boolean {
  const keys = PRODUCT_CONFIG_KEYS[product] ?? [];
  return env.unresolved.some((u) => u.key === "*" || keys.includes(u.key));
}

/**
 * Catalog products used in every environment. The code facts add a product only when no environment list rules it out:
 * code that calls a binding declared in staging alone is not status quo for production, whereas an environment whose
 * bindings for that product are unresolved cannot rule it out. Without a readable config the code facts are all there is.
 */
export function productsInUse(m: Pick<Model, "config" | "catalog" | "code">): string[] {
  const envs = m.config?.environments ?? [];
  const sets = envs.map(envProducts);
  const used = new Set<string>(sets.length === 0 ? [] : [...sets[0]!].filter((x) => sets.every((s) => s.has(x))));
  for (const f of m.code.facts) {
    const product = factProduct(f.kind);
    if (product && envs.every((env, i) => sets[i]!.has(product) || envMayHaveProduct(env, product))) used.add(product);
  }
  return m.catalog.products.map((p) => p.id).filter((id) => used.has(id));
}

export function unconfirmedProducts(m: Pick<Model, "config">, inUse: readonly string[]): Set<string> {
  const envs = m.config?.environments ?? [];
  const sets = envs.map(envProducts);
  // An environment not read (its name holds a home path, or the env map is computed) may bind other products.
  const unreadEnv = envs[0]?.unresolved.some((u) => u.key === "env") ?? false;
  // The only email binding we read is send_email. It identifies the product but cannot establish its other features.
  return new Set(inUse.filter((id) => id === "email-service" || envs.length === 0 || unreadEnv || !sets.every((s) => s.has(id))));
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
  /** A claim whose facts are not all current in here is no longer established. */
  facts: Model["facts"];
  /** Products carried over as status quo whose use is unconfirmed in at least one environment. */
  unconfirmed?: ReadonlySet<string>;
  /** Unconfirmed status-quo products that this candidate adopts by configuring them explicitly across environments. */
  configured?: ReadonlySet<string>;
  declined?: ReadonlySet<string>;
}

function setupCondition(product: string, capability: string, mode: Mode): string | null {
  if (product === "email-service" && capability === "inbound-email") {
    return mode.unconfirmed?.has(product)
      ? "The send_email binding covers sending only. No incoming route to this Worker has been verified."
      : "Enable Email Routing for the receiving domain, list recipients in Wrangler's top-level addresses field and implement the Worker's email() handler.";
  }
  if (!mode.configured?.has(product) || (product === "email-service" && capability === "transactional-email")) return null;
  return `Configure ${product} explicitly in every environment where its binding is missing or unresolved.`;
}

function prerequisites(chosen: Product[], capability: string, mode: Mode) {
  return dependencies(new Set([capability])).map(edge => {
    const product = chosen.find(p => p.id === edge.product);
    const confirmed = !!product && !mode.unconfirmed?.has(product.id) && provides(product, edge.capability, mode.facts);
    const claims = product?.capabilities.filter(c => c.capability === edge.capability) ?? [];
    return { confirmed, claims, stage: product?.status.fact_ids ?? [] };
  });
}

function recordClaims(out: Candidate, chosen: Product[], capability: string, claims: Product["capabilities"], mode: Mode): void {
  // Capability evidence and an explicitly claimed GA stage must both still hold.
  const providers = chosen.filter((p) => provides(p, capability, mode.facts));
  const required = prerequisites(chosen, capability, mode);
  const established = providers.some((p) => !mode.unconfirmed?.has(p.id)) && required.every(p => p.confirmed);
  const evidence = [...claims, ...required.flatMap(p => p.claims)];
  const statusFacts = providers.length > 0 ? [] : claims.flatMap((c) => chosen.find((p) => p.id === c.product)?.status.fact_ids ?? []);
  (established ? out.satisfies : out.unverified).push(capability);
  out.facts.push({ capability, fact_ids: uniq([...evidence.flatMap((c) => c.fact_ids), ...statusFacts, ...required.flatMap(p => p.stage)]) });
  const notedConfigured = new Set<string>();
  for (const c of evidence) {
    if (c.condition !== null) out.conditions!.push({ product: c.product, capability, condition: c.condition });
    const condition = setupCondition(c.product, capability, mode);
    if (condition && !notedConfigured.has(c.product)) {
      notedConfigured.add(c.product);
      out.conditions!.push({ product: c.product, capability, condition });
    }
  }
}

function candidate(catalog: Catalog, key: string, kind: Candidate["kind"], ids: string[], needed: string[], mode: Mode): Candidate {
  const chosen = catalog.products.filter((p) => ids.includes(p.id));
  const out: Candidate = { key, kind, products: chosen.map((p) => p.id), satisfies: [], missing: [], unverified: [], facts: [], conditions: [] };
  for (const capability of needed) {
    if (mode.declined?.has(capability)) {
      out.unverified.push(capability);
      out.facts.push({ capability, fact_ids: [] });
      continue;
    }
    const claims = chosen.flatMap((p) => p.capabilities.filter((c) => c.capability === capability));
    if (claims.length > 0) {
      recordClaims(out, chosen, capability, claims, mode);
    } else {
      const gaps = chosen.flatMap((p) => (p.gaps ?? []).filter((g) => g.capability === capability));
      const gapFacts = uniq(gaps.flatMap((g) => g.fact_ids));
      out.facts.push({ capability, fact_ids: gapFacts });
      // "Missing" is a negative claim: it needs a documented gap in every chosen product. A product the catalog is silent
      // about (Hyperdrive's external database, say) may give the capability, so one product's gap is not enough.
      const everyProductGap = chosen.length > 0 && chosen.every((p) => (p.gaps ?? []).some((g) => g.capability === capability && g.fact_ids.length > 0 && currentEvidence(g, mode.facts)));
      (mode.incomplete || mode.external || !everyProductGap ? out.unverified : out.missing).push(capability);
    }
  }
  return out;
}

// Nested docs paths and long product IDs still need a stable, valid proposal key.
function alternativeKey(product: string): string {
  const key = `add-${product}`;
  return Key.safeParse(key).success ? key : `add-product-${sha256Hex(product).slice(0, 16)}`;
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
  const unknown = req.input.capabilities.filter((c) => !known.has(c) && !isProjectCapability(c));
  if (unknown.length > 0) {
    const allowed = [...known];
    throw new FlareplanError("E_VALIDATION", { path: "requirement.input.capabilities", expected: "capability ids from the catalog", got: String(unknown.length), allowed, did_you_mean: didYouMean(unknown[0]!.slice(0, 80), allowed) });
  }
  const declared = req.input.capabilities.length > 0;
  const { title, statement } = req.input;
  // A shortened first line from start is not a second request with fewer constraints.
  const text = statement.startsWith(title.replace(/…$/, "")) ? statement : [title, statement].join(". ");
  const { capabilities: guesses, omit, blocked: declined } = goalQuery(text);
  const capabilities = uniq(declared ? req.input.capabilities : [...guesses]);

  const inUse = productsInUse(m);
  const unconfirmed = unconfirmedProducts(m, inUse);
  for (const product of inUse) if (omit.has(product)) unconfirmed.add(product);
  // A partly scanned repo (code.scope.not_examined) or environments that bind different products cannot prove an absence.
  const inventoryComplete = m.config !== null && m.config.dynamic.length === 0 && m.config.environments.every((e) => e.unresolved.length === 0) && m.code.scope.not_examined.length === 0 && !environmentsDiffer(m);
  const mode: Mode = { incomplete: !inventoryComplete, facts: m.facts, unconfirmed, declined };
  const statusQuo = candidate(catalog, "status-quo", "status-quo", inUse, capabilities, mode);
  const candidates: Candidate[] = [statusQuo];

  // A beta product is still worth showing when no current GA claim exists. Its candidate stays unverified.
  const lacking = capabilities.filter(c => !declined.has(c) && !statusQuo.satisfies.includes(c));
  const establishedCoverage = new Set(lacking.filter((c) => catalog.products.some((p) => provides(p, c, m.facts))));
  const blocked = new Set(dependencies(new Set(lacking)).filter(d => omit.has(d.product)).map(d => d.feature));
  const covers = (p: Product, c: string) => !blocked.has(c) && provides(p, c, m.facts, !establishedCoverage.has(c));

  const rank = (p: Product) => (stageLimitsClaim(p, m.facts) ? 1 : 0);
  const partialRank = (p: Product) => (unconfirmed.has(p.id) ? 0 : 1);
  // Greedy cover of what the status quo lacks: include unconfirmed products so minimal-change can explicitly configure them across all environments.
  const unused = catalog.products.filter(p => !omit.has(p.id) && (!inUse.includes(p.id) || unconfirmed.has(p.id)));
  const score = (rest: string[]) => unused.map((p) => ({ p, n: rest.filter((c) => covers(p, c)).length })).filter((x) => x.n > 0);
  const plan = (first?: Product): string[] => {
    const added: string[] = first ? [first.id] : [];
    let rest = lacking.filter((c) => !first || !covers(first, c));
    for (;;) {
      const best = score(rest)
        .filter((x) => !added.includes(x.p.id))
        .sort((a, b) => b.n - a.n || rank(a.p) - rank(b.p) || partialRank(a.p) - partialRank(b.p))[0];
      if (!best) break;
      added.push(best.p.id);
      rest = rest.filter((c) => !covers(best.p, c));
    }
    // A current store may be missing its consumer. Keep the declared requirements unchanged.
    const proposed = catalog.products.filter(p => inUse.includes(p.id) || added.includes(p.id));
    const required = dependencies(new Set(lacking)).filter(d => !omit.has(d.product) &&
      proposed.some(p => p.capabilities.some(c => c.capability === d.feature)));
    return uniq([...added, ...required.map(d => d.product)]);
  };
  const plannedMode = (planned: readonly string[]): Mode => {
    const remaining = new Set([...unconfirmed].filter((id) => !planned.includes(id)));
    const configured = new Set(planned.filter((id) => unconfirmed.has(id)));
    return { ...mode, unconfirmed: remaining, configured };
  };

  const minimal = plan();
  candidates.push(candidate(catalog, "minimal-change", "minimal-change", uniq([...inUse, ...minimal]), capabilities, plannedMode(minimal)));
  const first = score(lacking);
  const top = Math.max(0, ...first.map((x) => x.n));
  for (const { p } of first.filter((x) => x.n === top && x.p.id !== minimal[0])) {
    const extra = plan(p);
    candidates.push(candidate(catalog, alternativeKey(p.id), "new-service", uniq([...inUse, ...extra]), capabilities, plannedMode(extra)));
  }

  const { source_of_truth, external_writers } = req.input.semantics;
  if (source_of_truth === "external" || (external_writers ?? []).length > 0) {
    const extra = source_of_truth === "external" ? ["hyperdrive"] : [];
    candidates.push(candidate(catalog, "keep-external", "keep-external", [...inUse, ...extra], capabilities, { ...mode, external: true }));
  }

  const included = new Set(candidates.flatMap((c) => c.products));
  const product_availability = catalog.products.filter((p) => included.has(p.id)).map((p) => ({
    product: p.id,
    recorded_stage: p.status.value,
    facts: p.status.fact_ids.map((id) => {
      const fact = m.facts.get(id);
      return { id, freshness: fact?.freshness ?? "unavailable", active: !!fact && !fact.needs_review && !fact.retired && !fact.set_aside };
    }),
  }));
  const evidence = catalog.project_evidence?.filter(link => capabilities.includes(link.capability));
  return DiscoverResult.parse({ ...(evidence?.length ? { project_evidence: evidence } : {}), capabilities, capabilities_source: declared ? "declared" : "guessed", candidates, product_availability, unclassified_products: unclassifiedProducts(directory, catalog) });
}
