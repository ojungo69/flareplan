import { describe, expect, it } from "vitest";
import { runCommand } from "../../src/commands/context.ts";
import { FlareplanError } from "../../src/core/errors.ts";

const RAW = "0123456789abcdef0123456789abcdef";
const ctx = (out: string[]) => ({
  cwd: "/",
  now: "2026-12-06T12:00:00.000Z",
  exec: async () => ({ stdout: "", stderr: "", code: 0, signal: null }),
  fetcher: async () => ({ status: 404, contentType: "text/plain", body: "", finalUrl: "https://x/" }),
  stdout: (s: string) => out.push(s),
});

describe("runCommand redaction channel", () => {
  it("redacts registered raw IDs on the success path", async () => {
    const out: string[] = [];
    await runCommand(ctx(out), "t", ["--json"], {}, async ({ known }) => {
      known.accountIds.push(RAW);
      return { parts: { results: [], actions: [], errors: [], summary: `account ${RAW}` } };
    });
    expect(out.join("")).not.toContain(RAW);
  });

  it("redacts registered raw IDs when the body throws", async () => {
    const out: string[] = [];
    const exit = await runCommand(ctx(out), "t", ["--json"], {}, async ({ known }) => {
      known.accountIds.push(RAW);
      throw new FlareplanError("E_VALIDATION", { path: "account", got: RAW });
    });
    expect(exit).toBe(2);
    expect(out.join("")).not.toContain(RAW);
  });
});
