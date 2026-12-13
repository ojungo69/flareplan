import type { Product } from "../core/schema/model.ts";
import { loadCatalog } from "./catalog.ts";
import { englishKeyword, guessCapabilities, loadLexicon } from "./lexicon.ts";
import { workloadMatches } from "./workload-terms.ts";
import type { IndexedProduct } from "./product-index.ts";

const stopWords = new Set("a an and are as at be by can cloudflare do for from how i in into is it my need of on or our product products that the their to use using want we with".split(" "));
const fold = (text: string) => text.normalize("NFKC").toLowerCase().trim();
function stem(word: string): string {
  if (/(?:ch|sh|x|z|ss)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("ies")) return word.slice(0, -3) + "y";
  return word.length > 3 && /[^siu]s$/.test(word) ? word.slice(0, -1) : word;
}
function words(text: string): string[] {
  return tokensOf(fold(text));
}
function tokensOf(normalized: string): string[] {
  return (normalized.match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !stopWords.has(w)).map(stem);
}

// These describe workloads independently of which products happen to be in the index today.
const workloadTerms = [
  { ja: /隔離|分離環境|サンドボックス/, en: "isolation isolated sandbox container" },
  { ja: /コンテナ/, en: "container image runtime" },
  { ja: /実行/, en: "execute execution run" },
  { ja: /コード/, en: "code" },
  { ja: /画像/, en: "image" },
];

/** Key by the exact documentation URL. A similarly named product or sales page can have different limits. */
function catalogHints(capabilities: ReadonlySet<string>) {
  const hints = new Map<string, Pick<Product, "checked_at" | "capabilities">>();
  if (!capabilities.size) return hints;
  for (const product of loadCatalog().products) {
    const claims = product.capabilities.filter(c => capabilities.has(c.capability));
    if (claims.length) hints.set(product.docs_url, { checked_at: product.checked_at, capabilities: claims });
  }
  return hints;
}

// "At the same time" is a concurrency hint. Its individual words can point to an unrelated clock service.
function translatedKeywords(capabilities: ReadonlySet<string>) {
  const lexicon = loadLexicon();
  const keywords = [...capabilities].flatMap(id => [id, ...(lexicon[id]?.en ?? [])]);
  return [...new Set(keywords)].map(englishKeyword);
}

export function localQuery(query: string | undefined, refine?: (capabilities: Set<string>, phrase: string) => void) {
  const phrase = fold(query ?? "");
  const terms = new Set(words(phrase));
  // Keep compound IDs intact. A Japanese particle between two English words breaks a product name.
  const tokens = phrase.match(/[a-z0-9]+(?:[-.:_/][a-z0-9]+)*|\S/gu) ?? [];
  const mentions = " " + tokens.join(" ") + " ";
  const capabilities = new Set(phrase ? guessCapabilities(phrase).map(g => g.capability) : []);
  refine?.(capabilities, phrase);
  let translations: RegExp[] = [];
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(phrase)) {
    translations = translatedKeywords(capabilities);
    // Product IDs often touch Japanese particles, as in "KVで" or "画像をR2に".
    for (const term of words(phrase.replace(/[^a-z0-9]+/g, " "))) {
      if (/[a-z]/.test(term)) terms.add(term);
    }
    const workloads = workloadTerms.filter(entry => entry.ja.test(phrase)).map(entry => entry.en);
    for (const term of words(workloads.join(" "))) terms.add(term);
  }
  return { phrase, terms, mentions, translations, capabilities, hints: catalogHints(capabilities), workloads: workloadMatches(phrase) };
}
export type LocalQuery = ReturnType<typeof localQuery>;

function indexText(text: string) {
  const normalized = fold(text);
  return { text, normalized, present: new Set(tokensOf(normalized)) };
}
type Field = ReturnType<typeof indexText>;

// Only index public inventory fields, never queries or page bodies. A changed spelling gets a new key.
const fields = new Map<string, Field>();
function listingField(text: string): Field {
  const cached = fields.get(text);
  if (cached) return cached;
  const field = indexText(text);
  if (fields.size >= 2048) fields.clear();
  if (text.length <= 512) fields.set(text, field);
  return field;
}

function scoreField({ text, normalized, present }: Field, query: LocalQuery): number {
  let score = 0;
  for (const term of query.terms) if (present.has(term)) score++;
  for (const translation of query.translations) if (translation.test(text)) score++;
  if (query.terms.size > 1 && normalized.includes(query.phrase)) score += query.terms.size;
  return score;
}

export function relevance(text: string, query: LocalQuery): number {
  return query.phrase ? scoreField(indexText(text), query) : 0;
}

export function searchProducts(products: IndexedProduct[], terms: LocalQuery): IndexedProduct[] {
  if (!terms.phrase) return products;
  const ranked = products.flatMap((product) => {
    const names = [product.slug, product.name, ...product.aliases].map(listingField);
    const exact = names[0]!.normalized === terms.phrase ? 2 : Number(names.some(n => n.normalized === terms.phrase));
    const hints = terms.hints.get(product.url)?.capabilities.length ?? 0;
    const mentioned = terms.mentions.includes(` ${product.slug} `) || terms.mentions.includes(` ${product.slug.replaceAll("-", " ")} `)
      ? product.slug.length : 0;
    const name = names.reduce((best, n) => Math.max(best, scoreField(n, terms)), 0);
    let detail = 0;
    for (const row of product.listings) {
      const description = scoreField(listingField(row.description), terms);
      detail = Math.max(detail, 2 * description + scoreField(listingField(row.category ?? ""), terms));
    }
    const score = 3 * name + detail + (terms.workloads.get(product.url)?.score ?? 0);
    return exact || hints || score ? [{ product, exact, hints, mentioned, score }] : [];
  });
  // The inventory is in slug order, so stable sort retains a reproducible tie break for pagination.
  return ranked.toSorted((a, b) => b.exact - a.exact || b.mentioned - a.mentioned || b.hints - a.hints || b.score - a.score)
    .map(record => record.product);
}
