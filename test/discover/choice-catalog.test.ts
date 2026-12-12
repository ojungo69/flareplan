import { describe, expect, it } from "vitest";
import { verifiedPassage } from "../../src/discover/catalog-check.ts";
import { currentEvidence, loadCatalog, loadSeedFacts } from "../../src/discover/catalog.ts";
import { guessCapabilities } from "../../src/discover/lexicon.ts";

const catalog = loadCatalog();
const facts = new Map(loadSeedFacts().map(f => [f.id, f]));
const choices = [
  ["k2", "durable-event-replay", "replay retained events", "保存したイベントを再生", /historical replay/i],
  ["basin-pipelines", "streaming-ingestion", "ingest streaming data", "ストリーミングデータを取り込む", /streaming data/i],
  ["basin-catalog", "iceberg-catalog", "Iceberg catalog", "Iceberg のメタデータを管理", /managed Apache Iceberg/i],
  ["basin-sql", "iceberg-analytics", "query Iceberg tables", "Iceberg テーブルを SQL で分析", /query Apache Iceberg/i],
  ["ai-gateway", "model-gateway", "route model requests", "AI モデルへのリクエストを振り分ける", /selects models/i],
  ["flagship", "feature-rollout", "feature flags", "新機能を段階的に公開", /gradually release a feature/i],
  ["waiting-room", "visitor-admission", "virtual waiting room", "混雑時に訪問者を順番待ちにする", /queues visitors/i],
] as const;

describe("reviewed choices", () => {
  it.each(choices)("recognizes %s by workload and ties the capability to its own documentation", (id, capability, en, ja, passage) => {
    for (const phrase of [en, ja]) {
      expect(guessCapabilities(phrase).map(hit => hit.capability), phrase).toContain(capability);
    }
    const product = catalog.products.find(p => p.id === id)!;
    const claim = product.capabilities.find(c => c.capability === capability)!;
    expect(claim.condition).toBeTruthy();
    expect(currentEvidence(claim, facts)).toBe(true);
    const sources = claim.fact_ids.map(key => facts.get(key)!);
    for (const fact of sources) {
      expect(fact.url.startsWith(product.docs_url)).toBe(true);
      expect(verifiedPassage(fact)).toBeTruthy();
      const partial = new Map(facts);
      partial.delete(fact.id);
      expect(currentEvidence(claim, partial)).toBe(false);
    }
    expect(sources.some(fact => passage.test(fact.quote))).toBe(true);
  });

  it("keeps K2 in public beta and checks the Basin stages on their own pages", () => {
    for (const [id] of choices) {
      const product = catalog.products.find(p => p.id === id)!;
      if (id !== "k2" && !id.startsWith("basin-")) {
        expect(product.status).toEqual({ value: "unknown", fact_ids: [] });
        continue;
      }
      expect(product.status.value).toBe(id === "k2" ? "beta" : "generally-available");
      expect(currentEvidence(product.status, facts)).toBe(true);
      for (const key of product.status.fact_ids) {
        const fact = facts.get(key)!;
        expect(fact.url).toBe(product.docs_url);
        expect(fact.quote).toMatch(id === "k2" ? /public beta/i : /generally available/i);
      }
    }
  });

  it.each(["queue", "SQL", "storage", "Cloudflare", "Iceberg", "API gateway", "model inference", "live video streaming",
    "キューの再試行", "ストレージ", "データベースの管理", "動画を再生", "予約のキャンセル待ち", "写真のモデルを切り替える",
    "3D モデルのルーティング"])("does not infer a specialized requirement from %s", phrase => {
    const hits = guessCapabilities(phrase).map(hit => hit.capability);
    for (const [, capability] of choices) expect(hits).not.toContain(capability);
  });
});
