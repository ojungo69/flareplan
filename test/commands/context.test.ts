import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseFlags, runCommand } from "../../src/commands/context.ts";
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

describe("parseFlags", () => {
  const got = (argv: string[]) => {
    try {
      return parseFlags(argv, {}).flags;
    } catch (e) {
      return e instanceof FlareplanError ? e.info : e;
    }
  };

  it("reports a string flag followed by another flag as a missing value, not as a repository named --json", () => {
    expect(got(["--repo", "--json"])).toMatchObject({ code: "E_VALIDATION", expected: "--repo <value>", got: "--repo" });
  });

  it("still takes a value written with = or a value that does not look like a flag", () => {
    expect(got(["--repo=--odd", "--json"])).toEqual({ repo: "--odd", json: true });
    expect(got(["--repo", "../x", "--json"])).toEqual({ repo: "../x", json: true });
  });
});

describe("cli entry point", () => {
  it("can be imported when argv[1] does not resolve to a file", () => {
    const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
    const r = spawnSync(process.execPath, ["-e", `import(${JSON.stringify(cli)}).then((m) => console.log(typeof m.main))`, "extra"], { encoding: "utf8" });
    expect([r.status, r.stdout.trim()]).toEqual([0, "function"]);
  });
});
