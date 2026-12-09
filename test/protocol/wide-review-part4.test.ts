import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { ProposalInput } from "../../src/core/schema/inputs.ts";
import { attest } from "../../src/protocol/attest.ts";
import { codeWatchDigest } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { nextActions } from "../../src/protocol/next.ts";
import { newProposal, proposalFile, writeBase } from "../../src/protocol/proposal.ts";
import { answerRequirement, capabilitiesSource, linkCodeAction, prioritySource } from "../../src/protocol/requirements.ts";
import { decisionInputsDigest, writeAdr } from "../../src/protocol/review.ts";
import { keyFromText, start } from "../../src/protocol/start.ts";
import { fakeRunner, NOW, sandbox, seedDecision, writeUserConfig, type Sandbox } from "./helpers-15b.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });
const T2 = "2026-12-07T10:00:00.000Z";
const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";

async function setupProposal(t: TempRepo) {
  await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
  const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
  p.decision.key = "booking-path";
  p.candidates[0].claims[0].evidence.push({ code: CODE });
  await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
  return p;
}

describe("wide-review Commit 4: protocol", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("OCR-27 / CR-46 persists a shared confirmation marker that suppresses legacy private-dir fallback on another machine", async () => {
    const stmt = "Two customers must never book the same slot.";
    const s = await start(t.root, stmt, T1);
    const key = s.requirement.slice(4);
    const sharedPriority = join(t.root.root, `inputs/requirements/${key}.priority.guess.json`);
    const sharedCaps = join(t.root.root, `inputs/requirements/${key}.capabilities.guess.json`);
    const otherPrivate = join(t.root.home, "state/other-machine");
    await mkdir(join(otherPrivate, "requirements"), { recursive: true });
    // Copy legacy guess markers onto a second machine's privateDir before confirmation.
    await writeFile(join(otherPrivate, `requirements/${key}.priority.guess.json`), await readFile(sharedPriority, "utf8"));
    await writeFile(join(otherPrivate, `requirements/${key}.capabilities.guess.json`), await readFile(sharedCaps, "utf8"));

    // Machine 1 confirms both priority and capabilities with the same drafted values.
    await answerRequirement(t.root, s.requirement, "Q-priority", "must");
    const confirmed = await answerRequirement(t.root, s.requirement, "Q-capabilities", "single-winner");

    // Machine 2 shares root.root but still has its own old privateDir legacy guess files.
    const machine2Root = { ...t.root, privateDir: otherPrivate };
    expect(await prioritySource(machine2Root, confirmed)).toBe("declared");
    expect(await capabilitiesSource(machine2Root, confirmed)).toBe("declared");
  });

  it("CB-6 / CR-49 emits inspect instead of unexecutable req link when a complete scan has no linkable candidates", () => {
    const req = {
      id: "REQ-no-cand",
      file: "inputs/requirements/no-cand.yaml",
      digest: digestText("r"),
      input: { key: "no-cand", title: "t", statement: "s", priority: "must", capabilities: ["single-winner"], semantics: {} },
    } as never;
    const snap = { facts: [{ kind: "env.use", key: "env.use:src/index.ts#X" }], scope: { examined: ["src/index.ts"], not_examined: [] }, config: {} } as never;
    const action = linkCodeAction(req, snap);
    expect(action).not.toBeNull();
    expect(action!.why.template).toBe("requirement_unlinked_no_candidate");
    expect(action!.do.argv).toEqual(["flareplan", "inspect"]);
  });

  it("CL-2 / CR-55 drops a rule's link_code when requirement linking is pending", async () => {
    const stmt = "Two customers must never book the same slot.";
    const s = await start(t.root, stmt, T1);
    const m = await loadModel(t.root, { now: T1 });
    const req = m.requirements.find((r) => r.id === s.requirement)!;
    const ruleLink = {
      id: "ACT-link-code-11111111",
      kind: "link_code" as const,
      actor: "agent" as const,
      blocking: [],
      why: { template: "requirement_unlinked", params: {} },
      do: { argv: ["flareplan", "req", "link", req.id, "--code", "<code-key>"] },
      done_when: "linked",
      attempts: 0,
    };
    const fakeResult = {
      rule: "kv.atomic-requirement",
      rule_version: 1,
      rule_kind: "heuristic" as const,
      subject: req.id,
      status: "unknown" as const,
      freshness: "current" as const,
      provenance: "inferred" as const,
      severity: "high" as const,
      message: "m",
      evidence: [],
      scope: { examined: [], not_examined: [] },
      actions: [ruleLink],
      inputs_digest: digestText("x"),
      reused: false,
    };
    const { agent } = nextActions(m, [fakeResult]);
    const links = agent.filter((a) => a.kind === "link_code" && (a.blocking.includes(req.id) || a.do.argv.includes(req.id)));
    expect(links).toHaveLength(1);
    expect(links[0]!.blocking).toEqual([req.id]);
  });

  it("CR-48 refuses to silently reuse an existing proposal whose base publication is still pending", async () => {
    const stmt = "Two customers must never book the same slot.";
    const first = await start(t.root, stmt, T1);
    const key = first.requirement.slice(4);
    const pendingPath = join(t.root.privateDir, `proposals/${key}.base.json.pending`);
    await writeFile(pendingPath, '{"version":1}\n');

    let caught: unknown;
    try {
      await start(t.root, stmt, T2);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FlareplanError);
    expect((caught as FlareplanError).code).toBe("E_REVISION_CONFLICT");
    expect((caught as FlareplanError).info.got).toBe("base_publication_incomplete");
    expect((caught as FlareplanError).info.fix?.do.argv).toEqual(["flareplan", "review", "<proposal.json>", "--rebase"]);
  });

  it("CR-51 handles >256 KiB proposals during start occupancy checks and reuse without failing at the requirement size cap", async () => {
    const stmt = "Two customers must never book the same slot.";
    const baseKey = keyFromText(stmt);
    const pad = "x".repeat(300 * 1024);

    // Case 1: occupied by a 300 KiB proposal for another requirement -> start must skip baseKey and pick the fallback key.
    await mkdir(join(t.root.root, "inputs/proposals"), { recursive: true });
    await writeFile(join(t.root.root, proposalFile(baseKey)), JSON.stringify({ requirements: ["REQ-other"], pad }));
    const created = await start(t.root, stmt, T1);
    expect(created.requirement).not.toBe(`REQ-${baseKey}`);

    // Case 2: existing proposal for THIS requirement grows to 300 KiB -> retrying start must still reuse it.
    const ownPath = join(t.root.root, created.scaffold);
    const own = JSON.parse(await readFile(ownPath, "utf8"));
    own.context = pad;
    await writeFile(ownPath, JSON.stringify(own));
    const reused = await start(t.root, stmt, T2);
    expect(reused.requirement).toBe(created.requirement);
    expect(reused.scaffold).toBe(created.scaffold);
  });

  it("CR-52 refuses writeBase when the proposal file changed since review --rebase read it", async () => {
    const stmt = "Two customers must never book the same slot.";
    const s = await start(t.root, stmt, T1);
    const key = s.requirement.slice(4);
    const propPath = join(t.root.root, s.scaffold);
    const digestA = digestText(await readFile(propPath, "utf8"));
    const basePath = join(t.root.privateDir, `proposals/${key}.base.json`);
    const baseBefore = await readFile(basePath, "utf8");
    const pendingPath = `${basePath}.pending`;
    await writeFile(pendingPath, '{"pending":true}\n');

    // Proposal B replaces Proposal A on disk before writeBase runs.
    await writeFile(propPath, JSON.stringify({ replaced: true }));
    await expect(
      (writeBase as (r: typeof t.root, k: string, b: unknown, expected?: string) => Promise<void>)(
        t.root,
        key,
        { version: 1, requirement: s.requirement, created_at: T2, facts: {}, code: {} },
        digestA,
      ),
    ).rejects.toMatchObject({ code: "E_REVISION_CONFLICT" });
    // Existing base and pending marker must remain untouched.
    expect(await readFile(basePath, "utf8")).toBe(baseBefore);
    expect((await stat(pendingPath)).isFile()).toBe(true);
  });

  it("CR-56, OCR-22 & OCR-20 surface rebase actions for missing watch baselines, distinguish globs in params, and record baselines on --rebase", async () => {
    const p = await setupProposal(t);
    const reqId = "REQ-no-double-booking";
    p.not_selected[0].reconsider_when.push(
      { fact_changed: "SF-api-d1-list" },
      { requirement_changed: reqId },
      { code_changed: "src/a*.ts" },
      { code_changed: "src/b*.ts" },
    );
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
    const first = await t.run(["review", FILE]);
    const firstDec = (first.env.results[0] as { decision: { id: string } }).decision;

    // Simulate a legacy decision lacking baselines for the watched-only fact and requirement.
    const m1 = await loadModel(t.root, { now: T1 });
    const d1 = m1.decisions.find((d) => d.id === firstDec.id)!;
    const { "SF-api-d1-list": _f, ...legacyFacts } = d1.deps.facts;
    const { [reqId]: _r, ...legacyReqs } = d1.deps.requirements;
    const legacyDeps = { ...d1.deps, facts: legacyFacts, requirements: legacyReqs };
    const { kind: _k, schema_version: _s, revision, parent_revision: _pr, updated_at: _u, updated_by: _ub, ...content } = d1;
    const parsedP = ProposalInput.parse(p);
    await (await openLedger(t.root)).write(
      "Decision",
      { ...content, deps: legacyDeps, inputs_digest: decisionInputsDigest(digest(parsedP), legacyDeps) },
      { expectRevision: revision, actor: "agent", now: T1 },
    );

    // OCR-22 & OCR-20: explain surfaces rebase prompts for missing fact/req watch baselines and separates globs into untrusted[].
    const ex = await t.run(["explain", firstDec.id], T2);
    expect(ex.env.actions).toContainEqual(expect.objectContaining({
      why: expect.objectContaining({ template: "fact_watch_baseline_missing", params: expect.objectContaining({ fact: "SF-api-d1-list" }) }),
      do: { argv: ["flareplan", "review", "<proposal.json>", "--rebase"] },
    }));
    expect(ex.env.actions).toContainEqual(expect.objectContaining({
      why: expect.objectContaining({ template: "requirement_watch_baseline_missing", params: expect.objectContaining({ requirement: reqId }) }),
      do: { argv: ["flareplan", "review", "<proposal.json>", "--rebase"] },
    }));
    const watchIndices = ex.env.actions.map((a) => a.why.params.watch_index).filter((i) => typeof i === "number");
    expect(watchIndices.length).toBeGreaterThanOrEqual(2);
    expect(ex.env.actions.every((a) => a.why.params.glob === undefined)).toBe(true);
    expect(ex.env.untrusted.map((u) => u.text)).toEqual(expect.arrayContaining(["src/a*.ts", "src/b*.ts"]));

    // CR-56: explicit --rebase records the missing watch-only fact and requirement baselines.
    const rebased = await t.run(["review", FILE, "--rebase"], T2);
    expect(rebased.env.errors).toEqual([]);
    const m2 = await loadModel(t.root, { now: T2 });
    const d2 = m2.decisions.find((d) => d.id === firstDec.id)!;
    expect(d2.deps.facts["SF-api-d1-list"]).toBeDefined();
    expect(d2.deps.requirements[reqId]).toBeDefined();
    const ex2 = explainDecision(d2, m2);
    expect(ex2.reconsider_when.find((w) => "fact_changed" in w.predicate)?.status).toBe("not_fired");
    expect(ex2.reconsider_when.find((w) => "requirement_changed" in w.predicate)?.status).toBe("not_fired");
  });

  it("CR-57 returns the existing ADR found inside the lock when superseded, and refuses to fabricate an uncreated path", async () => {
    await setupProposal(t);
    await t.run(["review", FILE]);
    const m = await loadModel(t.root, { now: T1 });
    const d1 = m.decisions[0]!;
    // Write a newer revision on the next day without writing its ADR yet, and remove the old ADR.
    const { kind: _k, schema_version: _s, revision, parent_revision: _pr, updated_at: _u, updated_by: _ub, ...content } = d1;
    const d2 = await (await openLedger(t.root)).write("Decision", { ...content, title: "Updated" }, { expectRevision: revision, actor: "agent", now: "2026-12-08T10:00:00Z" });
    const adrDir = join(t.root.root, "adr");
    for (const n of await readdir(adrDir)) await rm(join(adrDir, n));

    // No ADR exists yet on disk -> stale revision must NOT fabricate a non-existent path.
    await expect(writeAdr(t.root, d1, m, "keep", [])).rejects.toMatchObject({ code: "E_REVISION_CONFLICT" });

    // Once the newer revision writes its next-day ADR, stale revision returns that actual existing ADR path.
    const newerAdr = await writeAdr(t.root, d2, m, "keep", []);
    expect(newerAdr).toBe(`adr/20261208-${d2.key}.md`);
    expect(await writeAdr(t.root, d1, m, "keep", [])).toBe(newerAdr);
  });

  it("CR-59 preserves a watched file's last verified digest across --rebase when it is temporarily unexamined", async () => {
    const config = join(t.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^  "main": .*\n/m, ""));
    await writeFile(join(t.repo, "src/watched.ts"), "export const v = 1;\n");
    await writeFile(join(t.repo, "src/other.ts"), "export const other = 1;\n");
    const p = await setupProposal(t);
    p.not_selected[0].reconsider_when.push({ code_changed: "src/*.ts" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
    await t.run(["review", FILE]);

    // Make src/watched.ts unexamined and absent from m.code.files (>1 MiB -> too_large) while changing src/other.ts, then rebase.
    await writeFile(join(t.repo, "src/watched.ts"), `// ${"x".repeat(1024 * 1024 + 100)}\n`);
    await writeFile(join(t.repo, "src/other.ts"), "export const other = 2;\n");
    const rebased = await t.run(["review", FILE, "--rebase"], T2);
    expect(rebased.env.errors).toEqual([]);

    // Restore src/watched.ts with DIFFERENT valid content (v = 2): watch MUST fire!
    await writeFile(join(t.repo, "src/watched.ts"), "export const v = 2;\n");
    const after = await loadModel(t.root, { now: T2 });
    const d = after.decisions[0]!;
    expect(d.deps.code["src/watched.ts"]).toBe(digestText("export const v = 1;\n"));
    expect(explainDecision(d, after).reconsider_when.find((w) => "code_changed" in w.predicate)?.status).toBe("fired");
    expect(await computeImpacts(t.root, after, T2)).toContainEqual(expect.objectContaining({ trigger: { code_changed: "src/*.ts" }, notify: true }));
  });

  it("OCR-47 refuses to digest uninventoried watches like schema.sql or **/* as empty/unchanged", async () => {
    const config = join(t.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^  "main": .*\n/m, ""));
    await writeFile(join(t.repo, "schema.sql"), "CREATE TABLE t (id INT);\n");
    const p = await setupProposal(t);
    p.not_selected[0].reconsider_when.push({ code_changed: "schema.sql" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
    const rev = await t.run(["review", FILE]);
    const id = (rev.env.results[0] as { decision: { id: string } }).decision.id;

    const m = await loadModel(t.root, { now: T1 });
    expect(codeWatchDigest(m, "schema.sql")).toBeNull();
    expect(codeWatchDigest(m, "**/*")).toBeNull();
    expect(codeWatchDigest(m, "src/env.d.ts")).toBeNull();
    expect(codeWatchDigest(m, "src/*.ts")).toBeNull();
    expect(codeWatchDigest(m, "src/*.tsx")).not.toBeNull();

    const ex = await t.run(["explain", id], T2);
    expect(ex.env.results[0]).toMatchObject({
      reconsider_when: expect.arrayContaining([expect.objectContaining({ predicate: { code_changed: "schema.sql" }, status: "not_evaluated" })]),
    });
    expect(ex.env.actions).toContainEqual(expect.objectContaining({
      why: expect.objectContaining({ template: "code_watch_uninventoried", params: expect.objectContaining({ decision: id, watch_index: expect.any(Number) }) }),
    }));
    expect(ex.env.actions.every((a) => a.why.params.glob === undefined)).toBe(true);
    expect(ex.env.untrusted).toContainEqual({
      source: expect.stringMatching(new RegExp(`^${id}#reconsider_when\\[\\d+\\]$`)),
      provenance: "inferred",
      text: "schema.sql",
    });
  });
});

describe("wide-review Commit 4: OCR-38 attest runner validation", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it.each([
    ["wrapper executable with --test", ["./wrapper.sh", "--test"]],
    ["node running a script before --test", ["node", "scripts/run.mjs", "--test"]],
    ["node with --test after --", ["node", "--", "--test"]],
    ["node --test with extra positional file", ["node", "--test", "other.test.mjs"]],
  ])("does not select the Node summary path for %s", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    // Fake runner emits ONLY node-style stdout (no Vitest JSON report file), so taking Vitest path must fail closed!
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: NOW, allowRemote: [], exec });
    expect(out.reason).toBe("summary_unreadable");
    expect(out.obligation.status).not.toBe("passed");
    expect(calls[0]!.args).toContain("--reporter=json");
  });
});
