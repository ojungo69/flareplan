import { describe, expect, it } from "vitest";
import { shownAsIs } from "../../src/core/output.ts";
import { cleanStoredReason, redactOutput } from "../../src/core/redact.ts";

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

  it("redacts email addresses, contextual account IDs, and Cloudflare URL account IDs", () => {
    const cases: [string, string][] = [
      ["contact ops@example.test for help", "contact <redacted> for help"],
      ["mailto:Ops.Team+alerts@sub.example.test", "<redacted>"],
      [`account_id: ${ACCOUNT}`, "account_id: <account>"],
      [`account_id="${ACCOUNT}"`, 'account_id="<account>"'],
      [`account_id=${ACCOUNT}`, "account_id=<account>"],
      [`"account_id": "${ACCOUNT}"`, '"account_id": "<account>"'],
      [`CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}`, "CLOUDFLARE_ACCOUNT_ID=<account>"],
      [`CF_ACCOUNT_ID=${ACCOUNT}`, "CF_ACCOUNT_ID=<account>"],
      [`https://dash.cloudflare.com/${ACCOUNT}/workers`, "https://dash.cloudflare.com/<account>/workers"],
      [`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers`, "https://api.cloudflare.com/client/v4/accounts/<account>/workers"],
    ];
    for (const [input, expected] of cases) {
      expect(redactOutput(input, { accountIds: [] }), input).toBe(expected);
      expect(cleanStoredReason(input), input).toBe(expected);
    }

    // Bare 32-hex KV namespace IDs and longer hex strings after account_id remain intact.
    for (const kept of [`kv_namespace_id=${KV_ID}`, `kv=${KV_ID}`, `account_id=${ACCOUNT}0`, `account_id=${ACCOUNT}deadbeef`]) {
      expect(redactOutput(kept, { accountIds: [] }), kept).toBe(kept);
    }
  });

  // A hostile config or CLI flag may hold a long run of slashes or letters, and every printed string passes through redactOutput.
  it.each([["/"], ["\\"], ["a"]])("redacts and checks a run of 100,000 %s in well under a second", (c) => {
    const run = c.repeat(100_000);
    for (const pass of [(s: string) => redactOutput(s, { accountIds: [] }), shownAsIs]) {
      const start = performance.now();
      pass(run);
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });
});
