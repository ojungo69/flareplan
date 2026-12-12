import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readProductIndex } from "../../src/discover/product-index.ts";
import { workloadMatches } from "../../src/discover/workload-terms.ts";

const phrases: Record<string, { en: string[]; ja: string[] }> =
  JSON.parse(readFileSync(new URL("../../catalog/workload-terms.json", import.meta.url), "utf8"));

describe("bilingual retrieval terms", () => {
  it("keeps a reviewed group for every ID in the bundled listings and no orphan groups", async () => {
    const index = await readProductIndex(async () => { throw new Error("offline"); }, { offline: true, now: "2026-12-12T00:00:00Z" });
    expect(Object.keys(phrases).sort()).toEqual(index.products.map(p => p.slug).sort());
    for (const [key, pair] of Object.entries(phrases)) {
      for (const terms of [pair.en, pair.ja]) {
        expect(terms.length, key).toBeGreaterThan(1);
        expect(terms, key).toEqual([...new Set(terms.map(t => t.trim()))]);
      }
    }
  });

  it("avoids treating a common noun as a match for a longer Japanese phrase", () => {
    const url = "https://developers.cloudflare.com/health-checks/";
    expect(workloadMatches("通知").has(url)).toBe(false);
    expect(workloadMatches("通知が届くまで待つ").has(url)).toBe(false);
  });

  it("matches a service-specific phrase ahead of a generic mention", () => {
    const url = "https://developers.cloudflare.com/load-balancing/";
    const specific = workloadMatches("分散して処理したい。アクセスを分散する方法を知りたい").get(url);
    expect(specific?.term).toBe("アクセスを分散");
    expect(workloadMatches("検索").get(url)).toBeUndefined();
  });
});

it.each(["capture webpage", "automate page interactions"])("retains English word boundaries alongside a negated storage clause for %s", task => {
  const url = "https://developers.cloudflare.com/browser-run/";
  const mixed = workloadMatches("画像を保存せずに " + task);
  expect(mixed.get(url)).toEqual(workloadMatches(task).get(url));
  expect(mixed.get(url)).toBeDefined();
  expect(mixed.get("https://developers.cloudflare.com/images/")?.term).not.toBe("画像を保存");
});
