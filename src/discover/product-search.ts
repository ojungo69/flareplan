import { guessCapabilities, loadLexicon } from "./lexicon.ts";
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
];

/** Lexical relevance only. Neither a listing nor a matching sentence decides that a requirement is satisfied. */
export function localQuery(query: string | undefined) {
  const phrase = fold(query ?? "");
  const terms = new Set(words(phrase));
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(phrase)) {
    const lexicon = loadLexicon();
    const equivalents = guessCapabilities(phrase, lexicon).flatMap(({ capability }) => [capability, ...lexicon[capability]!.en]);
    for (const entry of workloadTerms) if (entry.ja.test(phrase)) equivalents.push(entry.en);
    for (const term of words(equivalents.join(" "))) terms.add(term);
  }
  return { phrase, terms };
}
export type LocalQuery = ReturnType<typeof localQuery>;

export function relevance(text: string, query: LocalQuery): number {
  if (!query.phrase) return 0;
  const present = new Set(words(text));
  let score = 0;
  for (const term of query.terms) if (present.has(term)) score++;
  if (query.terms.size > 1 && fold(text).includes(query.phrase)) score += query.terms.size;
  return score;
}

export function searchProducts(products: IndexedProduct[], terms: LocalQuery): IndexedProduct[] {
  if (!terms.phrase) return products;
  const ranked = products.flatMap((product) => {
    const names = [product.name, product.slug, ...product.aliases];
    const exact = names.some((n) => fold(n) === terms.phrase);
    const name = names.reduce((best, n) => Math.max(best, relevance(n, terms)), 0);
    let detail = 0;
    for (const row of product.listings) detail = Math.max(detail, 2 * relevance(row.description, terms) + relevance(row.category ?? "", terms));
    const score = (fold(product.slug) === terms.phrase ? 2000 : 0) + (exact ? 1000 : 0) + 3 * name + detail;
    return score ? [{ product, score }] : [];
  });
  // The inventory is in slug order, so stable sort retains a reproducible tie break for pagination.
  return ranked.toSorted((a, b) => b.score - a.score).map((record) => record.product);
}
