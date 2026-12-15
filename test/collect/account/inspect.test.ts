import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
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

  it("compares the final visible strings after an account lookup shortens a common prefix", async () => {
    const shared = [ACCOUNT_ID, "x".repeat(133), "y".repeat(133)].join("/");
    const config = {
      name: "booking-api", main: "src/index.ts", account_id: ACCOUNT_ID,
      d1_databases: ["one", "two"].map((name, i) => ({
        binding: "DB" + i, database_name: "slots" + i, database_id: "placeholder-" + i,
        migrations_pattern: shared + "/" + name + "/*.sql",
      })),
    };
    await writeFile(join(repo, "wrangler.jsonc"), JSON.stringify(config));
    const fake = replayExec(FIXTURE("account/basic"));
    const before = await run("inspect", [], fake);
    expect(before.env.untrusted.filter(u => u.text === shared)).toHaveLength(1);
    const after = await run("inspect", ["--account"], fake);
    expect(after.env.errors).toEqual([]);
    const displayed = shared.replace(ACCOUNT_ID, "<account>");
    expect(after.env.untrusted.filter(u => u.text.startsWith(displayed)).map(u => u.text)).toEqual([
      displayed + "/one/*.sql", displayed + "/two/*.sql",
    ]);
    expect(after.out).not.toContain(ACCOUNT_ID);
  });

  it("saves the snapshot that check then reads", async () => {
    const calls: string[][] = [];
    const replay = replayExec(FIXTURE("account/basic"));
    const inspect = await run("inspect", ["--account"], async (file, args, opts) => {
      calls.push(args);
      return replay(file, args, opts);
    });
    expect(inspect.exit).toBe(0);
    expect(accountResult(inspect.env)?.resource_counts).toMatchObject({ worker: 21, kv_namespace: 12 });
    // Standard non-confirm path invokes whoami once before listing and once after listing.
    const whoamiIndices = calls.flatMap((args, i) => (args[0] === "auth" && args[1] === "whoami" ? [i] : []));
    expect(whoamiIndices).toEqual([0, calls.length - 1]);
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
    expect(env.summary).not.toMatch(/not inspected/);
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
    ["a banner on stdout", (r: Run) => ({ ...r, stdout: `Update available!\n${r.stdout}` }), "unsupported", "unparseable_stdout", "cf_output_unrecognized"],
    ["a notice line besides result_info", (r: Run) => ({ ...r, stderr: `\u25b2 [WARNING] cf 1.0.1 is available\n${r.stderr}` }), "unsupported", "unexpected_stderr", "cf_output_unrecognized"],
    // A renamed flag: cf exits 2 with its own usage text and no API code. A failed network call looks the same.
    ["a refused flag", (_r: Run) => ({ stdout: "", stderr: "Error: unknown flag: --per-page\n", code: 2, signal: null }), "error", "exit_nonzero", "cf_call_failed"],
    // cf stops echoing the page number, so no page can be confirmed.
    ["result_info without the page", (r: Run) => ({ ...r, stderr: r.stderr.replace(/"page":\s*\d+,?/, "") }), "partial", "page_unconfirmed", "cf_output_unrecognized"],
    // cf answers another page than the one asked for: it ignored --page (probe p1 of the review).
    ["result_info with another page", (r: Run) => ({ ...r, stderr: r.stderr.replace(/"page":\s*\d+/, '"page": 7') }), "partial", "page_mismatch", "cf_output_unrecognized"],
  ])("cf output drift (%s) is never complete: the user gets an action for each listing", async (_name, drift, status, reason, template) => {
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
    // Worker settings have no cf command at all, which is no drift and needs nobody. R2 pages by cursor, so it
    // never reads a page number.
    const affected = status === "partial" ? LISTED_IN_ORDER.filter((op) => op !== "r2.buckets.list") : LISTED_IN_ORDER;
    expect(env.actions).toEqual(
      affected.map((op) =>
        expect.objectContaining({ kind: "ask_user", actor: "user", blocking: [], why: { template, params: { op, status, reason, cf_version: "1.0.1" } } }),
      ),
    );
    expect(env.actions.some((a) => a.actor === "agent")).toBe(false);
    // cf's own error text is never printed.
    expect(JSON.stringify(env)).not.toContain("unknown flag");
  });

  it("a fixture transport replays the same recordings as cf", async () => {
    const t = fixtureTransport(FIXTURE("account/two-accounts"));
    expect(t.kind).toBe("fixture");
    expect((await t.whoami()).accounts).toHaveLength(2);
  });

  const settingsFile = () => join(repo, ".flareplan/flareplan.yaml");
  const editSettings = async (from: string, to: string) => writeFile(settingsFile(), (await readFile(settingsFile(), "utf8")).replace(from, to));
  const dropAccountId = async () => {
    const config = join(repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^\s*"account_id":.*\n/m, ""));
  };
  const PER_ENV = "environments:\n  staging: { account: main, deployed: true }\n  production: { account: prod, deployed: true, production: true }\naccounts:\n  main: { cf_profile: default }\n  prod: { cf_profile: prod }\n";

  it.each([["with"], ["without"]])("several labels and no default environment (%s account_id): asks first, runs no cf, saves nothing", async (withId) => {
    // The major of the wave-1 review: cf ran without --profile and the only account it reached was saved (§8.2, §14).
    await writeFile(settingsFile(), `project: booking-app\nconfig: wrangler.jsonc\n${PER_ENV}`);
    if (withId === "without") await dropAccountId();
    const calls: string[][] = [];
    const replay = replayExec(FIXTURE("account/basic"));
    const { exit, env } = await run("inspect", ["--account"], async (file, args, opts) => (calls.push(args), replay(file, args, opts)));
    expect(exit).toBe(4);
    expect(env.actions).toEqual([
      expect.objectContaining({ kind: "confirm_account", actor: "user", blocking: ["account"], why: { template: "account_per_environment_ambiguous", params: { count: 2, labels: "main, prod" } } }),
    ]);
    expect(env.state).toBe("blocked_on_human");
    expect(calls).toEqual([]);
    expect(accountResult(env)).toBeUndefined();
    await expectCheckWithoutAccount();
  });

  const ACCOUNTS_ONLY = "project: booking-app\nconfig: wrangler.jsonc\naccounts:\n  main: { cf_profile: default }\n";

  it("one label under accounts and no environments: cf runs with its cf_profile, and the only account is not saved unconfirmed", async () => {
    // The review's major (probe p2): with no environment naming a label, cf ran without the cf_profile flareplan.yaml names.
    await writeFile(settingsFile(), ACCOUNTS_ONLY);
    await dropAccountId();
    const calls: string[][] = [];
    const replay = replayExec(FIXTURE("account/basic"));
    const { exit, env } = await run("inspect", ["--account"], async (file, args, opts) => (calls.push(args), replay(file, args, opts)));
    expect(exit).toBe(4);
    const cf = calls.filter((c) => c[0] !== "--version");
    expect(cf.length).toBeGreaterThan(1);
    for (const c of cf) expect(c.slice(-2), c.join(" ")).toEqual(["--profile", "default"]);
    expect(env.actions).toEqual([
      expect.objectContaining({
        kind: "confirm_account",
        why: { template: "account_label_unconfirmed", params: { label: "unlabeled", expected: "main" } },
        do: { argv: ["flareplan", "inspect", "--account", "--confirm-label", "main"] },
      }),
    ]);
    await expectCheckWithoutAccount();
  });

  it("two labels under accounts and no environments: asks first, runs no cf, saves nothing", async () => {
    await writeFile(settingsFile(), `${ACCOUNTS_ONLY}  prod: { cf_profile: prod }\n`);
    const calls: string[][] = [];
    const { exit, env } = await run("inspect", ["--account"], async (_f, args) => (calls.push(args), { stdout: "", stderr: "", code: 1, signal: null }));
    expect(exit).toBe(4);
    expect(env.actions).toEqual([
      expect.objectContaining({ kind: "confirm_account", actor: "user", blocking: ["account"], why: { template: "account_label_ambiguous", params: { count: 2, labels: "main, prod" } } }),
    ]);
    expect(env.state).toBe("blocked_on_human");
    expect(calls).toEqual([]);
    await expectCheckWithoutAccount();
  });

  it("a non-literal accountId in cloudflare.config.ts is never resolved to the only account", async () => {
    // spec §8.1: the config is parsed, never run, and a value that is not a literal is unknown.
    await writeFile(join(repo, "cloudflare.config.ts"), 'export default defineConfig({ name: "booking-api", accountId: process.env.ACCOUNT, main: "src/index.ts" });\n');
    await editSettings("config: wrangler.jsonc", "config: cloudflare.config.ts");
    const calls: string[][] = [];
    const replay = replayExec(FIXTURE("account/basic"));
    const { exit, env } = await run("inspect", ["--account"], async (file, args, opts) => (calls.push(args), replay(file, args, opts)));
    expect(exit).toBe(4);
    expect(env.actions).toEqual([
      expect.objectContaining({ kind: "confirm_account", why: expect.objectContaining({ template: "config_account_unreadable", params: { count: 1, label: "main" } }), do: { argv: ["flareplan", "inspect", "--account", "--confirm-label", "main"] } }),
    ]);
    // The sign-in was checked, nothing was listed or saved.
    expect(calls).toEqual([["auth", "whoami", "--profile", "default"]]);
    expect(accountResult(env)).toBeUndefined();
    expect(existsSync(await snapshotFile())).toBe(false);
  });

  it("names the environments on other accounts as not inspected", async () => {
    await editSettings("  default: { account: main, deployed: true }\n", "  default: { account: main, deployed: true }\n  production: { account: prod, deployed: true, production: true }\n");
    const { exit, env } = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
    expect(exit).toBe(0);
    expect(accountResult(env)).toMatchObject({ account: { label: "main" }, environments_not_inspected: ["production"] });
    expect(env.summary).toMatch(/1 environment\(s\) on other accounts not inspected/);
  });

  describe("after the settings or the config change, check does not read the saved snapshot as the account", () => {
    beforeEach(async () => {
      expect((await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")))).exit).toBe(0);
      expect(existsSync(await snapshotFile())).toBe(true);
    });

    async function expectAccountUnconfirmed() {
      const check = await run("check", [], async () => {
        throw new Error("check never runs cf");
      });
      const results = (check.env.results as CheckResult[]).filter((r) => r.rule === "account.resource-exists");
      // One unknown for the environment, with the user's confirm_account, and no resource compared.
      expect(results).toEqual([
        expect.objectContaining({ subject: "default.account", status: "unknown", actions: [expect.objectContaining({ kind: "confirm_account", actor: "user", why: expect.objectContaining({ template: "account_mismatch" }) })] }),
      ]);
      expect(check.exit).toBe(4);
    }

    it("the settings now label the default environment's account differently", async () => {
      await editSettings("default: { account: main", "default: { account: other");
      await expectAccountUnconfirmed();
    });

    it("the Wrangler config now names another account_id", async () => {
      const config = join(repo, "wrangler.jsonc");
      await writeFile(config, (await readFile(config, "utf8")).replace(ACCOUNT_ID, "0000000000000000000000000000ffff"));
      await expectAccountUnconfirmed();
    });

    it("and with neither changed, check compares the resources", async () => {
      const check = await run("check", [], async () => {
        throw new Error("check never runs cf");
      });
      expect(check.env.results).toContainEqual(expect.objectContaining({ rule: "account.resource-exists", subject: "default.BOOKINGS", status: "pass" }));
    });
  });

  describe("inspect --account --confirm-label (human-only)", () => {
    const stdin = process.stdin as { isTTY?: boolean };
    const savedTty = Object.getOwnPropertyDescriptor(stdin, "isTTY");
    const setTty = (value: boolean) => Object.defineProperty(stdin, "isTTY", { value, configurable: true, writable: true });
    const registryFile = () => join(process.env.FLAREPLAN_HOME!, "registry.json");

    afterEach(() => {
      if (savedTty) Object.defineProperty(stdin, "isTTY", savedTty);
      else delete stdin.isTTY;
    });

    it("refuses without a terminal and changes nothing, not even an earlier snapshot", async () => {
      expect((await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")))).exit).toBe(0);
      setTty(false);
      const calls: string[][] = [];
      const { exit, env } = await run("inspect", ["--account", "--confirm-label", "main"], async (_f, args) => (calls.push(args), { stdout: "", stderr: "", code: 1, signal: null }));
      expect(exit).toBe(2);
      expect(env.errors).toEqual([expect.objectContaining({ code: "E_NEEDS_TTY" })]);
      expect(calls).toEqual([]);
      expect(existsSync(registryFile())).toBe(false);
      expect(existsSync(await snapshotFile())).toBe(true);
    });

    it("takes only a label that flareplan.yaml gives a cf_profile, and only with --account", async () => {
      setTty(true);
      const never: ExecFn = async () => {
        throw new Error("no cf call for a refused label");
      };
      const unknown = await run("inspect", ["--account", "--confirm-label", "mian"], never);
      expect(unknown.exit).toBe(2);
      expect(unknown.env.errors).toEqual([expect.objectContaining({ code: "E_VALIDATION", path: "--confirm-label", allowed: ["main"], did_you_mean: ["main"] })]);
      const noAccount = await run("inspect", ["--confirm-label", "main"], never);
      expect(noAccount.env.errors).toEqual([expect.objectContaining({ code: "E_VALIDATION", expected: "--confirm-label with --account" })]);
      expect(existsSync(registryFile())).toBe(false);
    });

    it("confirms a label without a default environment, then still asks which account to read", async () => {
      await writeFile(settingsFile(), `project: booking-app\nconfig: wrangler.jsonc\n${PER_ENV}`);
      setTty(true);
      const calls: string[][] = [];
      const replay = replayExec(FIXTURE("account/basic"));
      const { exit, env } = await run("inspect", ["--account", "--confirm-label", "main"], async (file, args, opts) => (calls.push(args), replay(file, args, opts)));
      expect(exit).toBe(4);
      // Only the label's own profile ran, once; nothing was listed.
      expect(calls).toEqual([["auth", "whoami", "--profile", "default"]]);
      expect(JSON.parse(await readFile(registryFile(), "utf8")).accounts).toEqual([{ label: "main", hash: digestText(ACCOUNT_ID) }]);
      expect(env.summary).toMatch(/account label main confirmed in registry\.json; account snapshot not taken/);
      expect(env.actions).toEqual([expect.objectContaining({ why: expect.objectContaining({ template: "account_per_environment_ambiguous" }) })]);
    });

    it("records the label for the single account its cf_profile reaches, then snapshots it under that label", async () => {
      // Without account_id, only registry.json can tie `main` to an account (spec §6.6, §8.2).
      await dropAccountId();
      expect((await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")))).env.actions[0]).toMatchObject({
        why: { template: "account_label_unconfirmed" },
        do: { argv: ["flareplan", "inspect", "--account", "--confirm-label", "main"] },
      });
      setTty(true);
      const confirmed = await run("inspect", ["--account", "--confirm-label", "main"], replayExec(FIXTURE("account/basic")));
      expect(confirmed.exit).toBe(0);
      expect(confirmed.env.summary).toMatch(/account label main confirmed in registry\.json/);
      expect(confirmed.env.summary).not.toMatch(/replacing/);
      expect(accountResult(confirmed.env)?.account).toEqual({ label: "main", hash: digestText(ACCOUNT_ID) });
      const registry = await readFile(registryFile(), "utf8");
      expect(JSON.parse(registry)).toEqual({ version: 1, projects: [], accounts: [{ label: "main", hash: digestText(ACCOUNT_ID) }] });
      expect(registry).not.toContain(ACCOUNT_ID);
      for (const s of NEVER) expect(confirmed.out, s).not.toContain(s);
      // From now on a plain inspect resolves `main` through registry.json, and check reads its snapshot.
      setTty(false);
      const again = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
      expect(again.exit).toBe(0);
      expect(accountResult(again.env)?.account.label).toBe("main");
      const check = await run("check", [], async () => {
        throw new Error("check never runs cf");
      });
      expect(check.env.results).toContainEqual(expect.objectContaining({ rule: "account.resource-exists", subject: "default.BOOKINGS", status: "pass" }));
    });

    it("says when a confirm re-points a label that registry.json mapped to another account", async () => {
      // Labels in registry.json serve every project on this machine, so another project may have mapped `main`.
      await dropAccountId();
      await mkdir(process.env.FLAREPLAN_HOME!, { recursive: true });
      await writeFile(registryFile(), JSON.stringify({ version: 1, projects: [], accounts: [{ label: "main", hash: digestText("0000000000000000000000000000ffff") }] }));
      setTty(true);
      const confirmed = await run("inspect", ["--account", "--confirm-label", "main"], replayExec(FIXTURE("account/basic")));
      expect(confirmed.exit).toBe(0);
      expect(confirmed.env.summary).toMatch(/account label main confirmed in registry\.json, replacing the account it mapped before/);
      expect(JSON.parse(await readFile(registryFile(), "utf8")).accounts).toEqual([{ label: "main", hash: digestText(ACCOUNT_ID) }]);
    });

    it("a literal accountId in cloudflare.config.ts, which FlarePlan cannot compare yet, stops check, inspect and a confirm", async () => {
      // The review's blocker (probes p4, p5): cf's documented account field is left unhashed by the config reader, so
      // the account a label's cf_profile reached passed as the project's although the config names another (§0, §14).
      const cfConfig = (accountId: string) =>
        `export default { name: "booking-api", main: "src/index.ts",${accountId} kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }] };\n`;
      await writeFile(join(repo, "cloudflare.config.ts"), cfConfig(""));
      await editSettings("config: wrangler.jsonc", "config: cloudflare.config.ts");
      setTty(true);
      expect((await run("inspect", ["--account", "--confirm-label", "main"], replayExec(FIXTURE("account/basic")))).exit).toBe(0);
      const check = async () => {
        const c = await run("check", [], async () => {
          throw new Error("check never runs cf");
        });
        return { exit: c.exit, results: (c.env.results as CheckResult[]).filter((r) => r.rule === "account.resource-exists") };
      };
      expect((await check()).results).toContainEqual(expect.objectContaining({ subject: "default.BOOKINGS", status: "pass" }));
      // Edited after the last inspect: the config now names an account that nothing can be compared with.
      await writeFile(join(repo, "cloudflare.config.ts"), cfConfig(' accountId: "0000000000000000000000000000ffff",'));
      const after = await check();
      expect(after.results).toEqual([
        expect.objectContaining({
          subject: "default.account",
          status: "unknown",
          actions: [expect.objectContaining({ kind: "confirm_account", actor: "user", why: expect.objectContaining({ template: "config_account_unmapped" }) })],
        }),
      ]);
      expect(after.exit).toBe(4);
      // inspect saves nothing and offers no --confirm-label: the label's earlier mapping cannot stand for that account.
      setTty(false);
      const inspect = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
      expect(inspect.exit).toBe(4);
      expect(inspect.env.actions).toEqual([
        expect.objectContaining({ kind: "confirm_account", why: expect.objectContaining({ template: "config_account_unmapped" }), do: { argv: ["flareplan", "inspect", "--account"] } }),
      ]);
      expect(existsSync(await snapshotFile())).toBe(false);
      // A person's confirm is refused as well, and registry.json is left as it was.
      const registry = await readFile(registryFile(), "utf8");
      setTty(true);
      const confirm = await run("inspect", ["--account", "--confirm-label", "main"], replayExec(FIXTURE("account/basic")));
      expect(confirm.exit).toBe(4);
      expect(confirm.env.actions).toEqual([expect.objectContaining({ why: expect.objectContaining({ template: "config_account_unmapped" }) })]);
      expect(confirm.env.summary).not.toMatch(/confirmed in registry/);
      expect(await readFile(registryFile(), "utf8")).toBe(registry);
      for (const r of [after, inspect, confirm].map((x) => JSON.stringify(x))) expect(r).not.toContain("0000000000000000000000000000ffff");
    });
  });
});
