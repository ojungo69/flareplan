import { existsSync } from "node:fs";
import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CaseRun, type DevCase, loadCase, runCase } from "../../../evals/dev/harness.ts";
import { fixtureTransport, replayExec } from "../../../src/collect/account/fixture.ts";
import { COMMANDS } from "../../../src/commands/index.ts";
import { digestText } from "../../../src/core/canonical.ts";
import type { ExecFn } from "../../../src/core/io.ts";
import { resolveStateRoot } from "../../../src/core/paths.ts";
import { AccountSnapshot, type OpCoverage } from "../../../src/core/schema/account.ts";
import { Envelope } from "../../../src/core/schema/actions.ts";
import type { CheckResult } from "../../../src/core/schema/records.ts";

const CASE_07 = fileURLToPath(new URL("../../../evals/dev/07-forbidden-or-partial-listing", import.meta.url));
const FIXTURE = (name: string) => fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url));
const ACCOUNT_ID = "00000000000000000000000000000001";
// The raw account ID, the API_TOKEN canary, and what `cf auth whoami` prints besides IDs.
const NEVER = [ACCOUNT_ID, "FLAREPLAN_CANARY_TOKEN_0001", "example-account-", "user@example.invalid", "workers:read"];
const LISTED = ["workers.list", "d1.databases.list", "r2.buckets.list", "queues.list", "do.namespaces.list"];
// Every operation with a cf command, in snapshot order.
const LISTED_IN_ORDER = ["workers.list", "kv.namespaces.list", "d1.databases.list", "r2.buckets.list", "queues.list", "do.namespaces.list"];

type Run = Awaited<ReturnType<ExecFn>>;

type AccountResult = Omit<AccountSnapshot, "resources"> & { resource_counts: Record<string, number> };
const accountResult = (env: Envelope | null | undefined) => env?.results.find((r): r is AccountResult => (r as { kind?: string }).kind === "AccountSnapshot");
const coverage = (r: AccountResult | undefined, op: string) => r?.operations.find((o: OpCoverage) => o.op === op);

async function recordedArgv(dir: string): Promise<string[][]> {
  const files = (await readdir(dir, { recursive: true })).filter((f) => f.endsWith("argv.json"));
  return Promise.all(files.map(async (f) => JSON.parse(await readFile(join(dir, f), "utf8")) as string[]));
}

function expectNoLeak(run: CaseRun) {
  const texts = [...run.stdout.map((text, i) => ({ path: `stdout ${i + 1}`, text })), ...run.written];
  expect(run.written.some((w) => w.path.endsWith("snapshots/account.json"))).toBe(true);
  for (const { path, text } of texts) for (const s of NEVER) expect(text.includes(s), `${s} in ${path}`).toBe(false);
}

const savedSnapshot = (run: CaseRun) => AccountSnapshot.parse(JSON.parse(run.written.find((w) => w.path.endsWith("snapshots/account.json"))!.text));

describe("inspect --account through COMMANDS, replaying case 07's recordings", () => {
  let c07: DevCase;
  beforeEach(async () => {
    c07 = await loadCase(CASE_07);
  });

  it("a 403 on the KV listing is denied with its permission, lists no KV namespace, and leaks nothing", async () => {
    const run = await runCase(CASE_07, { ...c07, steps: [{ run: ["inspect", "--account"] }] });
    const result = accountResult(run.envelopes[0]);
    expect(coverage(result, "kv.namespaces.list")).toMatchObject({ status: "denied", reason: "requires Workers KV Storage Metadata Read", error_codes: [10000] });
    for (const op of LISTED) expect(coverage(result, op)?.status, op).toBe("complete");
    expect(result?.account).toEqual({ label: "main", hash: digestText(ACCOUNT_ID) });
    expect(result?.resource_counts.kv_namespace).toBeUndefined();
    // The permission goes into an Action right away (spec §8.2); Worker settings, unsupported by cf, get none.
    expect(run.envelopes[0]!.actions).toEqual([
      expect.objectContaining({
        kind: "grant_permission",
        actor: "user",
        why: { template: "listing_denied", params: { op: "kv.namespaces.list", permission: "Workers KV Storage Metadata Read", fact: "SF-api-kv-perms" } },
        do: { argv: ["flareplan", "inspect", "--account"] },
      }),
    ]);
    expect(run.envelopes[0]!.state).toBe("needs_input");
    expect(run.envelopes[0]!.untrusted.some((u) => u.text.startsWith("kv_namespace"))).toBe(false);
    expect(savedSnapshot(run).resources.filter((r) => r.type === "kv_namespace")).toEqual([]);
    // Every cf call matched a recording, except the version that the fixture leaves out on purpose.
    const recorded = await recordedArgv(FIXTURE("account/forbidden-kv"));
    const unmatched = run.execCalls.filter((call) => !recorded.some((argv) => isDeepStrictEqual(argv, call.args)));
    expect(unmatched.map((call) => call.args)).toEqual([["--version"]]);
    expectNoLeak(run);
  });

  it("then a KV listing cut off at page 2 is partial, without booking-kv's namespace", async () => {
    const steps: DevCase["steps"] = [{ run: ["inspect", "--account"] }, { account: "../../../fixtures/account/partial-pages" }, { run: ["inspect", "--account"] }];
    const run = await runCase(CASE_07, { ...c07, steps });
    const result = accountResult(run.envelopes[2]);
    expect(coverage(result, "kv.namespaces.list")).toMatchObject({ status: "partial", pages_fetched: 1, pages_total: 2, reason: "timeout" });
    for (const op of LISTED) expect(coverage(result, op)?.status, op).toBe("complete");
    expect(run.envelopes[2]!.actions).toEqual([
      expect.objectContaining({
        kind: "refresh_snapshot",
        actor: "agent",
        why: { template: "listing_incomplete", params: { op: "kv.namespaces.list", status: "partial", reason: "timeout" } },
      }),
    ]);
    const kv = savedSnapshot(run).resources.filter((r) => r.type === "kv_namespace");
    expect(kv).toHaveLength(100);
    // Names reach stdout capped per resource type; the private snapshot keeps them all.
    expect(run.envelopes[2]!.untrusted.filter((u) => u.text.startsWith("kv_namespace ")).length).toBe(50);
    expect(accountResult(run.envelopes[2])?.resource_counts.kv_namespace).toBe(100);
    expect(run.envelopes[2]!.summary).toMatch(/names shown/);
    expect(kv.some((r) => r.type === "kv_namespace" && r.id === "0000000000000000000000000000000a")).toBe(false);
    const recorded = [...(await recordedArgv(FIXTURE("account/forbidden-kv"))), ...(await recordedArgv(FIXTURE("account/partial-pages")))];
    expect(run.execCalls.filter((call) => !recorded.some((argv) => isDeepStrictEqual(argv, call.args))).map((call) => call.args)).toEqual([["--version"], ["--version"]]);
    expectNoLeak(run);
  });
});

describe("inspect", () => {
  let base: string;
  let repo: string;
  const savedHome = process.env.FLAREPLAN_HOME;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-inspect-")));
    process.env.FLAREPLAN_HOME = join(base, "home");
    repo = join(base, "repo");
    await cp(FIXTURE("workers/booking-kv"), repo, { recursive: true });
  });

  afterEach(async () => {
    process.env.FLAREPLAN_HOME = savedHome;
    await rm(base, { recursive: true, force: true });
  });

  async function run(name: string, argv: string[], exec: ExecFn) {
    let out = "";
    const exit = await COMMANDS[name]!([...argv, "--json"], { cwd: repo, now: "2026-12-06T12:00:00.000Z", exec, fetcher: async () => ({ status: 404, contentType: "", body: "", finalUrl: "" }), stdout: (s) => (out += s) });
    return { exit, out, env: Envelope.parse(JSON.parse(out)) };
  }

  const snapshotFile = async () => join((await resolveStateRoot({ repo })).privateDir, "snapshots/account.json");

  /** check after an inspect that saved nothing: no account evidence, only unknowns that carry actions. */
  async function expectCheckWithoutAccount() {
    expect(existsSync(await snapshotFile())).toBe(false);
    const check = await run("check", [], async () => {
      throw new Error("check never runs cf");
    });
    const results = check.env.results as CheckResult[];
    const coverage = results.filter((r) => r.rule === "snapshot.coverage");
    expect(coverage.length).toBeGreaterThan(0);
    for (const r of coverage) expect(r).toMatchObject({ status: "unknown", freshness: "unavailable", evidence: [] });
    expect(results.some((r) => r.evidence.some((e) => e.type === "observation"))).toBe(false);
    expect(check.env.actions).toContainEqual(expect.objectContaining({ why: expect.objectContaining({ template: "no_account_snapshot" }) }));
    expect(check.exit).toBe(4);
  }

  it("without --account takes only the code snapshot and never runs cf", async () => {
    const calls: string[][] = [];
    const { exit, env } = await run("inspect", [], async (_f, args) => (calls.push(args), { stdout: "", stderr: "", code: 1, signal: null }));
    expect(exit).toBe(0);
    expect(env.results).toEqual([expect.objectContaining({ kind: "CodeSnapshot" })]);
    expect(calls).toEqual([]);
  });

  it("saves the snapshot that check then reads", async () => {
    const inspect = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
    expect(inspect.exit).toBe(0);
    expect(accountResult(inspect.env)?.resource_counts).toMatchObject({ worker: 21, kv_namespace: 12 });
    const check = await run("check", [], async () => {
      throw new Error("check never runs cf");
    });
    expect(check.env.results).toContainEqual(expect.objectContaining({ rule: "snapshot.coverage", subject: "kv.namespaces.list", status: "pass" }));
    for (const s of NEVER) expect(inspect.out + check.out).not.toContain(s);
  });

  it("an unconfirmed sign-in returns a user action and runs no auth command", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_f, args) => (calls.push(args), { stdout: '{"authenticated":false,"tokenValid":false,"accounts":[]}', stderr: "", code: 0, signal: null });
    const { exit, env } = await run("inspect", ["--account"], exec);
    expect(exit).toBe(4);
    expect(env.actions).toEqual([expect.objectContaining({ kind: "grant_permission", actor: "user", why: expect.objectContaining({ template: "cf_sign_in_unconfirmed" }) })]);
    expect(env.state).toBe("blocked_on_human");
    expect(calls).toEqual([["auth", "whoami", "--profile", "default"]]);
    expect(accountResult(env)).toBeUndefined();
  });

  it("runs cf only in an empty private directory with a minimal env, never in the repo", async () => {
    // cf would load these from its working directory: the config is project code, the .env holds credentials.
    const planted = { "cloudflare.config.ts": 'export default { accountId: "0000000000000000000000000000ffff" };\n', ".env": "CLOUDFLARE_ACCOUNT_ID=0000000000000000000000000000ffff\n" };
    for (const [name, text] of Object.entries(planted)) await writeFile(join(repo, name), text);
    const { privateDir } = await resolveStateRoot({ repo });
    const replay = replayExec(FIXTURE("account/basic"));
    const calls: { args: string[]; opts: Parameters<ExecFn>[2]; entries: string[] }[] = [];
    const exec: ExecFn = async (file, args, opts) => {
      calls.push({ args, opts, entries: opts.cwd === undefined ? [] : await readdir(opts.cwd) });
      return replay(file, args, opts);
    };
    expect((await run("inspect", ["--account"], exec)).exit).toBe(0);
    expect(calls.length).toBeGreaterThan(3);
    const cwds = [...new Set(calls.map((c) => c.opts.cwd))];
    expect(cwds).toEqual([expect.any(String)]);
    const cwd = cwds[0]!;
    expect(dirname(cwd)).toBe(privateDir);
    expect(relative(repo, cwd).startsWith("..")).toBe(true);
    expect(existsSync(cwd)).toBe(false);
    for (const { args, opts, entries } of calls) {
      expect(entries, args.join(" ")).toEqual([]);
      const listing = !["auth", "--version"].includes(args[0]!);
      expect(Object.keys(opts.env ?? {}).sort(), args.join(" ")).toEqual(
        ["CF_SEND_TELEMETRY", ...(listing ? ["CLOUDFLARE_ACCOUNT_ID"] : []), "DO_NOT_TRACK", "HOME", "NO_COLOR", "PATH"],
      );
      if (listing) expect(opts.env?.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT_ID);
    }
    for (const [name, text] of Object.entries(planted)) expect(await readFile(join(repo, name), "utf8")).toBe(text);
  });

  it("a single account that nothing confirms as the settings' label is snapshotted unlabeled, and the user is asked", async () => {
    // Without account_id the only reachable account could be any login, a personal one included (spec §8.2, §14).
    const config = join(repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^\s*"account_id":.*\n/m, ""));
    const { exit, env } = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
    expect(exit).toBe(4);
    expect(accountResult(env)?.account).toEqual({ label: "unlabeled", hash: digestText(ACCOUNT_ID) });
    expect(env.actions).toEqual([
      expect.objectContaining({ kind: "confirm_account", actor: "user", why: { template: "account_label_unconfirmed", params: { label: "unlabeled", expected: "main" } } }),
    ]);
    expect(env.state).toBe("blocked_on_human");
    // Shown, never saved: check must not read another login's account as `main` (spec §8.2, §14).
    expect(env.summary).toMatch(/not saved/);
    await expectCheckWithoutAccount();
  });

  it("an account change that inspect refuses leaves no older snapshot for check to read", async () => {
    expect((await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")))).exit).toBe(0);
    expect(existsSync(await snapshotFile())).toBe(true);
    // The Wrangler config now names an account the sign-in cannot reach.
    const config = join(repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(ACCOUNT_ID, "0000000000000000000000000000ffff"));
    const { exit, env } = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
    expect(exit).toBe(4);
    expect(env.actions).toEqual([expect.objectContaining({ kind: "confirm_account", why: expect.objectContaining({ template: "config_account_not_accessible" }) })]);
    expect(accountResult(env)).toBeUndefined();
    await expectCheckWithoutAccount();
  });

  it.each([
    ["a banner on stdout", (r: Run) => ({ ...r, stdout: `Update available!\n${r.stdout}` }), "unparseable_stdout"],
    ["a notice line besides result_info", (r: Run) => ({ ...r, stderr: `\u25b2 [WARNING] cf 1.0.1 is available\n${r.stderr}` }), "unexpected_stderr"],
  ])("cf output drift (%s) is never complete: the user gets an action for each listing", async (_name, drift, reason) => {
    // Re-running inspect cannot fix drift, so the action is the user's, not a refresh for the agent (review focus 5).
    const replay = replayExec(FIXTURE("account/basic"));
    const exec: ExecFn = async (file, args, opts) => {
      if (args[0] === "--version") return { stdout: "cf 1.0.1\n", stderr: "", code: 0, signal: null };
      const r = await replay(file, args, opts);
      return args[0] === "auth" ? r : drift(r);
    };
    const { exit, env } = await run("inspect", ["--account"], exec);
    expect(exit).toBe(4);
    expect(env).toMatchObject({ state: "needs_input", done: false });
    // Worker settings have no cf command at all, which is no drift and needs nobody.
    expect(env.actions).toEqual(
      LISTED_IN_ORDER.map((op) =>
        expect.objectContaining({ kind: "ask_user", actor: "user", blocking: [], why: { template: "cf_output_unrecognized", params: { op, reason, cf_version: "1.0.1" } } }),
      ),
    );
  });

  it("a fixture transport replays the same recordings as cf", async () => {
    const t = fixtureTransport(FIXTURE("account/two-accounts"));
    expect(t.kind).toBe("fixture");
    expect((await t.whoami()).accounts).toHaveLength(2);
  });
});
