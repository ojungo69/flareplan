import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readProductIndex } from "../../src/discover/product-index.ts";
import { workloadMatches } from "../../src/discover/workload-terms.ts";

const phrases: Record<string, { en: string[]; ja: string[]; together?: string[] }> =
  JSON.parse(readFileSync(new URL("../../catalog/workload-terms.json", import.meta.url), "utf8"));

describe("bilingual retrieval terms", () => {
  it("keeps a reviewed group for every ID in the bundled listings and no orphan groups", async () => {
    const index = await readProductIndex(async () => { throw new Error("offline"); }, { offline: true, now: "2026-12-12T00:00:00Z" });
    expect(Object.keys(phrases).sort()).toEqual(index.products.map(p => p.slug).sort());
    for (const [key, pair] of Object.entries(phrases)) {
      for (const terms of [pair.en, pair.ja, ...(pair.together ? [pair.together] : [])]) {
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

  it.each(["upload documents in bulk", "email forwarding", "転送したメールの件数", "track 301 events",
    "keep a permanent backup", "temporary credentials", "domain registration", "count visitors",
    "status codes 301 and 302", "store asset URLs", "logs for a domain", "inspect the URL mapping table",
    "forward an email with a URL in its subject", "OAuth redirect URIs", "register an OAuth redirect URL",
    "event 301, temporary file 307", "an email forwarding service with a confirmation URL",
    "URL for forwarding mail", "OAuth2 redirect URL for sign-in", "OAuth 2.0 redirect URL",
    "redirect URL for authentication", "ログイン後のリダイレクトURL", "認証のリダイレクトURLを指定する",
    "1301転送", "xurl転送", "URL転送不要", "301転送はしない", "リダイレクトは不要",
    "No redirects needed", "Keep the original host without URL forwarding", "リダイレクトは要らない",
    "No Bulk Redirects needed", "without Single Redirects", "Bulk Redirects are not required",
    "URL転送設定は不要", "一括リダイレクト設定をしない", "リダイレクトルールは要らない",
    "inspect a URL", "register an OAuth redirect URI", "ログイン後のリダイレクトURI"])(
    "does not infer URL redirects for %s", query => {
      expect(workloadMatches(query).has("https://developers.cloudflare.com/rules/")).toBe(false);
    });

  it.each(["OAuth redirect URI", "OAuth 2.0 redirect URL", "ログイン後のリダイレクトURL", "URL転送設定は不要", "no Single Redirects"])("keeps a separate request beside %s", callback => {
    const url = "https://developers.cloudflare.com/rules/";
    expect(workloadMatches("Use an " + callback + " and set up Bulk Redirects for other pages").has(url)).toBe(true);
  });
});

it.each(["capture webpage", "automate page interactions"])("retains English word boundaries alongside a negated storage clause for %s", task => {
  const url = "https://developers.cloudflare.com/browser-run/";
  const mixed = workloadMatches("画像を保存せずに " + task);
  expect(mixed.get(url)).toEqual(workloadMatches(task).get(url));
  expect(mixed.get(url)).toBeDefined();
  expect(mixed.get("https://developers.cloudflare.com/images/")?.term).not.toBe("画像を保存");
});
