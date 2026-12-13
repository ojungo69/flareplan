import { describe, expect, it } from "vitest";
import { verifiedPassage } from "../../src/discover/catalog-check.ts";
import { currentEvidence, loadCatalog, loadSeedFacts } from "../../src/discover/catalog.ts";
import { guessCapabilities } from "../../src/discover/lexicon.ts";

const facts = new Map(loadSeedFacts().map(f => [f.id, f]));
const catalog = loadCatalog();
const features = [
  ["d1", "database-time-travel", "point-in-time database recovery", "データベースを指定時刻に復元",
    [/restore to a point in time/, /version: production/, /30 days .*7 days/]],
  ["r2", "object-event-notifications", "multipart upload notifications", "マルチパートアップロードの完了通知",
    [/CompleteMultipartUpload/, /queue.*notifications/i]],
  ["pages", "static-site-form-handler", "form handler on Pages", "Pages でフォームを処理", [/handling form submissions/]],
  ["r2", "signed-object-upload", "presigned upload URL", "署名付き URL でアップロード",
    [/directly to R2.*presigned PUT/, /bucket name.*object path/, /reused.*expires/]],
  ["ai-search", "search-for-agents", "search for agents", "AI エージェント向けのサイト内検索",
    [/agents can discover/, /Search for Agents.*beta/]],
  ["k2", "durable-event-replay", "event replay", "イベントのリプレイ",
    [/Default retention period .*7 days/, /Maximum retention period .*30 days/, /Higher retention limits.*request/,
      /every subscription.*at least once/, /does not deduplicate records/]],
] as const;

describe("feature-specific evidence", () => {
  it.each(features)("links %s / %s to the documented operation and its limits", (id, capability, en, ja, evidence) => {
    const product = catalog.products.find(p => p.id === id)!;
    const claim = product.capabilities.find(c => c.capability === capability)!;
    expect(claim?.condition).toBeTruthy();
    expect(currentEvidence(claim, facts)).toBe(true);
    const quotes = claim.fact_ids.map(key => {
      const fact = facts.get(key)!;
      expect(fact.url.startsWith(product.docs_url)).toBe(true);
      const missing = new Map(facts);
      missing.delete(key);
      expect(currentEvidence(claim, missing)).toBe(false);
      return verifiedPassage(fact)!.text;
    });
    for (const pattern of evidence) expect(quotes.some(quote => pattern.test(quote)), String(pattern)).toBe(true);
    for (const phrase of [en, ja]) expect(guessCapabilities(phrase).map(hit => hit.capability), phrase).toContain(capability);
  });

  it("keeps the search endpoint beta distinct from AI Search as a whole", () => {
    const product = catalog.products.find(p => p.id === "ai-search")!;
    expect(product.status.value).toBe("unknown");
    expect(product.capabilities.find(c => c.capability === "managed-retrieval")?.preview_stage).toBeUndefined();
    expect(product.capabilities.find(c => c.capability === "search-for-agents")?.preview_stage).toBe("beta");
  });

  it.each(["event", "free", "upload", "SQL backup", "multipart upload", "presigned download URL", "agent search history",
    "イベント", "無料", "ファイルをアップロード", "署名付き URL でダウンロード", "サイト内検索"])("does not specialize %s", phrase => {
    const hits = guessCapabilities(phrase).map(hit => hit.capability);
    for (const [, capability] of features) expect(hits).not.toContain(capability);
  });
});
