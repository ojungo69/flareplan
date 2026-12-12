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
  return (fold(text).match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => !stopWords.has(w)).map(stem);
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

export function relevance(text: string, query: LocalQuery): number {
  if (!query.phrase) return 0;
  const present = new Set(words(text));
  let score = 0;
  for (const term of query.terms) if (present.has(term)) score++;
  for (const translation of query.translations) if (translation.test(text)) score++;
  if (query.terms.size > 1 && fold(text).includes(query.phrase)) score += query.terms.size;
  return score;
}

export function searchProducts(products: IndexedProduct[], terms: LocalQuery): IndexedProduct[] {
  if (!terms.phrase) return products;
  const ranked = products.flatMap((product) => {
    const names = [product.name, product.slug, ...product.aliases];
    const exact = fold(product.slug) === terms.phrase ? 2 : Number(names.some(n => fold(n) === terms.phrase));
    const hints = terms.hints.get(product.url)?.capabilities.length ?? 0;
    const mentioned = terms.mentions.includes(` ${product.slug} `) || terms.mentions.includes(` ${product.slug.replaceAll("-", " ")} `)
      ? product.slug.length : 0;
    const name = names.reduce((best, n) => Math.max(best, relevance(n, terms)), 0);
    let detail = 0;
    for (const row of product.listings) detail = Math.max(detail, 2 * relevance(row.description, terms) + relevance(row.category ?? "", terms));
    const score = 3 * name + detail + (terms.workloads.get(product.url)?.score ?? 0);
    return exact || hints || score ? [{ product, exact, hints, mentioned, score }] : [];
  });
  // The inventory is in slug order, so stable sort retains a reproducible tie break for pagination.
  return ranked.toSorted((a, b) => b.exact - a.exact || b.mentioned - a.mentioned || b.hints - a.hints || b.score - a.score)
    .map(record => record.product);
}
