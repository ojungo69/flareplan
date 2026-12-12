import { containsHomePath } from "../../core/home-path.ts";
import { cleanStoredReason, redactOutput } from "../../core/redact.ts";
import type { SourceFact } from "../../core/schema/records.ts";

/** Keep private contacts out of published source data as well as ordinary credentials. Call before clipping a field. */
export function redactSourceText(text: string): string {
  const clean = redactOutput(text, { accountIds: [] });
  if (!clean.includes("@")) return clean;
  // Mail addresses cannot span whitespace. Bound the work of the stored-reason patterns on a malformed document
  // containing one enormous uninterrupted word, while applying the usual hygiene to ordinary contact tokens.
  return clean.replace(/\S+/gu, (word) => {
    if (!word.includes("@")) return word;
    return word.length > 1024 ? "<redacted>" : cleanStoredReason(word);
  });
}

/** Decide on the complete source field before shortening it for a record or the display. */
export function isShareableSourceText(text: string): boolean {
  return !containsHomePath(text) && !/[a-f0-9]{32}/i.test(text) && redactSourceText(text) === text;
}

export function isShareableSourceUrl(url: string): boolean {
  // The revision segment of an official raw GitHub URL is a public commit identifier.
  const withoutRevision = url.replace(/^(https:\/\/raw\.githubusercontent\.com\/cloudflare\/[a-z0-9._-]+\/)[a-f0-9]{40}(?=\/)/i, "$1commit");
  try {
    return isShareableSourceText(decodeURIComponent(withoutRevision));
  } catch {
    return false;
  }
}

/** Old records keep their identity and revision even when their original passage cannot be shown. */
export function publicFact(fact: SourceFact) {
  if (isShareableSourceUrl(fact.url) && [fact.section, fact.quote, fact.context, fact.claim, fact.applies_to].every(isShareableSourceText)) return fact;
  const { id, revision, freshness, needs_review, suspicious_content } = fact;
  return { id, revision, freshness, needs_review, suspicious_content, source_text: "withheld" as const };
}

export type PublicFactCitation = Pick<SourceFact, "id" | "needs_review" | "suspicious_content"> & { freshness: string } & (
  | { source_text: "withheld"; url?: never; section?: never; quote?: never }
  | { source_text?: never; url: string; section: string; quote: string }
);

export function publicFactCitation(fact: SourceFact, id: string): PublicFactCitation {
  const { url, section, quote, freshness, needs_review, suspicious_content } = fact;
  if (!isShareableSourceUrl(url) || !isShareableSourceText(section) || !isShareableSourceText(quote)) {
    return { id, freshness, needs_review, suspicious_content, source_text: "withheld" };
  }
  return { id, url, section, quote, freshness, needs_review, suspicious_content };
}
