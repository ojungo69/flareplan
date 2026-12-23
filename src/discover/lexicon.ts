import { catalogFile } from "../core/catalog-file.ts";
import * as z from "zod";

// Packaged lexicon (catalog/lexicon.json): Japanese and English keywords per capability id. A match is a guess
// (provenance inferred); the agent confirms the capabilities in the requirement file.
const Lexicon = z.record(z.string(), z.strictObject({ en: z.array(z.string()), ja: z.array(z.string()) }));
export type Lexicon = z.infer<typeof Lexicon>;

let cache: Lexicon | undefined;
export function loadLexicon(): Lexicon {
  cache ??= Lexicon.parse(catalogFile("lexicon.json"));
  return cache;
}

// NFKC folds full-width digits and Latin letters, so "１件だけ" matches "1件だけ".
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const ASCII = /^[\x20-\x7e]+$/;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The capability a job names by its ID, as the tool's schema lists it. "object storage" is a description like any other. */
export function capabilityId(job: string) {
  const id = fold(job);
  return Object.hasOwn(loadLexicon(), id) ? id : undefined;
}

/** Phrases that help to read a request but say nothing about the job in an article or on a product page. */
export const everyday = /^(?:every (?:day|hour|night)|one at a time|large files|always the latest|only one of them|at the same moment)$/i;

/** A job as words to look for in a document. An ID stands for the phrases its capability goes by. */
export function searchWords(job: string) {
  const id = capabilityId(job);
  return id ? [id, ...loadLexicon()[id]!.en.filter(phrase => !everyday.test(phrase))].join(". ") : job;
}

/** English keywords from the packaged lexicon match a whole word or phrase, including a plain suffix. */
export function englishKeyword(keyword: string): RegExp {
  // A consonant before the final y changes the plural of words such as proxy and repository.
  const phrase = escape(keyword).replace(/([bcdfghjklmnpqrstvwxyz])y$/i, "$1(?:y|ies)");
  return new RegExp(`(?<![a-z0-9])${phrase}(?:s|es|ed|ings?|ly)?(?![a-z0-9])`, "i");
}

/** Filter only this occurrence. The same request can ask to save a different file. */
function storageMention(mention: string, offset: number, text: string): string {
  const ending = text.slice(offset + mention.length);
  // A following と also occurs in しないという and しないとき. Keep only explicit obligations.
  if (/^(?:しないと|しなくては|しなくちゃ)(?:いけない|いけません|ならない|なりません)/u.test(ending)) return mention;
  if (/^(?:せず|しない|しなく|しなかった|しません|することなく|するな(?:[。！、!]|$))/u.test(ending)) return " ";
  if (/^(?:しては|しちゃ)(?:いけない|いけません|ならない|なりません)/u.test(ending)) return " ";
  if (/^する必要[はがも]?(?:ない|なく|ありません)/u.test(ending)) return " ";
  if (/^[はがも]?(?:不要|禁止)/u.test(ending)) return " ";
  return mention;
}

/** Exclude the same negated storage phrases from capability guesses and local search aids. */
export function requestedText(text: string) {
  const t = fold(text).replace(/\b(?:not|never|don't) store images?\b/g, " ");
  const tight = t.replaceAll(" ", "").replace(/(?:大きな)?(?:ファイル|画像)[をの]保存/gu, storageMention);
  return { t, tight };
}

function matcher(keyword: string): (text: string, tight: string) => boolean {
  const k = fold(keyword);
  // Transactional mail and database transactions can appear independently in the same request.
  if (k === "トランザクション") return (_, tight) => /トランザクション(?!メール)/u.test(tight);
  if (ASCII.test(k)) {
    const pattern = englishKeyword(k);
    return text => pattern.test(text);
  }
  const compact = k.replaceAll(" ", "");
  return (_, tight) => tight.includes(compact);
}

function compile(lexicon: Lexicon) {
  return Object.entries(lexicon).map(([capability, words]) => ({
    capability, terms: [...words.en, ...words.ja].map(matched => ({ matched, test: matcher(matched) })),
  }));
}

// The packaged vocabulary is fixed for this process. Callers can change custom dictionaries between requests.
let packaged: ReturnType<typeof compile> | undefined;
function dictionary(lexicon: Lexicon) {
  if (lexicon !== cache) return compile(lexicon);
  packaged ??= compile(lexicon);
  return packaged;
}

/**
 * Capabilities a requirement text seems to ask for. `matched` is the lexicon keyword, never the requirement's own
 * text. ASCII keywords match whole words (with a plain suffix), so "rag" does not fire inside "storage";
 * non-ASCII keywords match with spaces ignored, because Japanese text is written with or without them.
 */
export function guessCapabilities(text: string, lexicon: Lexicon = loadLexicon()): { capability: string; matched: string }[] {
  const { t, tight } = requestedText(text);
  const out: { capability: string; matched: string }[] = [];
  for (const { capability, terms } of dictionary(lexicon)) {
    const hit = terms.find(term => term.test(t, tight));
    if (hit) out.push({ capability, matched: hit.matched });
  }
  return out;
}
