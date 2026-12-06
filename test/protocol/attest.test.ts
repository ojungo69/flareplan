import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { readSummary } from "../../src/protocol/attest.ts";
import { type ExecCall, fakeRunner, readDecision, run, runnerOutput, type Sandbox, sandbox, seedDecision, writeUserConfig } from "./helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

describe("what attest records is what the heuristic rules read as a proof", () => {
  // A D1 check-then-act linked to a single-winner requirement: d1.check-then-act fails until a strong, current proof.
  const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
  const CODE = [
    "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
    '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
    "  if (row && row.booked_by !== null) return false;",
    '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
    "  return true;",
    "}",
    "",
  ].join("\n");

  it("a strong run turns the finding into pass with provenance tested", async () => {
    const s = await sandbox("booking-d1");
    try {
      await writeFile(join(s.repo, "src/booking.ts"), CODE);
      const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
      await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
      await writeUserConfig(s);
      // findProof reads the code file's digest under its path (rules/heuristic-support.ts).
      const { obligation } = await seedDecision(s, { subject: SUBJECT, codeDeps: { "src/booking.ts": digestText(CODE) } });
      const byRule = async () => ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act");
      expect(await byRule()).toMatchObject({ status: "fail", provenance: "inferred" });
      expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }))).exit).toBe(0);
      expect(await byRule()).toMatchObject({ status: "pass", provenance: "tested", freshness: "current" });
    } finally {
      await s.cleanup();
    }
  });
});

describe("readSummary (recorded vitest 5 and node 26 outputs)", () => {
  const read = async (name: string, file = "test/x.test.ts") => readSummary(await runnerOutput(name), file);

  it("counts the tests vitest ran, never skipped or todo ones", async () => {
    expect(await read("vitest-pass")).toEqual({ counted: 2, failed: 0, files: 1 });
    expect(await read("vitest-fail")).toEqual({ counted: 2, failed: 1, files: 1 });
    expect(await read("vitest-empty")).toEqual({ counted: 0, failed: 0, files: 1 });
    expect(await read("vitest-throw")).toEqual({ counted: 0, failed: 0, files: 1 });
    expect(await read("vitest-skip")).toEqual({ counted: 0, failed: 0, files: 1 });
  });

  it("reads the last summary, so a test that prints a fake one earlier is not believed", async () => {
    const out = await runnerOutput("vitest-log");
    expect(out).toContain("Tests  99 passed (99)");
    expect(readSummary(out, "test/log.test.ts")).toEqual({ counted: 1, failed: 0, files: 1 });
  });

  it("does not count the test node makes up for a file that registers none", async () => {
    expect(await read("node-pass", "test/pass.test.mjs")).toEqual({ counted: 2, failed: 0, files: null });
    expect(await read("node-fail", "test/fail.test.mjs")).toEqual({ counted: 2, failed: 1, files: null });
    // An empty file is reported as one passing test, a file that throws on import as one failing test.
    expect(await read("node-empty", "test/empty.test.mjs")).toEqual({ counted: 0, failed: 0, files: null });
    expect(await read("node-throw", "test/throw.test.mjs")).toEqual({ counted: 0, failed: 0, files: null });
    expect(await read("node-skip", "test/skip.test.mjs")).toEqual({ counted: 0, failed: 0, files: null });
  });

  it("fails closed on output it does not recognize", () => {
    expect(readSummary("", "t.ts")).toBeNull();
    expect(readSummary("all good, 3 tests passed\n", "t.ts")).toBeNull();
    // A Tests line without the Test Files line above it is not vitest's summary.
    expect(readSummary("      Tests  3 passed (3)\n", "t.ts")).toBeNull();
    expect(readSummary("ℹ tests 3\nℹ pass 3\n", "t.ts")).toBeNull();
  });

  it("ignores colour codes", () => {
    const colored = "\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m1 passed\u001b[39m\u001b[22m (1)\n\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[32m2 passed\u001b[39m\u001b[22m (2)\n";
    expect(readSummary(colored, "t.ts")).toEqual({ counted: 2, failed: 0, files: 1 });
  });
});

describe("flareplan attest", () => {
  let s: Sandbox;
  let calls: ExecCall[];
  beforeEach(async () => {
    s = await sandbox();
    calls = [];
  });
  afterEach(() => s.cleanup());

  it("runs the registered test and its negative control, and records a strong pass", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s, { args: ["--reporter=default"] });
    const saved = process.env.CLOUDFLARE_API_TOKEN;
    process.env.CLOUDFLARE_API_TOKEN = "fake-token-for-the-test";
    let res;
    try {
      res = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
    } finally {
      if (saved === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = saved;
    }
    const { exit, env, raw } = res;
    expect(exit).toBe(0);
    expect(env.state).toBe("complete");
    // argv = runner argv + test file + args, without a shell; 300 s timeout; run at the repository root.
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ file: "pnpm", args: ["exec", "vitest", "run", obligation.test.file, "--reporter=default"], timeoutMs: 300_000, cwd: (await s.root()).repo });
    for (const c of calls) {
      expect(c.env).toBeDefined();
      expect(Object.keys(c.env!).some((k) => /TOKEN|SECRET|CLOUDFLARE/.test(k))).toBe(false);
      expect(JSON.stringify(c.env)).not.toContain("fake-token-for-the-test");
    }
    expect(calls[0]!.env!.FLAREPLAN_NEGATIVE_CONTROL).toBeUndefined();
    expect(calls[1]!.env).toMatchObject({ FLAREPLAN_NEGATIVE_CONTROL: "1", BOOKING_IMPL: "kv" });

    const [r] = env.results as { obligation: { status: string; strength: string; last_run: { tests_counted: number; negative_control: string; exit_code: number; run: string } }; test_label: string; reason: null }[];
    expect(r!.obligation).toMatchObject({ status: "passed", strength: "strong", last_run: { tests_counted: 2, negative_control: "failed_as_expected", exit_code: 0 } });
    expect(r!.reason).toBeNull();
    expect(r!.test_label).toBe("agent-authored, unreviewed");
    expect(env.summary).toContain("agent-authored, unreviewed");

    // Recorded on the decision through the ledger, with the revision it was based on.
    const stored = await readDecision(s, decision.id);
    expect(stored.parent_revision).toBe(decision.revision);
    expect(stored.updated_by).toBe("flareplan");
    expect(stored.obligations[0]).toMatchObject({ status: "passed", strength: "strong" });
    // ...and under this machine's private state.
    const root = await s.root();
    const local = await readdir(join(root.privateDir, "attest"));
    expect(local).toEqual([`${r!.obligation.last_run.run.slice("sha256:".length)}.json`]);

    // Only counts and hashes: no runner output anywhere.
    const written = [await readFile(join(root.ledger, "decisions", `${decision.id}.json`), "utf8"), await readFile(join(root.privateDir, "attest", local[0]!), "utf8"), raw];
    for (const text of written) expect(text).not.toContain("RUN  v5.1.2");
  });

  it("a negative control that also passes gives weak", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-pass" }));
    expect(exit).toBe(0);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "weak", last_run: { negative_control: "passed_unexpectedly" } }, control_reason: "passed" });
  });

  it("without a negative control the pass is weak and nothing else runs", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { negativeControl: null });
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(calls).toHaveLength(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "weak", last_run: { negative_control: "not_run" } }, control_reason: "no_negative_control" });
  });

  it("a control that crashes or counts no test proves nothing", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-throw" }));
    expect(env.results[0]).toMatchObject({ obligation: { strength: "weak", last_run: { negative_control: "not_run" } }, control_reason: "zero_tests" });
  });

  it("zero tests is a failed run (vitest)", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-empty" }, calls));
    expect(exit).toBe(1);
    expect(calls).toHaveLength(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", strength: "none", last_run: { tests_counted: 0 } }, reason: "zero_tests" });
  });

  it("zero tests is a failed run even when node reports the empty file as one passing test", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "test/empty.test.mjs", testText: "// no tests\n" });
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "node-empty" }, calls));
    expect(calls[0]).toMatchObject({ file: "node", args: ["--test", "test/empty.test.mjs"] });
    expect(exit).toBe(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", last_run: { exit_code: 0, tests_counted: 0 } }, reason: "zero_tests" });
  });

  it("failing tests fail the obligation and skip the control", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-fail" }, calls));
    expect(exit).toBe(1);
    expect(calls).toHaveLength(1);
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", strength: "none", last_run: { exit_code: 1, tests_counted: 2, negative_control: "not_run" } }, reason: "tests_failed", control_reason: "main_run_failed" });
  });

  it("a run killed at the timeout is failed", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", killed: true }));
    expect(env.results[0]).toMatchObject({ obligation: { status: "failed", last_run: { exit_code: -1, tests_counted: 0 } }, reason: "killed" });
  });

  it("rejects echo-style args, eval flags and pipes, and runs nothing", async () => {
    await writeUserConfig(s);
    const cases = [["-e", "console.log('ok')"], ["--eval=process.exit(0)"], ["|", "echo", "ok"], ["x.test.ts|echo ok"]];
    for (const [i, args] of cases.entries()) {
      const { obligation } = await seedDecision(s, { args, key: `echo-${i}` });
      const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED" });
    }
    // A runner configured as a shell is refused as well.
    await writeUserConfig(s, { vitest: ["sh", "-c"] });
    const { obligation } = await seedDecision(s, { key: "shell-runner" });
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls))).env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "-c" });
    expect(calls).toHaveLength(0);
  });

  it("only runners from config.json run; without it, the user is asked", async () => {
    const { obligation } = await seedDecision(s, { runner: "sh" });
    const none = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(none.exit).toBe(2);
    expect(none.env.state).toBe("blocked_on_human");
    expect(none.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "sh", fix: { kind: "ask_user", actor: "user", do: { argv: ["flareplan", "attest", obligation.id] } } });

    await writeUserConfig(s);
    const listed = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(listed.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", allowed: ["vitest", "node-test"] });
    expect(calls).toHaveLength(0);
  });

  it("refuses a remote binding unless --allow-remote names it, and lists the resource as untrusted text", async () => {
    await writeUserConfig(s);
    const config = join(s.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace('"id": "0000000000000000000000000000000a" }', '"id": "0000000000000000000000000000000a", "remote": true }'));
    const { obligation } = await seedDecision(s);
    const refused = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(refused.exit).toBe(2);
    expect(refused.env.errors).toHaveLength(1);
    expect(refused.env.errors[0]).toMatchObject({
      code: "E_REMOTE_BINDING",
      got: "BOOKINGS",
      path: "wrangler.jsonc#kv_namespaces",
      fix: { actor: "user", do: { argv: ["flareplan", "attest", obligation.id, "--allow-remote", "BOOKINGS"] } },
    });
    expect(refused.env.untrusted).toEqual([{ source: "config wrangler.jsonc", provenance: "observed", text: "kv BOOKINGS (default): 0000000000000000000000000000000a" }]);
    expect(calls).toHaveLength(0);

    const allowed = await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
    expect(allowed.exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("--remote in the args reaches every binding, so each must be allowed", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s, { args: ["--remote"] });
    const { env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(env.errors.map((e) => [e.code, e.got])).toEqual([["E_REMOTE_BINDING", "BOOKINGS"]]);
    expect(calls).toHaveLength(0);
  });

  it("a config FlarePlan cannot pick is not 'no remote bindings'", async () => {
    await writeUserConfig(s);
    // Two configs and no `config:` in flareplan.yaml: none is read.
    await writeFile(join(s.repo, "wrangler.toml"), 'name = "example-other"\n');
    const settings = join(s.repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc\n", ""));
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "config_unresolved", fix: { kind: "ask_user", actor: "user" } });
    expect(calls).toHaveLength(0);
  });

  it("a test file changed since it was registered must be registered again", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    await writeFile(join(s.repo, obligation.test.file), 'import { it } from "vitest";\nit("always passes", () => {});\n');
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(3);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", path: obligation.test.file, expected: obligation.test.file_digest, fix: { kind: "resolve_conflict", why: { params: { existing: decision.id, expect_revision: decision.revision } }, do: { argv: ["flareplan", "review", "<proposal.json>"] } } });
    expect(calls).toHaveLength(0);
  });

  it("a negative control may not set credentials or runner settings", async () => {
    await writeUserConfig(s);
    const envs: Record<string, string>[] = [{ CLOUDFLARE_API_TOKEN: "x" }, { PATH: "/tmp/fake-bin" }, { NODE_OPTIONS: "--require ./fail.js" }];
    for (const [i, env] of envs.entries()) {
      const { obligation } = await seedDecision(s, { negativeControl: { env, expect: "fail" }, key: `control-${i}` });
      const res = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(res.env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "negative_control.env" });
    }
    expect(calls).toHaveLength(0);
  });

  it("never reads or runs a secrets file a record names as its test", async () => {
    await writeUserConfig(s);
    for (const [i, file] of [".dev.vars", "config/.env.test.ts"].entries()) {
      const { obligation } = await seedDecision(s, { file, testText: "API_TOKEN=FLAREPLAN_CANARY_TOKEN_0001\n", key: `secrets-${i}` });
      const { exit, env, raw } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "test.file", got: "secrets_file" });
      // Refused before the file is opened, so not even its digest is printed.
      expect(raw).not.toContain("sha256:");
    }
    expect(calls).toHaveLength(0);
  });

  it("leaves a person's waiver alone", async () => {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s, { obligation: { status: "waived" } });
    const { exit, env } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass" }, calls));
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", got: "waived" });
    expect(calls).toHaveLength(0);
    expect((await readDecision(s, decision.id)).revision).toBe(decision.revision);
  });

  it("an unknown obligation is not found, with near IDs", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const wrong = obligation.id.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    const { exit, env } = await run(s, ["attest", wrong]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: [obligation.id] });
  });
});
