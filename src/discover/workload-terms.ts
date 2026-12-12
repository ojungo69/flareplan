import { readFileSync } from "node:fs";
import * as z from "zod";
import { requestedText } from "./lexicon.ts";
import { productHomeUrl } from "./product-id.ts";

const Phrases = z.array(z.string().min(2).max(60)).min(1);
const Terms = z.record(z.string(), z.strictObject({ en: Phrases, ja: Phrases }));
const noise = new Set("a an at by is on new one the to for of in it get put as from and with use can data app application service using my your our web have all make how want through their you they we add each every any run own other which would need let without same".split(" "));

/** Japanese particles often change between a listing and a request. Keep the surrounding nouns as anchors. */
function anchors(text: string) {
  const words = text.match(/[a-z0-9]+|[\p{Script=Han}々]{2,}|[\p{Script=Katakana}ー]{3,}/gu) ?? [];
  return new Set(words.filter(w => !noise.has(w)).map(w => w.length > 4 && /^[a-z]/.test(w)
    ? w.replace(/ies$/, "y").replace(/([a-z]{3})(?:ing|ed|s)$/, "$1").replace(/([a-z]{4})e$/, "$1")
    : w));
}

const fold = (s: string) => s.normalize("NFKC").toLowerCase().trim();
const compact = (s: string) => s.replaceAll(/\s+/g, "");
type Match = { term: string; score: number };

function termsIndex() {
  const source = Terms.parse(JSON.parse(readFileSync(new URL("../../catalog/workload-terms.json", import.meta.url), "utf8")));
  const frequency = new Map<string, number>();
  const rows = Object.entries(source).map(([id, { en, ja }]) => {
    const phrases = [...en, ...ja].map(term => {
      const text = fold(term);
      return { term, literal: /[^\x00-\x7f]/.test(text) ? compact(text) : null, tokens: anchors(text) };
    });
    for (const word of new Set(phrases.flatMap(p => [...p.tokens]))) frequency.set(word, (frequency.get(word) ?? 0) + 1);
    return { url: productHomeUrl(id), phrases };
  });
  return { rows, frequency };
}

let cached: ReturnType<typeof termsIndex> | undefined;

type Phrase = ReturnType<typeof termsIndex>["rows"][number]["phrases"][number];

function matchWeight(phrase: Phrase, text: string, tokens: Set<string>, frequency: Map<string, number>) {
  let hits = 0;
  let longest = 0;
  let weight = 0;
  for (const word of phrase.tokens) {
    if (!tokens.has(word)) continue;
    hits++;
    longest = Math.max(longest, word.length);
    weight += 1 / Math.sqrt(frequency.get(word)!);
  }
  const literal = phrase.literal && text.includes(phrase.literal) ? phrase.literal.length : 0;
  if (!literal && !hits) return 0;
  const complete = literal || (hits === phrase.tokens.size && (!phrase.literal || hits > 1));
  // A short fragment or a word shared by many products needs a second cue.
  if (!complete && hits === 1 && (longest <= 2 || weight < 0.45)) return 0;
  return (complete ? 5 : 0) + weight * 4 + Math.min(literal, 10) / 4;
}

function workloadTokens(query: string) {
  const { t, tight } = requestedText(query);
  // Japanese negation is checked without spaces. Keep English tokens from the spaced original.
  const tokens = anchors(t);
  if (tight !== compact(t)) {
    const requested = anchors(tight);
    for (const word of tokens) if (!/^[a-z0-9]/.test(word) && !requested.has(word)) tokens.delete(word);
  }
  return { tokens, tight };
}

/** These are search aids only. Never feed them to the source reader or capability checks. */
export function workloadMatches(query: string): Map<string, Match> {
  const matches = new Map<string, Match>();
  if (!query) return matches;
  const { rows, frequency } = cached ??= termsIndex();
  const { tokens, tight } = workloadTokens(query);
  for (const { url, phrases } of rows) {
    let best: Match | undefined;
    for (const phrase of phrases) {
      const score = matchWeight(phrase, tight, tokens, frequency);
      if (score > (best?.score ?? 0)) best = { term: phrase.term, score };
    }
    if (best) matches.set(url, best);
  }
  return matches;
}
