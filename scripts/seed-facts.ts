// Builds catalog/facts.seed.json from the verified research facts. Usage: pnpm seed:facts
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { canonicalize, digest, digestText } from "../src/core/canonical.ts";
import { SourceFact } from "../src/core/schema/records.ts";

/** The fields of docs/research/*-source-facts.json that the seed uses. */
interface ResearchFact {
  id: string;
  claim: string;
  quote: string;
  url: string;
  section: string;
  fetched_at: string;
  applies_to?: string;
  verified?: boolean;
}
export interface Research {
  topics: { facts: ResearchFact[] }[];
}

function toSourceFact(f: ResearchFact): SourceFact {
  const body = {
    kind: "SourceFact",
    schema_version: 1,
    id: `SF-${f.id.toLowerCase().replaceAll("_", "-")}`,
    parent_revision: null,
    // Taken from the research data, not the clock, so a rebuild is byte-identical.
    updated_at: f.fetched_at,
    updated_by: "flareplan",
    url: f.url,
    section: f.section,
    quote: f.quote,
    // Task 10 extracts the enclosing sentence or table row from the recorded page; until then the quote is its own context.
    context: f.quote,
    claim: f.claim,
    // The research records no condition for these facts; "unspecified" avoids implying "all plans".
    applies_to: f.applies_to ?? "unspecified",
    fetched_at: f.fetched_at,
    context_digest: digestText(f.quote),
    quote_digest: digestText(f.quote),
    freshness: "current",
    needs_review: false,
    suspicious_content: false,
    review: "reviewed",
    origin: "seed",
  };
  // Same revision rule as the ledger: the hash of the record without `revision`.
  return SourceFact.parse({ ...body, revision: digest(body) });
}

export function buildSeedFacts(research: Research): SourceFact[] {
  return research.topics
    .flatMap((t) => t.facts)
    .filter((f) => f.verified === true)
    .map(toSourceFact)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Canonical key order and stable record order keep the generated file diff-friendly. */
export function serializeSeed(facts: SourceFact[]): string {
  return `${JSON.stringify(JSON.parse(canonicalize(facts)), null, 2)}\n`;
}

// import.meta.main is newer than the supported Node floor (22.12); comparing paths works everywhere and is false under vitest.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  const research = JSON.parse(readFileSync(new URL("../docs/research/2026-12-06-source-facts.json", import.meta.url), "utf8")) as Research;
  const facts = buildSeedFacts(research);
  writeFileSync(new URL("../catalog/facts.seed.json", import.meta.url), serializeSeed(facts));
  process.stdout.write(`${JSON.stringify({ written: "catalog/facts.seed.json", facts: facts.length })}\n`);
}
