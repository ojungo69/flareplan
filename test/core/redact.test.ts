import { describe, expect, it } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import { shownAsIs } from "../../src/core/output.ts";
import { cleanStoredReason, redactOutput, redactText } from "../../src/core/redact.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const KV_ID = "00000000000000000000000000000001";

describe("redactOutput", () => {
  it("removes a known account ID and a planted bearer token but keeps a KV namespace ID", () => {
    const out = redactOutput(`account=${ACCOUNT} auth=Bearer abc.def.ghi kv=${KV_ID}`, { accountIds: [ACCOUNT] });
    expect(out).toBe(`account=<account> auth=Bearer <redacted> kv=${KV_ID}`);
  });

  it("matches account IDs case-insensitively", () => {
    expect(redactOutput(ACCOUNT.toUpperCase(), { accountIds: [ACCOUNT] })).toBe("<account>");
  });

  it.each([
    ["a JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"],
    ["an sk- key", "sk-ant-api03-abcdefghijklmnopqrstuvwx"],
    ["a 40-char API token", "Ab3dEfGh1jKlMnOpQrStUvWxYz0123456789_-Aa"],
    ["a 40-char API token with no digit", "AbcdEfGhijKlMnOpQrStUvWxYzAbcdEfGhijKlMn"],
    ["a cfut_ token with its checksum", `cfut_${"Ab3dEfGh1j".repeat(4)}0a1b2c3d`],
    ["a cfk_ key", `cfk_${"Ab3dEfGh1j".repeat(4)}`],
    ["a legacy 37-hex global key", "0123456789abcdef0123456789abcdef01234"],
  ])("redacts %s", (_name, secret) => {
    const out = redactOutput(`value: ${secret}.`, { accountIds: [] });
    expect(out).toBe("value: <redacted>.");
  });

  it.each([
    ["a 40-hex git SHA", "0123456789abcdef0123456789abcdef01234567"],
    ["a sha256 digest", `sha256:${"ab".repeat(32)}`],
    ["a 40-char ID", "DEC-booking-write-path-for-tenants-x3f9a"],
    ["a 32-hex KV ID", KV_ID],
    ["an env var name", "KILL_SWITCH_CACHE_MS_FOR_ALL_THE_REGIONS"],
  ])("keeps %s", (_name, value) => {
    expect(value.length).toBeGreaterThanOrEqual(32);
    expect(redactOutput(`v=${value}`, { accountIds: [] })).toBe(`v=${value}`);
  });

  it("removes canaries and ignores empty entries", () => {
    const out = redactOutput("x FLAREPLAN_CANARY_TOKEN_abc y", { accountIds: [""], canaries: ["FLAREPLAN_CANARY_TOKEN_abc", ""] });
    expect(out).toBe("x <redacted> y");
  });

  it("R41-2 redacts quoted 40-hex API keys and account IDs while keeping bare and quoted Git SHAs", () => {
    const hex40 = "0123456789abcdef0123456789abcdef01234567";
    const hex32 = "0123456789abcdef0123456789abcdef";
    const redactions: [string, string][] = [
      [`CLOUDFLARE_API_KEY="${hex40}"`, 'CLOUDFLARE_API_KEY="<redacted>"'],
      [`CLOUDFLARE_API_KEY='${hex40}'`, "CLOUDFLARE_API_KEY='<redacted>'"],
      [`CLOUDFLARE_API_KEY=\`${hex40}\``, "CLOUDFLARE_API_KEY=`<redacted>`"],
      [`"CLOUDFLARE_API_KEY": "${hex40}"`, '"CLOUDFLARE_API_KEY": "<redacted>"'],
      [`"X-Auth-Key": "${hex40}"`, '"X-Auth-Key": "<redacted>"'],
      [`CF_API_KEY="${hex40}"`, 'CF_API_KEY="<redacted>"'],
    ];
    for (const [input, expected] of redactions) {
      expect(redactOutput(input, { accountIds: [] })).toBe(expected);
      expect(cleanStoredReason(input)).toBe(expected);
    }
    expect(cleanStoredReason(`account_id="${hex32}"`)).toBe('account_id="<account>"');

    for (const shaText of [`commit="${hex40}"`, `v=${hex40}`]) {
      expect(redactOutput(shaText, { accountIds: [] })).toBe(shaText);
      expect(cleanStoredReason(shaText)).toBe(shaText);
    }
  });

  // A hostile config may hold a long run of slashes, and every printed string passes through redactOutput.
  it.each([["/"], ["\\"]])("redacts and checks a run of 100,000 %s in well under a second", (c) => {
    const run = c.repeat(100_000);
    for (const pass of [(s: string) => redactOutput(s, { accountIds: [] }), shownAsIs]) {
      const start = performance.now();
      pass(run);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});

describe("redactText", () => {
  it("preserves normal punctuation, spacing, and newlines while redacting secrets, emails, home paths, and account IDs", () => {
    const sk = ["sk", "inertmarker", "0123456789abcdef0123"].join("-");
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");
    const cf = ["cfut_", "Ab3dEfGh1j".repeat(4), "0a1b2c3d"].join("");
    const email = ["canary.user", "example.invalid"].join("@");
    const home = ["", "Users", "alice", "repo"].join("/");
    const input = `Line 1: keep  spacing, (punctuation)! ${sk}\nLine 2: Bearer inert-canary-token-12345, ${jwt}, ${cf}\nLine 3: ${email} at ${home} for ${ACCOUNT}`;
    const out = redactText(input, { accountIds: [ACCOUNT] });
    expect(out).toBe(
      "Line 1: keep  spacing, (punctuation)! <redacted>\nLine 2: Bearer <redacted>, <redacted>, <redacted>\nLine 3: <redacted> at <redacted> for <account>",
    );
  });

  it("redacts tokens split by zero-width or bidi characters and Bearer tokens separated by hidden chars", () => {
    const zwSk = ["sk-\u200binertmarker", "0123456789abcdef0123"].join("-");
    const bidiJwt = ["eyJ\u202ehbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");
    expect(redactText(`key=${zwSk}`)).toBe("key=<redacted>");
    expect(redactText(`jwt=${bidiJwt}`)).toBe("jwt=<redacted>");
    expect(redactText("auth=Bearer\u200binert-canary-token-12345")).toBe("auth=Bearer <redacted>");
    expect(redactText("auth=Bearer\u0001inert-canary-token-12345")).toBe("auth=Bearer <redacted>");
  });

  it("redacts bare account IDs via accountHashes and canaries while keeping FlarePlan IDs and KV IDs", () => {
    const id = "DEC-booking-write-path-for-tenants-x3f9a";
    const canary = ["FLAREPLAN", "CANARY", "MADR", "999"].join("_");
    const out = redactText(`${id} kv=${KV_ID} acct=${ACCOUNT} tag=${canary}`, {
      accountHashes: new Set([digestText(ACCOUNT)]),
      canaries: [canary],
    });
    expect(out).toBe(`${id} kv=${KV_ID} acct=<account> tag=<redacted>`);
  });
});
