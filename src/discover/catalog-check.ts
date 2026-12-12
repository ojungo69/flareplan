import { checkSeedFacts } from "../collect/sources/facts.ts";
import { plainLinkMarker, projectQuote } from "../collect/sources/markdown.ts";
import { isShareableSourceText, isShareableSourceUrl } from "../collect/sources/public-text.ts";
import { makeAction } from "../core/actions.ts";
import type { SourceFact } from "../core/schema/records.ts";
import type { Fetcher } from "../core/io.ts";
import { shownAsIs } from "../core/output.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import { loadCatalog } from "./catalog.ts";
import type { IndexedProduct } from "./product-index.ts";

/** Package claims remain leads, including when a current page repeats the original quotation. */
export function catalogReferences(product: Pick<IndexedProduct, "url"> | undefined, capabilities: ReadonlySet<string>) {
  const entry = loadCatalog().products.find(p => p.docs_url === product?.url);
  const claims = [
    ...(entry?.capabilities ?? []).map(c => ({ ...c, kind: "capability" })),
    ...(entry?.gaps ?? []).map(g => ({ ...g, kind: "gap", condition: g.reason, preview_stage: undefined })),
  ].filter(c => capabilities.has(c.capability));
  const stage = claims.length && entry && entry.status.value !== "unknown" ? entry.status : null;
  const ids = new Set([...claims.flatMap(c => c.fact_ids), ...(stage?.fact_ids ?? [])]);
  return { claims, stage, ids };
}

/** Keep the whole passage private if cleaning would remove anything except link presentation. */
export function verifiedPassage(fact: SourceFact | undefined) {
  if (!fact || fact.freshness !== "current" || fact.needs_review || fact.retired || fact.set_aside) return null;
  const original = projectQuote(fact.quote);
  const text = plainLinkMarker(original);
  return text && isShareableSourceText(original) && shownAsIs(text) ? { text, normalized: text !== original } : null;
}

export async function checkComparison(
  products: (IndexedProduct | undefined)[], capabilities: ReadonlySet<string>, fetcher: Fetcher, now: string,
  untrusted: Untrusted[], actions: Action[],
) {
  const selections = products.map(product => catalogReferences(product, capabilities));
  const checks = await checkSeedFacts(new Set(selections.flatMap(s => [...s.ids])), fetcher, now);
  return selections.map(({ claims, stage, ids }, row) => {
    const ref = (key: string, text: string, provenance: Untrusted["provenance"]) => {
      const source = `products[${row}].catalog_check.${key}`;
      untrusted.push({ source, text, provenance });
      return source;
    };
    const facts = [...ids].map((id, index) => {
      const reading = checks.get(id);
      const fact = reading?.fact;
      const scope = fact?.applies_to;
      const quote = verifiedPassage(fact);
      return {
        id, freshness: fact?.freshness ?? "unavailable", needs_review: fact?.needs_review ?? false,
        fetched_at: fact && fact.freshness !== "unavailable" ? fact.fetched_at : null,
        suspicious_content: fact && fact.freshness !== "unavailable" ? fact.suspicious_content : null,
        reason: reading?.reason,
        applies_to_ref: scope && scope !== "unspecified" && shownAsIs(scope) && isShareableSourceText(scope)
          ? ref(`facts[${index}].applies_to`, scope, "inferred") : null,
        url_ref: fact && isShareableSourceUrl(fact.url) && shownAsIs(fact.url) ? ref(`facts[${index}].url`, fact.url, "documented") : null,
        quote_ref: quote ? ref(`facts[${index}].quote`, quote.text, "documented") : null,
        ...(quote?.normalized ? { link_marker_normalized: true } : {}),
      };
    });
    const unresolved = facts.filter(f => !f.quote_ref || !f.url_ref).map(f => f.id);
    const action = unresolved.length ? makeAction("catalog-check-" + row, {
      kind: "fetch_source", actor: "either", template: "products.review-catalog-source",
      params: { product_index: row }, blocking: unresolved,
      argv: ["products", "compare", "<same product ID>", "--query", "<same requirement>", "--verify"],
      options: ["Review the current primary sources before relying on an older quotation. Record changed conditions or defer the candidate."],
      doneWhen: "each affected quotation and context is confirmed again, or a reviewed decision cites updated evidence or defers the candidate",
    }) : undefined;
    if (action) actions.push(action);
    return {
      checked_at: now, inferred_capabilities: [...capabilities], facts, stage,
      unmapped_capabilities: [...capabilities].filter(id => !claims.some(c => c.capability === id)),
      claims: claims.map(({ kind, capability, condition, fact_ids, preview_stage }, index) => ({
        kind, capability, fact_ids, ...(preview_stage ? { preview_stage } : {}), condition_ref: condition ? ref(`claims[${index}].condition`, condition, "inferred") : null,
      })),
      action_ids: action ? [action.id] : [],
    };
  });
}

type CatalogCheck = Awaited<ReturnType<typeof checkComparison>>[number];

export function hasCurrentCitations(check?: CatalogCheck): boolean {
  return !!check && check.facts.length > 0 && !check.action_ids.length && !check.unmapped_capabilities.length;
}

export function verificationSummary(checks: CatalogCheck[]): string {
  if (!checks.length) return "";
  const facts = checks.flatMap(c => c.facts);
  if (!facts.length) return "No matching catalog citations. ";
  return `${facts.filter(f => f.quote_ref).length} of ${facts.length} catalog quotations confirmed in context. `;
}
