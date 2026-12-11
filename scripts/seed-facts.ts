// Builds catalog/facts.seed.json from the verified research facts. Usage: pnpm seed:facts [--raw <dir>]
// <dir> (default fixtures/docs/raw) holds the recorded pages; a fact's page is the file whose sha256 is its raw_sha256.
import { readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findQuote, projectQuote } from "../src/collect/sources/markdown.ts";
import { canonicalize, digest, digestText, sha256Hex } from "../src/core/canonical.ts";
import { SourceFact } from "../src/core/schema/records.ts";

/** The fields of docs/research/*-source-facts.json that the seed uses. */
interface ResearchFact {
  id: string;
  claim: string;
  quote: string;
  url: string;
  section: string;
  fetched_at: string;
  raw_sha256?: string;
  context_sha256?: string;
  applies_to?: string;
  verified?: boolean;
}
export interface Research {
  topics: { facts: ResearchFact[] }[];
}

export const seedId = (researchId: string) => `SF-${researchId.toLowerCase().replaceAll("_", "-")}`;

/** Each dated batch keeps the evidence and retrieval dates of earlier research intact. */
export function readResearch(dir: string): Research {
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^\d{4}-\d{2}-\d{2}-source-facts\.json$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : 1));
  if (names.length === 0) throw new Error("seed-facts: no dated research batches found");
  return { topics: names.flatMap((name) => (JSON.parse(readFileSync(join(dir, name), "utf8")) as Research).topics) };
}

/** Recorded pages keyed by the sha256 of their bytes. */
export function readRawPages(dir: string): Map<string, string> {
  return new Map(
    readdirSync(dir).map((name) => {
      const bytes = readFileSync(join(dir, name));
      return [sha256Hex(bytes), bytes.toString("utf8")] as const;
    }),
  );
}

function toSourceFact(f: ResearchFact, pages: ReadonlyMap<string, string>): SourceFact {
  const page = f.raw_sha256 === undefined ? undefined : pages.get(f.raw_sha256);
  // The context comes from the page the same way `sources sync` reads it, so a first sync of an unchanged page
  // reports no change. Without a recorded page it is the quote as sync reads it (Markdown marks and runs of spaces
  // gone), which a first sync keeps whenever the quote is a whole sentence or table row of its page.
  let context = projectQuote(f.quote);
  if (page !== undefined) {
    const hit = findQuote(page, f.quote);
    // The quote was verified on exactly this page: a miss means the projection broke, never the fact.
    if (!hit.found) throw new Error(`seed-facts: the quote of ${f.id} is not found in its recorded page`);
    context = hit.context;
  }
  if (f.context_sha256 !== undefined && sha256Hex(context) !== f.context_sha256) {
    throw new Error(`seed-facts: the context of ${f.id} differs from the verified source unit`);
  }
  const body = {
    kind: "SourceFact",
    schema_version: 1,
    id: seedId(f.id),
    parent_revision: null,
    // Taken from the research data, not the clock, so a rebuild is byte-identical.
    updated_at: f.fetched_at,
    updated_by: "flareplan",
    url: f.url,
    section: f.section,
    quote: f.quote,
    context,
    claim: f.claim,
    // The research records no condition for these facts; "unspecified" avoids implying "all plans".
    applies_to: f.applies_to ?? "unspecified",
    fetched_at: f.fetched_at,
    context_digest: digestText(context),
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

export function buildSeedFacts(research: Research, pages: ReadonlyMap<string, string> = new Map()): SourceFact[] {
  const facts = research.topics
    .flatMap((t) => t.facts)
    .filter((f) => f.verified === true)
    .map((f) => toSourceFact(f, pages))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (let i = 1; i < facts.length; i++) {
    if (facts[i]!.id === facts[i - 1]!.id) throw new Error(`seed-facts: duplicate verified fact id ${facts[i]!.id}`);
  }
  return facts;
}

/** Canonical key order and stable record order keep the generated file diff-friendly. */
export function serializeSeed(facts: SourceFact[]): string {
  return `${JSON.stringify(JSON.parse(canonicalize(facts)), null, 2)}\n`;
}

// Comparing paths works on every supported Node release and is false under vitest.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  const at = process.argv.indexOf("--raw");
  const rawDir = at >= 0 && process.argv[at + 1] ? process.argv[at + 1]! : fileURLToPath(new URL("../fixtures/docs/raw/", import.meta.url));
  const research = readResearch(fileURLToPath(new URL("../docs/research/", import.meta.url)));
  const facts = buildSeedFacts(research, readRawPages(rawDir));
  writeFileSync(new URL("../catalog/facts.seed.json", import.meta.url), serializeSeed(facts));
  process.stdout.write(`${JSON.stringify({ written: "catalog/facts.seed.json", facts: facts.length })}\n`);
}
