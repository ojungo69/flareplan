import { readFileSync } from "node:fs";
import * as z from "zod";

// Packaged lexicon (catalog/lexicon.json): Japanese and English keywords per capability id. A match is a guess
// (provenance inferred); the agent confirms the capabilities in the requirement file.
const Lexicon = z.record(z.string(), z.strictObject({ en: z.array(z.string()), ja: z.array(z.string()) }));
export type Lexicon = z.infer<typeof Lexicon>;

let cache: Lexicon | undefined;
export function loadLexicon(): Lexicon {
  cache ??= Lexicon.parse(JSON.parse(readFileSync(new URL("../../catalog/lexicon.json", import.meta.url), "utf8")));
  return cache;
}

// NFKC folds full-width digits and Latin letters, so "１件だけ" matches "1件だけ".
const fold = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const ASCII = /^[\x20-\x7e]+$/;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Capabilities a requirement text seems to ask for. `matched` is the lexicon keyword, never the requirement's own
 * text. ASCII keywords match whole words (with a plain suffix), so "rag" does not fire inside "storage";
 * non-ASCII keywords match with spaces ignored, because Japanese text is written with or without them.
 */
export function guessCapabilities(text: string, lexicon: Lexicon = loadLexicon()): { capability: string; matched: string }[] {
  const t = fold(text);
  const tight = t.replace(/ /g, "");
  const out: { capability: string; matched: string }[] = [];
  for (const [capability, words] of Object.entries(lexicon)) {
    const hit = [...words.en, ...words.ja].find((kw) => {
      const k = fold(kw);
      return ASCII.test(k)
        ? new RegExp(`(?<![a-z0-9])${escape(k)}(?:s|es|ed|ing|ly)?(?![a-z0-9])`).test(t)
        : tight.includes(k.replace(/ /g, ""));
    });
    if (hit !== undefined) out.push({ capability, matched: hit });
  }
  return out;
}
