import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildSeedFacts, readRawPages, readResearch, type Research, seedId, serializeSeed } from "../../scripts/seed-facts.ts";
import { refreshFact } from "../../src/collect/sources/facts.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import { SourceFact } from "../../src/core/schema/records.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");
const research = JSON.parse(read("docs/research/2026-12-06-source-facts.json")) as Research;
const pages = readRawPages(fileURLToPath(new URL("../../fixtures/docs/raw/", import.meta.url)));

describe("seed facts", () => {
  const facts = buildSeedFacts(research, pages);

  it("rejects colliding verified ids across research batches", () => {
    const base = research.topics.flatMap((t) => t.facts).find((f) => f.verified)!;
    const topics = ["sample-fact", "sample_fact"].map((id) => ({ facts: [{ ...base, id }] }));
    expect(() => buildSeedFacts({ topics }, pages)).toThrow(/duplicate.*SF-sample-fact/i);
  });

  it("rejects a seed whose reconstructed context differs from the verified context digest", () => {
    const base = research.topics.flatMap((t) => t.facts).find((f) => f.verified)!;
    const changed = { ...base, context_sha256: "invalid" };
    expect(() => buildSeedFacts({ topics: [{ facts: [changed] }] }, pages)).toThrow(/context/i);
  });

  it("refuses to replace the seed from a directory without research batches", () => {
    expect(() => readResearch(fileURLToPath(new URL("../../fixtures/attest/", import.meta.url)))).toThrow(/no dated research batches/);
  });

  it("keeps exactly the verified research facts, as valid SourceFact records sorted by id", () => {
    expect(facts).toHaveLength(research.topics.flatMap((t) => t.facts).filter((f) => f.verified).length);
    for (const f of facts) expect(SourceFact.safeParse(f).success).toBe(true);
    const ids = facts.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort());
    // vitest-version is one of the 8 unverified facts.
    expect(ids).not.toContain("SF-vitest-version");
    expect(ids).toContain("SF-ts7-no-createsourcefile");
  });

  it("derives digests and the revision the same way the ledger does", () => {
    const f = facts.find((x) => x.id === "SF-kv-no-atomic");
    expect(f).toMatchObject({ origin: "seed", review: "reviewed", freshness: "current", needs_review: false, suspicious_content: false });
    // This quote is a whole sentence, so it is its own context.
    expect(f?.context).toBe(f?.quote);
    expect(f?.quote_digest).toBe(digestText(f?.quote ?? ""));
    expect(f?.context_digest).toBe(f?.quote_digest);
    const { revision, ...rest } = f ?? ({} as SourceFact);
    expect(revision).toBe(digest(rest));
  });

  it("takes the context of a quote from its recorded page: the enclosing sentences or table row", () => {
    const d1 = facts.find((x) => x.id === "SF-d1-conditional-update");
    expect(d1?.context).toBe(
      "To debit credits, consume a single-use token, or claim a job, check the condition and write in the same UPDATE ... WHERE ... RETURNING ... statement. D1 applies the check and the write together.",
    );
    expect(d1?.context_digest).toBe(digestText(d1?.context ?? ""));
    expect(facts.find((x) => x.id === "SF-workers-limits-free-requests")?.context).toBe("| Requests | 100,000/day | No limit |");
    // The official skill page is recorded too (byte-identical to the research copy), so its table rows come from it.
    expect(facts.find((x) => x.id === "SF-skill-cli-choice-cf-default")?.context).toBe("Use the Cloudflare CLI (cf) unless the project already uses Wrangler or the user asks for Wrangler.");
    // No recorded page: the quote as sync reads it stands for its context, without code marks and padding.
    const mcp = facts.find((x) => x.id === "SF-mcp-tool-docs");
    expect(mcp?.quote).toBe("| `docs`    | Search Cloudflare developer documentation                                     |");
    expect(mcp?.context).toBe("| docs | Search Cloudflare developer documentation |");
  });

  const pageOf = new Map(research.topics.flatMap((t) => t.facts).flatMap((f) => (f.verified && f.raw_sha256 && pages.has(f.raw_sha256) ? [[seedId(f.id), pages.get(f.raw_sha256)!] as const] : [])));
  const now = "2026-12-07T00:00:00.000Z";

  it("a first sync against the recorded page changes none of the facts that have one", () => {
    // A floor, not an exact count: adding verified facts must not break this, losing the page mapping must.
    expect(pageOf.size).toBeGreaterThanOrEqual(185);
    for (const f of facts) {
      const page = pageOf.get(f.id);
      if (page !== undefined) expect(refreshFact(f, page, now), f.id).toEqual({ ...f, fetched_at: now });
    }
  });

  // These include the fetchable raw.githubusercontent.com/cloudflare/mcp seeds. A quote that is only part of a sentence
  // on its live page (at least 2 of those) still gets its first real context, and needs_review, from the first sync.
  it("a first sync changes none of the 74 facts without a recorded page, wherever the quote is a whole sentence or row", () => {
    const without = facts.filter((f) => !pageOf.has(f.id));
    expect(without).toHaveLength(74);
    for (const f of without) expect(refreshFact(f, `# ${f.section}\n\n${f.quote}\n`, now), f.id).toEqual({ ...f, fetched_at: now });
  });

  it("marks a missing applies_to as unspecified instead of guessing a scope", () => {
    expect(facts.find((x) => x.id === "SF-d1-conditional-update")?.applies_to).toBe("unspecified");
    expect(facts.find((x) => x.id === "SF-kv-no-atomic")?.applies_to).toBe("all plans");
  });

  it("matches the committed catalog/facts.seed.json byte for byte", () => {
    const all = buildSeedFacts(readResearch(fileURLToPath(new URL("../../docs/research/", import.meta.url))), pages);
    expect(all.map((f) => f.id)).toEqual(expect.arrayContaining(["SF-artifacts-git-client", "SF-status-artifacts"]));
    expect(read("catalog/facts.seed.json")).toBe(serializeSeed(all));
  });
});
