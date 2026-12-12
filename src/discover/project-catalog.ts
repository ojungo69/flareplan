import * as z from "zod";
import { projectQuote } from "../collect/sources/markdown.ts";
import { publicFact } from "../collect/sources/public-text.ts";
import { makeAction } from "../core/actions.ts";
import { digest, digestText } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { intactRevision } from "../core/ledger.ts";
import { acquireLock } from "../core/lock.ts";
import { readOrNull, safePath, writeFileAtomic, type StateRoot } from "../core/paths.ts";
import { Digest, IsoDateTime, Key, SfId } from "../core/schema/common.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import type { Catalog, Product, ProjectEvidence } from "../core/schema/model.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { isProjectCapability, loadCatalog, loadSeedFacts } from "./catalog.ts";
import { isProductId, productHomeUrl } from "./product-id.ts";

const FILE = "product-evidence.json";
const LOCK = "product-evidence.lock";
const MAX_BYTES = 2 * 1024 * 1024;
const Reference = z.strictObject({ product: z.string().refine(isProductId), capability: Key, fact: SfId });
export type ProductReference = z.infer<typeof Reference>;
const Stored = Reference.extend({ reviewed_at: IsoDateTime, evidence_digest: Digest });
type Stored = z.infer<typeof Stored>;
const Store = z.strictObject({ version: z.literal(1), links: z.array(Stored).max(4096) });

const sameReference = (a: ProductReference, b: ProductReference) =>
  a.product === b.product && a.capability === b.capability && a.fact === b.fact;
const invalid = (expected: string, got: string) => new FlareplanError("E_VALIDATION", { path: FILE, expected, got });
export const projectEvidenceDigest = (f: SourceFact) => digest([f.url, f.section, f.quote, f.context, f.claim, f.applies_to, f.suspicious_content]);

function usable(f: SourceFact): boolean {
  return f.origin === "added" && f.freshness === "current" && !f.needs_review && !f.set_aside && !f.retired
    && (!f.suspicious_content || f.review === "reviewed") && intactRevision(f)
    && digestText(f.quote) === f.quote_digest && digestText(f.context) === f.context_digest && !("source_text" in publicFact(f));
}

let stagePassages: { url: string; quote: string }[] | undefined;
function isStageOnly(f: SourceFact): boolean {
  if (!stagePassages) {
    const products = loadCatalog().products;
    const stages = new Set(products.flatMap(p => p.status.fact_ids));
    const features = new Set(products.flatMap(p => p.capabilities.flatMap(c => c.fact_ids)));
    stagePassages = loadSeedFacts().filter(s => stages.has(s.id) && !features.has(s.id))
      .map(s => ({ url: s.url.replace(/\/$/, ""), quote: projectQuote(s.quote) }));
  }
  const url = f.url.replace(/\/(?:index\.md)?$/, "");
  return stagePassages.some(p => p.quote === f.quote || (p.url === url && p.quote.includes(f.quote)));
}

export async function readProductLinks(root: StateRoot): Promise<Stored[]> {
  const raw = await readOrNull(await safePath(root.privateDir, FILE), MAX_BYTES);
  if (raw === null) return [];
  try {
    return Store.parse(JSON.parse(raw)).links;
  } catch {
    throw invalid("a valid FlarePlan product evidence file", "invalid_file");
  }
}

async function editLinks(root: StateRoot, edit: (links: Stored[]) => Stored[]): Promise<void> {
  const release = await acquireLock(await safePath(root.privateDir, LOCK), 10_000, LOCK);
  try {
    const old = await readProductLinks(root);
    const next = edit(old);
    if (next === old) return;
    const data = JSON.stringify({ version: 1, links: next }, null, 2) + "\n";
    if (next.length > 4096 || Buffer.byteLength(data) > MAX_BYTES) throw invalid("product evidence within the storage limit", "too_large");
    await writeFileAtomic(await safePath(root.privateDir, FILE), data, 0o600);
  } finally {
    await release();
  }
}

function packagedDefinition(catalog: Catalog, ref: ProductReference): boolean {
  const p = catalog.products.find(p => p.id === ref.product);
  return !!p && [...p.capabilities, ...(p.gaps ?? [])].some(c => c.capability === ref.capability);
}

export async function linkProductFact(root: StateRoot, ref: ProductReference, fact: SourceFact, now: string): Promise<void> {
  const catalog = loadCatalog();
  if (!Reference.safeParse(ref).success || !IsoDateTime.safeParse(now).success) throw invalid("valid product and evidence identifiers", "invalid_reference");
  if (!isProjectCapability(ref.capability) && !catalog.capabilities.some(c => c.id === ref.capability)) throw invalid("a catalog capability or a project-prefixed capability", "unknown_capability");
  if (packagedDefinition(catalog, ref)) throw invalid("a product and capability without a packaged definition", "packaged_definition");
  if (ref.fact !== fact.id || !usable(fact)) throw invalid("a current active source added with sources add and cleared for review", "fact_inactive");
  if (isStageOnly(fact)) throw invalid("a passage documenting the capability of the product", "stage_only_evidence");
  const evidence_digest = projectEvidenceDigest(fact);
  await editLinks(root, old => {
    const previous = old.find(r => sameReference(ref, r));
    if (previous?.evidence_digest === evidence_digest) return old;
    return [...old.filter(r => !sameReference(ref, r)), { ...ref, reviewed_at: now, evidence_digest }];
  });
}

export async function unlinkProductFact(root: StateRoot, ref: ProductReference): Promise<void> {
  await editLinks(root, old => old.some(r => sameReference(ref, r)) ? old.filter(r => !sameReference(ref, r)) : old);
}

function evidenceState(link: Stored, catalog: Catalog, fact?: SourceFact): ProjectEvidence["state"] {
  if (packagedDefinition(catalog, link)) return "packaged_definition";
  if (!fact) return "fact_missing";
  if (!usable(fact) || isStageOnly(fact)) return "fact_inactive";
  return projectEvidenceDigest(fact) === link.evidence_digest ? "current" : "source_changed";
}

function linkedProduct(base: Catalog, link: Stored): Product {
  const existing = base.products.find(p => p.id === link.product);
  if (existing) return { ...existing, capabilities: [...existing.capabilities] };
  return {
    id: link.product, name: link.product, docs_url: productHomeUrl(link.product),
    llms_url: null, rss_url: null, status: { value: "unknown", fact_ids: [] },
    capabilities: [], checked_at: link.reviewed_at.slice(0, 10),
  };
}

/** No process-wide mutation: each checkout and each evidence revision gets its own view of the catalog. */
export function applyProductLinks(links: readonly Stored[], facts: ReadonlyMap<string, SourceFact>): Catalog {
  const base = loadCatalog();
  if (links.length === 0) return base;
  const products = new Map(base.products.map(p => [p.id, p]));
  const capabilities = new Map(base.capabilities.map(c => [c.id, c]));
  const changed = new Map<string, Product>();
  const project_evidence = links.map(link => {
    const { product, capability, fact, reviewed_at } = link;
    const source = facts.get(fact);
    const state = evidenceState(link, base, source);
    if (!capabilities.has(capability)) capabilities.set(capability, { id: capability, label_en: capability, label_ja: capability });
    const p = changed.get(product) ?? linkedProduct(base, link);
    changed.set(product, p);
    products.set(product, p);
    const row = { product, capability, fact, reviewed_at, state };
    if (state !== "current" || !source) return row;
    const condition = source.applies_to === "unspecified" ? null : source.applies_to;
    p.capabilities.push({ product, capability, condition, fact_ids: [fact] });
    return { ...row, claim: source.claim, ...(condition ? { applies_to: condition } : {}) };
  });
  return { products: [...products.values()], capabilities: [...capabilities.values()], project_evidence };
}

/** The claim and its applicability were supplied by the source's author in this checkout. */
export function projectEvidenceUntrusted(rows: readonly ProjectEvidence[]): Untrusted[] {
  const facts = new Map(rows.filter(r => r.state === "current").map(r => [r.fact, r]));
  return [...facts.values()].flatMap(row => (["claim", "applies_to"] as const).flatMap(field =>
    row[field] ? [{ source: `${row.fact}#${field}`, text: row[field], provenance: "inferred" as const }] : []));
}

export function projectEvidenceActions(key: string, rows: readonly ProjectEvidence[]) {
  if (rows.every(link => link.state === "current")) return [];
  return [makeAction(key, {
    kind: "ask_user", actor: "user", template: "discover.review-project-evidence",
    argv: ["sources", "sync"],
    options: ["Review the refreshed fact and link it again with catalog link, or remove its association with catalog unlink."],
    doneWhen: "each relevant project evidence link is current or removed",
  })];
}
