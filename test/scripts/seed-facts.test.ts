import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildSeedFacts, serializeSeed } from "../../scripts/seed-facts.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import { SourceFact } from "../../src/core/schema/records.ts";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(`../../${rel}`, import.meta.url)), "utf8");
const research = JSON.parse(read("docs/research/2026-12-06-source-facts.json"));

describe("seed facts", () => {
  const facts = buildSeedFacts(research);

  it("keeps exactly the verified research facts, as valid SourceFact records sorted by id", () => {
    expect(facts).toHaveLength(242);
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
    expect(f?.context).toBe(f?.quote);
    expect(f?.quote_digest).toBe(digestText(f?.quote ?? ""));
    expect(f?.context_digest).toBe(f?.quote_digest);
    const { revision, ...rest } = f ?? ({} as SourceFact);
    expect(revision).toBe(digest(rest));
  });

  it("marks a missing applies_to as unspecified instead of guessing a scope", () => {
    expect(facts.find((x) => x.id === "SF-d1-conditional-update")?.applies_to).toBe("unspecified");
    expect(facts.find((x) => x.id === "SF-kv-no-atomic")?.applies_to).toBe("all plans");
  });

  it("matches the committed catalog/facts.seed.json byte for byte", () => {
    expect(read("catalog/facts.seed.json")).toBe(serializeSeed(facts));
  });
});
