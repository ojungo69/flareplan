import { describe, expect, it } from "vitest";
import { catalogReferences, verifiedPassage } from "../../src/discover/catalog-check.ts";
import { currentEvidence, loadCatalog, loadSeedFacts } from "../../src/discover/catalog.ts";
import { guessCapabilities } from "../../src/discover/lexicon.ts";
import { productHomeUrl } from "../../src/discover/product-id.ts";

const products = loadCatalog().products;
const facts = new Map(loadSeedFacts().map(f => [f.id, f]));
const access = "cloudflare-one/access-controls/policies";
const cases = [
  ["pages", "preview-deployments", "pull request previews", "ブランチごとにプレビュー",
    [/preview branch/i, /Preview URLs in pull requests/, /forked repositories/, /Workers Builds/]],
  ["load-balancing", "origin-failover", "origin failover", "オリジンのフェイルオーバー",
    [/monitor.*endpoint within a pool/, /Health Threshold.*next healthy pool/]],
  [access, "identity-aware-access", "identity-aware proxy", "社内アプリを SSO で保護",
    [/self-hosted application.*Cloudflare Access/, /identity providers.*application/, /Access policies you configure/]],
  ["r2", "object-lifecycle", "object expiration", "オブジェクトの有効期限",
    [/days after which objects expire/, /prefix.*lifecycle rule/i, /typically.*24 hours/]],
] as const;

describe("scoped portfolio claims", () => {
  it.each(cases)("ties %s / %s to each required passage", (id, capability, en, ja, evidence) => {
    const product = products.find(p => p.id === id);
    expect(product?.docs_url).toBe(productHomeUrl(id));
    const claim = product!.capabilities.find(c => c.capability === capability)!;
    expect(claim?.condition).toBeTruthy();
    expect(currentEvidence(claim, facts)).toBe(true);
    const passages = claim.fact_ids.map(key => {
      const fact = facts.get(key)!;
      const stale = new Map(facts).set(key, { ...fact, freshness: "stale" });
      expect(currentEvidence(claim, stale)).toBe(false);
      return verifiedPassage(fact)!.text;
    });
    for (const pattern of evidence) expect(passages.some(text => pattern.test(text)), String(pattern)).toBe(true);
    for (const phrase of [en, ja]) expect(guessCapabilities(phrase).map(hit => hit.capability), phrase).toContain(capability);
  });

  it("does not promote the Access claim to the whole Cloudflare One family or a sales listing", () => {
    const claims = (id: string) => catalogReferences({ url: productHomeUrl(id) }, new Set(["identity-aware-access"])).claims;
    expect(claims(access)).toHaveLength(1);
    expect(claims("cloudflare-one")).toEqual([]);
    expect(claims("product:access")).toEqual([]);
  });

  it.each(["preview", "deploy", "monitor", "load", "SSO", "Access", "identity provider", "object", "expire",
    "プレビュー画像", "デプロイ", "ログイン", "有効期限", "期限切れの署名付き URL"])("avoids broad matches on %s", phrase => {
    const hits = guessCapabilities(phrase).map(hit => hit.capability);
    for (const [, capability] of cases) expect(hits).not.toContain(capability);
  });
});
