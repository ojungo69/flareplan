import { cp, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CaseRun, type DevCase, loadCase, runCase } from "../../../evals/dev/harness.ts";
import { fixtureTransport, replayExec } from "../../../src/collect/account/fixture.ts";
import { COMMANDS } from "../../../src/commands/index.ts";
import { digestText } from "../../../src/core/canonical.ts";
import type { ExecFn } from "../../../src/core/io.ts";
import { loadRegistry } from "../../../src/core/registry.ts";
import { AccountSnapshot, type OpCoverage } from "../../../src/core/schema/account.ts";
import { Envelope } from "../../../src/core/schema/actions.ts";

const CASE_07 = fileURLToPath(new URL("../../../evals/dev/07-forbidden-or-partial-listing", import.meta.url));
const FIXTURE = (name: string) => fileURLToPath(new URL(`../../../fixtures/${name}`, import.meta.url));
const ACCOUNT_ID = "00000000000000000000000000000001";
// The raw account ID, the API_TOKEN canary, and what `cf auth whoami` prints besides IDs.
const NEVER = [ACCOUNT_ID, "FLAREPLAN_CANARY_TOKEN_0001", "example-account-", "user@example.invalid", "workers:read"];
const LISTED = ["workers.list", "d1.databases.list", "r2.buckets.list", "queues.list", "do.namespaces.list"];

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
    const kv = savedSnapshot(run).resources.filter((r) => r.type === "kv_namespace");
    expect(kv).toHaveLength(100);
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

  it("without --account takes only the code snapshot and never runs cf", async () => {
    const calls: string[][] = [];
    const { exit, env } = await run("inspect", [], async (_f, args) => (calls.push(args), { stdout: "", stderr: "", code: 1, signal: null }));
    expect(exit).toBe(0);
    expect(env.results).toEqual([expect.objectContaining({ kind: "CodeSnapshot" })]);
    expect(calls).toEqual([]);
  });

  it("saves the snapshot that check then reads, and registers the account label and hash", async () => {
    const inspect = await run("inspect", ["--account"], replayExec(FIXTURE("account/basic")));
    expect(inspect.exit).toBe(0);
    expect(accountResult(inspect.env)?.resource_counts).toMatchObject({ worker: 21, kv_namespace: 12 });
    const check = await run("check", [], async () => {
      throw new Error("check never runs cf");
    });
    expect(check.env.results).toContainEqual(expect.objectContaining({ rule: "snapshot.coverage", subject: "kv.namespaces.list", status: "pass" }));
    const registry = await loadRegistry();
    expect(registry.accounts).toEqual([{ label: "main", hash: digestText(ACCOUNT_ID) }]);
    expect(registry.projects).toEqual([{ repo, project: "booking-app", account_label: "main" }]);
    for (const s of NEVER) expect(inspect.out + check.out).not.toContain(s);
  });

  it("an unconfirmed sign-in returns a user action and runs no auth command", async () => {
    const calls: string[][] = [];
    const exec: ExecFn = async (_f, args) => (calls.push(args), { stdout: '{"authenticated":false,"tokenValid":false,"accounts":[]}', stderr: "", code: 0, signal: null });
    const { exit, env } = await run("inspect", ["--account"], exec);
    expect(exit).toBe(4);
    expect(env.actions).toEqual([expect.objectContaining({ kind: "grant_permission", actor: "user", why: expect.objectContaining({ template: "cf_sign_in_unconfirmed" }) })]);
    expect(calls).toEqual([["auth", "whoami", "--profile", "default"]]);
    expect(accountResult(env)).toBeUndefined();
  });

  it("a fixture transport replays the same recordings as cf", async () => {
    const t = fixtureTransport(FIXTURE("account/two-accounts"));
    expect(t.kind).toBe("fixture");
    expect((await t.whoami()).accounts).toHaveLength(2);
  });
});
