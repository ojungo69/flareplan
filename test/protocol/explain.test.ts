import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluateCondition } from "../../src/changes/predicates.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { localRuns } from "../../src/protocol/attest.ts";
import { currentDeps, depFiles, explainDecision } from "../../src/protocol/explain.ts";
import { fakeRunner, KV_SUBJECT, run, type Sandbox, sandbox, seedDecision, writeUserConfig, writeVitestReport } from "./helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

// The condition evaluator belongs to the changes owner; explain must only pass each condition through it.
vi.mock(import("../../src/changes/predicates.ts"), async (original) => ({
  ...await original(),
  evaluateCondition: vi.fn((_d: unknown, _candidate: string, p: Record<string, unknown>) => ("fact_changed" in p ? "fired" : "not_evaluated")),
}));

describe("explainDecision", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
    vi.mocked(evaluateCondition).mockClear();
  });
  afterEach(() => s.cleanup());

  it("gives the reasons, each reconsider-when status from evaluateCondition, and the open obligations", async () => {
    const { decision } = await seedDecision(s);
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    const ex = explainDecision(d, m, { files: await depFiles(root, d, m) });

    expect(ex.why).toContain("selected d1-conditional-update: D1 conditional UPDATE");
    expect(ex.why).toContain("supports REQ-no-double-booking (by agent, inferred): One UPDATE with WHERE and RETURNING picks one winner. [SF-d1-conditional-update, kv.read-then-write:src/booking.ts#claimSlot]");
    expect(ex.why).toContain("rejected status-quo: It cannot guarantee one winner.");
    expect(ex.reconsider_when).toEqual([
      { candidate: "status-quo", predicate: { fact_changed: "SF-kv-no-atomic" }, status: "fired" },
      { candidate: "status-quo", predicate: { after: "2027-06-01" }, status: "not_evaluated" },
    ]);
    // Called with the recorded deps and the current ones; the registered test is unchanged, so its digest matches.
    const [judged, candidate, p, prev, cur] = vi.mocked(evaluateCondition).mock.calls[0]!;
    expect([judged, candidate]).toEqual([d, "status-quo"]);
    expect(p).toEqual({ fact_changed: "SF-kv-no-atomic" });
    expect(prev).toEqual(d.deps);
    expect(cur.code).toEqual(d.deps.code);
    expect(ex.open_obligations).toEqual([d.obligations[0]!.id]);
    expect(ex.obligations[0]).toMatchObject({ status: "open", test: { label: "agent-authored, unreviewed" }, last_run: null });
  });

  it("a registered test that changed reads as changed, not as unchanged", async () => {
    const { decision, obligation } = await seedDecision(s);
    await writeFile(join(s.repo, obligation.test.file), "// rewritten\n");
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    const cur = currentDeps(d, m, await depFiles(root, d, m));
    expect(cur.code[obligation.test.file]).not.toBe(d.deps.code[obligation.test.file]);
  });

  it("never reads a secrets file a record names as a dependency", async () => {
    await writeFile(join(s.repo, ".dev.vars"), "API_TOKEN=FLAREPLAN_CANARY_TOKEN_0001\n");
    await mkdir(join(s.repo, "config"), { recursive: true });
    await writeFile(join(s.repo, "config/.env.test.ts"), "API_TOKEN=FLAREPLAN_CANARY_TOKEN_0001\n");
    // macOS opens `.DEV.VARS` and `.dev.varſ` (long s) as `.dev.vars`, and safePath opens `.dev.vars/.` as `.dev.vars`.
    const named = [".dev.vars", ".DEV.VARS", ".dev.vars/.", ".dev.varſ", "config/.ENV.test.ts"];
    const key = "kv.read-then-write:.DEV.VARS#claimSlot";
    const fake = `sha256:${"1".repeat(64)}` as const;
    const { decision } = await seedDecision(s, { codeDeps: Object.fromEntries([...named, key].map((k) => [k, fake])) });
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    const files = await depFiles(root, d, m);
    for (const path of [...named, ".DEV.VARS"]) expect(files.has(path), path).toBe(false);
    for (const k of [...named, key]) expect(currentDeps(d, m, files).code).not.toHaveProperty([k]);
  });

  it("a code key the snapshot no longer has reads as changed, even while its file is unchanged", async () => {
    // A key the booking-kv code never had (as when a binding leaves the config and its d1.* facts go).
    const gone = "d1.check-then-act:src/booking.ts#claimSlot";
    const { decision } = await seedDecision(s, { codeDeps: { [KV_SUBJECT]: `sha256:${"2".repeat(64)}`, [gone]: `sha256:${"2".repeat(64)}` } });
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    const cur = currentDeps(d, m, await depFiles(root, d, m));
    expect(cur.code[KV_SUBJECT]).toBe(m.code.files.find((f) => f.path === "src/booking.ts")!.digest);
    expect(cur.code).not.toHaveProperty([gone]);
  });

  it("a dependency it cannot read reads as changed, never as an error", async () => {
    const { decision, obligation } = await seedDecision(s);
    await chmod(join(s.repo, obligation.test.file), 0o000);
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    expect(currentDeps(d, m, await depFiles(root, d, m)).code).not.toHaveProperty([obligation.test.file]);
  });

  it("a judgment accepted when it was recorded says so, and why it would not be now", async () => {
    const { decision } = await seedDecision(s);
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    const fact = "SF-d1-conditional-update";
    const judgment = { about: { requirement: "REQ-no-double-booking", candidate: d.selected }, verdict: "insufficient" as const, reasoning: "Not enough yet.", evidence: [{ fact }], accepted: true, reason: null };
    const judged = { ...d, judgments: [judgment] };
    expect(explainDecision(judged, m).why).toContain("judgment insufficient REQ-no-double-booking (by agent, inferred; accepted): Not enough yet.");
    const facts = new Map(m.facts).set(fact, { ...m.facts.get(fact)!, freshness: "stale" });
    expect(explainDecision(judged, { ...m, facts }).why).toContain(
      `judgment insufficient REQ-no-double-booking (by agent, inferred; accepted when recorded, not accepted now: fact_not_current:${fact}): Not enough yet.`,
    );
  });

  it("says what the run was allowed to reach, and that a run recorded before FlarePlan kept it does not say", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const [d] = m.decisions;
    expect(explainDecision(d!, m).obligations[0]!.last_run).toMatchObject({ remote_allowed: [] });
    const { remote_allowed: _r, ...older } = d!.obligations[0]!.last_run!;
    const before = { ...d!, obligations: [{ ...d!.obligations[0]!, last_run: older }] };
    expect(explainDecision(before, m).obligations[0]!.last_run).toMatchObject({ remote_allowed: null });
  });

  it("says whether the last run happened on this machine", async () => {
    await writeUserConfig(s);
    // The decision cites the code under test, as review records it: a pass on code no claim cites is not a proof.
    const { decision, obligation } = await seedDecision(s, { codeDeps: { [KV_SUBJECT]: digestText(await readFile(join(s.repo, "src/booking.ts"), "utf8")) } });
    await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const d = m.decisions.find((x) => x.id === decision.id)!;
    const runId = d.obligations[0]!.last_run!.run;
    const here = explainDecision(d, m, { localRuns: await localRuns(root, [runId]) });
    expect(here.obligations[0]!.last_run).toMatchObject({ where: "here", negative_control: "failed_as_expected", reason: null });
    expect(here.open_obligations).toEqual([]);
    // The same record read on another machine: the run is only in the repository, and so is not its reason.
    const elsewhere = explainDecision(d, m, { localRuns: new Map() });
    expect(elsewhere.obligations[0]!.last_run).toMatchObject({ where: "elsewhere, not run here", reason: "not recorded here" });
  });

  it("shows the reason this machine recorded for a run, never one guessed from the counts", async () => {
    await writeUserConfig(s);
    // Two test files ran (stored as 0 tests counted), and a summary with a failure but exit code 0.
    const root = await s.root();
    for (const [i, reason] of (["test_files_mismatch", "tests_failed"] as const).entries()) {
      const { decision, obligation } = await seedDecision(s, { key: `reason-${i}` });
      await run(s, ["attest", obligation.id], async (_file, args) => {
        await writeVitestReport(args, [
          { name: join(s.repo, obligation.test.file), statuses: ["passed", i === 0 ? "passed" : "failed"] },
          ...(i === 0 ? [{ name: join(s.repo, "test/other.test.ts"), statuses: ["passed"] }] : []),
        ]);
        return { stdout: "", stderr: "", code: 0, signal: null };
      });
      const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
      const d = m.decisions.find((x) => x.id === decision.id)!;
      const ex = explainDecision(d, m, { localRuns: await localRuns(root, [d.obligations[0]!.last_run!.run]) });
      expect(ex.obligations[0]!.last_run).toMatchObject({ where: "here", exit_code: 0, reason });
    }
    // A private record whose reason FlarePlan does not know is not believed.
    const [file] = await readdir(join(root.privateDir, "attest"));
    const path = join(root.privateDir, "attest", file!);
    await writeFile(path, (await readFile(path, "utf8")).replace(/"reason":"[a-z_]+"/, '"reason":"all fine"'));
    const runId = `sha256:${file!.replace(".json", "")}` as const;
    const runs = await localRuns(root, [runId]);
    expect([...runs.values()]).toEqual(["not recorded here"]);
    // A valid-looking reason alone is not a record of this run.
    await writeFile(path, JSON.stringify({ reason: null }));
    expect((await localRuns(root, [runId])).get(runId)).toBe("not recorded here");
  });
});

describe("flareplan explain", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("prints the explanation and needs nothing", async () => {
    const { decision } = await seedDecision(s);
    const { exit, env } = await run(s, ["explain", decision.id]);
    expect(exit).toBe(0);
    expect(env.state).toBe("complete");
    expect(env.actions).toEqual([]);
    expect(env.summary).toContain("1 fired");
    expect(env.results[0]).toMatchObject({ decision: { id: decision.id, review: "draft" }, open_obligations: [decision.obligations[0]!.id] });
  });

  it("an unknown decision is not found, with near IDs", async () => {
    const { decision } = await seedDecision(s);
    const wrong = decision.id.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    const { exit, env } = await run(s, ["explain", wrong]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: [decision.id] });
  });
});

describe("current deps match what review records", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  // Drift guard: explain rebuilds the deps the way review.ts records them. If review changes how it hashes a
  // fact, a code key or a test file, this fails instead of explain silently reporting changes that did not happen.
  it("right after review, every current dep equals the recorded one", async () => {
    // The fixture proposal, plus a cited code fact and a registered test, so every kind of dep is recorded.
    const file = join(s.repo, ".flareplan/inputs/proposals/booking-write-path.json");
    const p = JSON.parse(await readFile(file, "utf8"));
    p.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
    p.candidates[1].obligations = [{ key: "single-winner", level: 1, statement: "one winner", test: { runner: "vitest", file: "test/claim.test.ts" }, negative_control: { env: { BOOKING_IMPL: "kv" }, expect: "fail" } }];
    await writeFile(file, JSON.stringify(p));
    await mkdir(join(s.repo, "test"), { recursive: true });
    await writeFile(join(s.repo, "test/claim.test.ts"), 'import { it } from "vitest";\nit("one winner", () => {});\n');

    const reviewed = await run(s, ["review", ".flareplan/inputs/proposals/booking-write-path.json"]);
    expect([0, 1, 4]).toContain(reviewed.exit);
    const root = await s.root();
    const m = await loadModel(root, { now: "2026-12-06T12:00:00.000Z" });
    const [d] = m.decisions;
    expect(Object.keys(d!.deps.facts).length).toBeGreaterThan(0);
    expect(Object.keys(d!.deps.code).sort()).toEqual(["kv.read-then-write:src/booking.ts#claimSlot", "test/claim.test.ts"]);
    expect(currentDeps(d!, m, await depFiles(root, d!, m))).toEqual(d!.deps);
  });
});
