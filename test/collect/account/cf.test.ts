import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ALLOWLIST } from "../../../src/collect/account/allowlist.ts";
import { type CfOptions, cfTransport } from "../../../src/collect/account/cf.ts";
import { digestText } from "../../../src/core/canonical.ts";
import type { ExecFn } from "../../../src/core/io.ts";
import { OpName } from "../../../src/core/schema/account.ts";

const CF = (op: string) => fileURLToPath(new URL(`../../../fixtures/cf/${op}/`, import.meta.url));
const WHOAMI = readFileSync(new URL("../../../fixtures/account/two-accounts/auth.whoami/stdout.json", import.meta.url), "utf8");
const ACCOUNT = "0000000000000000000000000000a001";
const KV = { accountId: ACCOUNT, page: 1, perPage: 100 };
const INFO = 'result_info: {"page":1,"per_page":100,"count":0,"total_count":0,"total_pages":1}';
// The empty private directory every cf call must run in; these fakes never touch it.
const CWD = "/private/cf";
const cf = (exec: ExecFn, opts: Partial<CfOptions> = {}) => cfTransport(exec, { cwd: CWD, ...opts });

type Run = Awaited<ReturnType<ExecFn>>;

/** Answers every cf call with `run` and records the call. */
function fake(run: Partial<Run> | (() => Promise<Run>)) {
  const calls: { file: string; args: string[]; opts: Parameters<ExecFn>[2] }[] = [];
  const exec: ExecFn = async (file, args, opts) => {
    calls.push({ file, args, opts });
    return typeof run === "function" ? run() : { stdout: "", stderr: "", code: 0, signal: null, ...run };
  };
  return { exec, calls };
}

describe("ALLOWLIST", () => {
  it("builds each operation's argv exactly as recorded in fixtures/cf", () => {
    const recorded = OpName.options.filter((op) => existsSync(CF(op)));
    expect(recorded).toHaveLength(6);
    for (const op of recorded) {
      expect(ALLOWLIST[op].argv?.(KV), op).toEqual(JSON.parse(readFileSync(`${CF(op)}argv.json`, "utf8")));
    }
    expect(ALLOWLIST["workers.settings"].argv).toBeNull();
  });

  it("names each required permission as the seed fact it cites quotes it", () => {
    const seed = new Map((JSON.parse(readFileSync(new URL("../../../catalog/facts.seed.json", import.meta.url), "utf8")) as { id: string; quote: string }[]).map((f) => [f.id, f.quote]));
    for (const op of OpName.options) {
      const { fact, requiredPermission } = ALLOWLIST[op];
      if (fact !== null) expect(seed.get(fact), op).toContain(`\`${requiredPermission}\``);
    }
    // Only these may lack a seed fact: /workers/workers (what `cf workers list` reads) and DO namespaces until the
    // wave-2 sources owner adds their facts, and Worker settings, which cf cannot list. No other listing may lose its fact.
    const factless = OpName.options.filter((op) => ALLOWLIST[op].fact === null);
    expect(factless.filter((op) => !["workers.list", "workers.settings", "do.namespaces.list"].includes(op))).toEqual([]);
  });
});

describe("cfTransport", () => {
  it("runs allowlisted argv plus the profile, with a minimal env, the private cwd and no -q", async () => {
    const { exec, calls } = fake({ stdout: "[]", stderr: INFO });
    await cfTransport(exec, { profile: "work", cwd: "/private/cf" }).page("kv.namespaces.list", KV);
    const [call] = calls;
    expect(call!.file).toBe("cf");
    expect(call!.args).toEqual(["kv", "namespaces", "list", "--page", "1", "--per-page", "100", "--profile", "work"]);
    expect(Object.keys(call!.opts.env ?? {}).sort()).toEqual(["CF_SEND_TELEMETRY", "CLOUDFLARE_ACCOUNT_ID", "DO_NOT_TRACK", "HOME", "NO_COLOR", "PATH"]);
    expect(call!.opts).toMatchObject({
      cwd: "/private/cf",
      timeoutMs: 30_000,
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, NO_COLOR: "1", DO_NOT_TRACK: "1", CF_SEND_TELEMETRY: "0" },
    });
    expect(call!.args).not.toContain("-q");
  });

  it("runs the cf binary the options name", async () => {
    const { exec, calls } = fake({ stdout: "[]", stderr: INFO });
    await cf(exec, { cfPath: "/opt/cf/bin/cf" }).page("kv.namespaces.list", KV);
    expect(calls[0]!.file).toBe("/opt/cf/bin/cf");
  });

  it("refuses to run cf without a private working directory, so cf never runs in the caller's directory", async () => {
    // The plan's cfTransport(exec, cfPath) form among them: cf would load cloudflare.config.ts and .env from the repo.
    const { exec, calls } = fake({ stdout: "[]", stderr: INFO });
    for (const options of [undefined, "/opt/cf/bin/cf", {}, { cwd: "" }, { cwd: "relative/dir" }, { cfPath: "cf", cwd: undefined }]) {
      expect(() => cfTransport(exec, options as never), JSON.stringify(options)).toThrow(expect.objectContaining({ code: "E_NOT_ALLOWED" }));
    }
    expect(calls).toEqual([]);
  });

  it("refuses an operation outside the allowlist without running cf", async () => {
    const { exec, calls } = fake({});
    await expect(cf(exec).page("kv.keys.list" as OpName, KV)).rejects.toMatchObject({ code: "E_NOT_ALLOWED" });
    expect(calls).toEqual([]);
  });

  it("has no cf command for Worker settings, so it reports unsupported without running cf", async () => {
    const { exec, calls } = fake({});
    expect(await cf(exec).page("workers.settings", { accountId: ACCOUNT, target: "example-worker" })).toEqual({
      kind: "unsupported",
      reason: "no_cf_command",
      errorCodes: [],
    });
    expect(calls).toEqual([]);
  });

  it("refuses a profile or cursor that could be read as a flag", async () => {
    const { exec, calls } = fake({});
    expect(() => cf(exec, { profile: "--profile=evil" })).toThrow(expect.objectContaining({ code: "E_VALIDATION" }));
    expect(await cf(exec).page("r2.buckets.list", { accountId: ACCOUNT, cursor: "--quiet" })).toMatchObject({ kind: "unsupported", reason: "unsafe_cursor" });
    expect(calls).toEqual([]);
  });

  it("parses a recorded page into items and result_info", async () => {
    const op = "kv.namespaces.list";
    const { exec } = fake({ stdout: readFileSync(`${CF(op)}stdout.json`, "utf8"), stderr: readFileSync(`${CF(op)}stderr.txt`, "utf8") });
    const page = await cf(exec).page(op, KV);
    expect(page).toMatchObject({ kind: "ok", info: { page: 1, per_page: 100, total_count: 12, total_pages: 1 } });
    expect(page.kind === "ok" && page.items).toHaveLength(12);
  });

  it("allows whitespace around the one result_info line", async () => {
    const { exec } = fake({ stdout: "[]", stderr: `\n  ${INFO}  \n\n` });
    expect(await cf(exec).page("kv.namespaces.list", KV)).toMatchObject({ kind: "ok" });
  });

  // Review focus 5: cf drift is unsupported with a reason code, never complete.
  it.each([
    ["banner on stdout is not complete", { stdout: "Welcome to cf!\n[]", stderr: INFO }, "unparseable_stdout"],
    ["exit 0 with empty stdout", { stdout: " \n", stderr: INFO }, "empty_stdout"],
    ["exit 0 without a result_info line", { stdout: "[]", stderr: " \n" }, "missing_result_info"],
    ["an object where a list is expected", { stdout: '{"result":[]}', stderr: INFO }, "unexpected_shape"],
    ["a message besides result_info", { stdout: "[]", stderr: `Selected account example\n${INFO}` }, "unexpected_stderr"],
    ["two result_info lines", { stdout: "[]", stderr: `${INFO}\n${INFO}` }, "unexpected_stderr"],
    ["result_info with a mistyped field", { stdout: "[]", stderr: 'result_info: {"total_pages":"1"}' }, "unexpected_stderr"],
  ])("%s", async (_name, run, reason) => {
    const { exec } = fake(run);
    expect(await cf(exec).page("kv.namespaces.list", KV)).toEqual({ kind: "unsupported", reason, errorCodes: [] });
  });

  it("reads a 403 as denied with the API codes, keeping none of the error text", async () => {
    const stderr = "error: GET /accounts/x/storage/kv/namespaces failed with status 403 (Forbidden): Authentication error [code: 10000] SECRET-TEXT";
    const { exec } = fake({ code: 1, stderr });
    const page = await cf(exec).page("kv.namespaces.list", KV);
    expect(page).toEqual({ kind: "denied", reason: "access_denied", errorCodes: [10000] });
    expect(JSON.stringify(page)).not.toContain("SECRET");
  });

  it("reads an API error envelope on stderr", async () => {
    const { exec } = fake({ code: 1, stderr: JSON.stringify({ success: false, errors: [{ code: 9109, message: "Unauthorized" }] }) });
    expect(await cf(exec).page("d1.databases.list", KV)).toEqual({ kind: "denied", reason: "access_denied", errorCodes: [9109] });
  });

  it.each(["error: request failed with HTTP status 401", '{"success":false,"status":403}', "statusCode: 403", "HTTP 403 Forbidden"])(
    "reads a 401 or 403 status without an API code as denied: %s",
    async (stderr) => {
      expect(await cf(fake({ code: 1, stderr }).exec).page("kv.namespaces.list", KV)).toEqual({ kind: "denied", reason: "access_denied", errorCodes: [] });
    },
  );

  it("does not read a 403 elsewhere in the text as denied", async () => {
    const stderr = "error: request failed: 503 Service Unavailable (retry after 403 ms); forbidden characters stripped";
    expect(await cf(fake({ code: 1, stderr }).exec).page("kv.namespaces.list", KV)).toEqual({ kind: "error", reason: "exit_nonzero", errorCodes: [] });
  });

  it("reads other failures as errors, never as an empty listing", async () => {
    expect(await cf(fake({ code: 1, stderr: "error: something [code: 7003]" }).exec).page("kv.namespaces.list", KV)).toEqual({
      kind: "error",
      reason: "exit_nonzero",
      errorCodes: [7003],
    });
    expect(await cf(fake({ code: null, signal: "SIGTERM" }).exec).page("kv.namespaces.list", KV)).toEqual({ kind: "error", reason: "timeout", errorCodes: [] });
    const broken = fake(async () => Promise.reject(new Error("spawn cf ENOENT")));
    expect(await cf(broken.exec).page("kv.namespaces.list", KV)).toEqual({ kind: "error", reason: "cf_not_run", errorCodes: [] });
  });

  it("reads the cf version leniently and returns null when it is missing", async () => {
    expect(await cf(fake({ stdout: "cf 1.0.0-rc.7\n" }).exec).version()).toBe("1.0.0-rc.7");
    expect(await cf(fake({ code: 1 }).exec).version()).toBeNull();
    expect(await cf(fake({ stdout: "unknown" }).exec).version()).toBeNull();
    // A version goes into Action params, so cf cannot make it long.
    expect(await cf(fake({ stdout: `cf 1.0.0-${"a".repeat(200)}\n` }).exec).version()).toBe(`1.0.0-${"a".repeat(32)}`);
  });
});

describe("cfTransport.whoami", () => {
  it("keeps only the sign-in state and account IDs, never emails, names or scopes", async () => {
    const { exec, calls } = fake({ stdout: WHOAMI });
    const identity = await cf(exec, { profile: "work" }).whoami();
    expect(identity).toEqual({
      authenticated: true,
      accounts: [{ id: "00000000000000000000000000000001" }, { id: "0000000000000000000000000000a002" }],
      principal: digestText("user@example.invalid"),
    });
    expect(JSON.stringify(identity)).not.toContain("example.invalid");
    expect(calls[0]!.args).toEqual(["auth", "whoami", "--profile", "work"]);
    expect(Object.keys(calls[0]!.opts.env ?? {}).sort()).toEqual(["CF_SEND_TELEMETRY", "DO_NOT_TRACK", "HOME", "NO_COLOR", "PATH"]);
  });

  it("tells signed-in principals apart by a digest of the email, never the email itself (spec §8.2)", async () => {
    const whoami = async (email: string | undefined) => cf(fake({ stdout: JSON.stringify({ ...JSON.parse(WHOAMI), email }) }).exec).whoami();
    const [user, again, other, token] = [await whoami("user@example.invalid"), await whoami("user@example.invalid"), await whoami("other@example.invalid"), await whoami(undefined)];
    expect(again.principal).toBe(user.principal);
    expect(other.principal).not.toBe(user.principal);
    // An API token sign-in prints no email: its principal is null, still compared before and after listing.
    expect(token).toMatchObject({ authenticated: true, principal: null });
    expect(JSON.stringify([user, other])).not.toContain("example.invalid");
  });

  it.each([
    ["signed out", { stdout: '{"authenticated":false,"tokenValid":false,"accounts":[]}' }, "not_signed_in"],
    ["an expired token", { stdout: JSON.stringify({ ...JSON.parse(WHOAMI), tokenValid: false }) }, "not_signed_in"],
    ["a failed run", { code: 1, stderr: "error: not logged in" }, "cf_failed"],
    ["unexpected output", { stdout: "You are logged in." }, "unexpected_output"],
    ["an account without a 32-hex ID", { stdout: JSON.stringify({ authenticated: true, tokenValid: true, accounts: [{ id: "x" }] }) }, "unexpected_output"],
  ])("does not confirm a sign-in on %s", async (_name, run, reason) => {
    expect(await cf(fake(run).exec).whoami()).toEqual({ authenticated: false, accounts: [], reason });
  });
});
