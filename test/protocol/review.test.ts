import { appendFile, link, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { accountDigest } from "../../src/collect/account/inventory.ts";
import { saveAccountSnapshot } from "../../src/collect/account/store.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { makeId } from "../../src/core/ids.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { AccountSnapshot } from "../../src/core/schema/account.ts";
import { ProposalInput } from "../../src/core/schema/inputs.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { buildPacket } from "../../src/protocol/packet.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { decisionInputsDigest, writeAdr } from "../../src/protocol/review.ts";
import { T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const SECRET = "SECRET_VALUE_abc123";
const T2 = "2026-12-07T10:00:00.000Z";

let t: TempRepo;
beforeEach(async () => {
  t = await tempRepo();
  // A scaffold from proposal new, then filled in by the agent (here: the fixture proposal plus the linked code).
  await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
  const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
  p.decision.key = "booking-path";
  p.candidates[0].claims[0].evidence.push({ code: CODE });
  await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
});
afterEach(() => t.done());

const base = async () => JSON.parse(await readFile(join(t.root.privateDir, "proposals/booking-path.base.json"), "utf8"));
const decisions = () => readdir(join(t.root.root, "ledger/decisions")).catch(() => [] as string[]);

async function changeFact(id: string) {
  const m = await loadModel(t.root, { now: T1 });
  const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...fact } = m.facts.get(id)!;
  await (await openLedger(t.root)).write("SourceFact", { ...fact, quote: "A different sentence.", quote_digest: digestText("A different sentence.") }, { expectRevision: null, actor: "flareplan", now: T1 });
}

type DecisionResult = { decision: { id: string; revision: string } };
const decisionOf = (env: { results: unknown[] }) => (env.results[0] as DecisionResult).decision;

async function editProposal(change: (p: Record<string, any>) => void) {
  const p = JSON.parse(await readFile(join(t.repo, FILE), "utf8"));
  change(p);
  await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
}

const withObligation = (file: string) =>
  editProposal((p) => {
    p.candidates[1].obligations = [{ key: "one-winner", level: 1, statement: "Only one of two parallel bookings wins.", test: { runner: "vitest", file } }];
  });

/** What `inspect --account` leaves behind: the schema fixture as the latest private snapshot. */
async function saveSnapshot() {
  const fixture = JSON.parse(await readFile(new URL("../../fixtures/schema/AccountSnapshot.json", import.meta.url), "utf8"));
  const { id: _id, digest: _digest, ...body } = AccountSnapshot.parse(fixture);
  const d = accountDigest(body);
  await saveAccountSnapshot(t.root, { ...body, id: makeId("SNAP", "account", d), digest: d });
}

describe("review of a scaffolded proposal", () => {
  it.each(["FLAREPLAN_NEGATIVE_CONTROL", "NODE_OPTIONS", "PATH", "API_TOKEN", "not-a-name"])("refuses %s before registering the negative control", async (name) => {
    const file = "booking.test.ts";
    await writeFile(join(t.repo, file), "// a test\n");
    await withObligation(file);
    await editProposal((p) => {
      p.candidates[1].obligations[0].negative_control = { env: { [name]: "example" }, expect: "fail" };
    });
    const { exit, env } = await t.run(["review", FILE]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "/candidates/1/obligations/0/negative_control/env", got: name });
    expect(await decisions()).toEqual([]);
  });

  it("records the decision and keeps one ADR per decision key", async () => {
    const first = await t.run(["review", FILE]);
    expect(first.exit).toBe(4);
    expect(first.env.results).toContainEqual({ adr: "adr/20261206-booking-path.md" });
    const again = await t.run(["review", FILE], "2026-12-09T10:00:00.000Z");
    expect(again.env.results).toContainEqual({ adr: "adr/20261206-booking-path.md" });
    expect(await readdir(join(t.root.root, "adr"))).toEqual(["20261206-booking-path.md"]);
  });

  it("refuses with E_REVISION_CONFLICT naming the cited file that changed, and writes nothing", async () => {
    await appendFile(join(t.repo, "src/booking.ts"), "\n// edited after proposal new\n");
    const { exit, env } = await t.run(["review", FILE]);
    expect(exit).toBe(3);
    expect(env.errors).toEqual([
      expect.objectContaining({
        code: "E_REVISION_CONFLICT",
        path: "src/booking.ts",
        got: "content_changed",
        fix: expect.objectContaining({ kind: "resolve_conflict", actor: "agent", do: { argv: ["flareplan", "review", FILE, "--rebase"] } }),
      }),
    ]);
    expect(await decisions()).toEqual([]);
  });

  it("names a cited fact whose quote changed", async () => {
    await changeFact("SF-kv-no-atomic");
    expect((await t.run(["review", FILE])).env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", path: "SF-kv-no-atomic", got: "quote_changed" });
  });

  it("ignores changes to what the claims do not cite", async () => {
    await appendFile(join(t.repo, "src/index.ts"), "\n// unrelated edit\n");
    await changeFact("SF-d1-no-interactive-tx"); // pre-filled by the scaffold, but the agent removed it
    expect((await t.run(["review", FILE])).exit).toBe(4);
  });

  it("--rebase accepts the current inputs and makes them the new base", async () => {
    await appendFile(join(t.repo, "src/booking.ts"), "\n// edited after proposal new\n");
    const before = (await base()).code[CODE];
    expect((await t.run(["review", FILE, "--rebase"])).exit).toBe(4);
    const after = await base();
    expect(after.code[CODE]).not.toBe(before);
    expect(after.code[CODE]).toBe((await loadModel(t.root, { now: T1 })).code.files.find((f) => f.path === "src/booking.ts")!.digest);
    expect((await t.run(["review", FILE])).exit).toBe(4);
  });

  it("treats an unreadable base as an error, never as unchanged; --rebase replaces it", async () => {
    await writeFile(join(t.root.privateDir, "proposals/booking-path.base.json"), "{not json");
    const { exit, env } = await t.run(["review", FILE]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "bad_schema" });
    expect((await t.run(["review", FILE, "--rebase"])).exit).toBe(4);
    expect(Object.keys((await base()).code)).toEqual([CODE]);
  });

  it("writes the ADR in the language asked for, and refuses an unknown one", async () => {
    await t.run(["review", FILE, "--lang", "ja"]);
    expect(await readFile(join(t.root.root, "adr/20261206-booking-path.md"), "utf8")).toContain("選んだ案");
    expect((await t.run(["review", FILE, "--lang", "fr"])).env.errors[0]).toMatchObject({ code: "E_VALIDATION", path: "--lang", allowed: ["en", "ja"] });
  });

  it("refuses ambiguous usage", async () => {
    for (const argv of [["review"], ["review", FILE, "--packet", "DEC-x-0000"], ["review", "--packet", "DEC-x-0000", "--rebase"]]) {
      expect((await t.run(argv)).exit).toBe(2);
    }
  });

  it("refuses an obligation test path with glob characters: node --test would run another file", async () => {
    await mkdir(join(t.repo, "test"));
    await writeFile(join(t.repo, "test/x[1].test.mjs"), 'import { test } from "node:test";\ntest("registered", () => {});\n');
    await writeFile(join(t.repo, "test/x1.test.mjs"), 'import { test } from "node:test";\ntest("another", () => {});\n');
    await withObligation("test/x[1].test.mjs");
    const { exit, env } = await t.run(["review", FILE]);
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_VALIDATION", path: "/candidates/1/obligations/0/test/file", got: "test/x[1].test.mjs" })]);
    expect(await decisions()).toEqual([]);
  });

  it("refuses a disallowed negative_control.env variable before recording the decision", async () => {
    await mkdir(join(t.repo, "test"), { recursive: true });
    await writeFile(join(t.repo, "test/ok.test.mjs"), 'import { test } from "node:test";\ntest("registered", () => {});\n');
    for (const [name, value] of [["NODE_V8_COVERAGE", "/tmp/canary"], ["node_v8_coverage", "/tmp/canary"], ["WRANGLER_LOG_PATH", "/tmp/wrangler.log"]] as const) {
      await editProposal((p) => {
        p.candidates[1].obligations = [
          { key: "one-winner", level: 1, statement: "Only one of two parallel bookings wins.", test: { runner: "vitest", file: "test/ok.test.mjs" }, negative_control: { env: { [name]: value }, expect: "fail" } },
        ];
      });
      const { exit, env } = await t.run(["review", FILE]);
      expect(exit, name).toBe(2);
      expect(env.errors, name).toEqual([expect.objectContaining({ code: "E_NOT_ALLOWED", path: "/candidates/1/obligations/0/negative_control/env", got: name })]);
      expect(await decisions(), name).toEqual([]);
    }
  });

  it("follows its own fix after the decision is recorded: --rebase updates that decision", async () => {
    const first = await t.run(["review", FILE]);
    expect(first.exit).toBe(4);
    const recorded = decisionOf(first.env);
    await appendFile(join(t.repo, "src/booking.ts"), "\n// edited after the review\n");
    const refused = await t.run(["review", FILE], T2);
    expect(refused.exit).toBe(3);
    const fix = refused.env.errors[0]!.fix!;
    expect(fix.do.argv).toEqual(["flareplan", "review", FILE, "--rebase"]);

    const rebased = await t.run(fix.do.argv.slice(1), T2);
    expect(rebased.exit).toBe(4);
    expect(decisionOf(rebased.env).id).toBe(recorded.id);
    const d = await (await openLedger(t.root)).read("Decision", recorded.id);
    expect(d).toMatchObject({ parent_revision: recorded.revision, deps: { code: { [CODE]: (await base()).code[CODE] } } });
    expect(await decisions()).toEqual([`${recorded.id}.json`]);
    // Rebased onto the current inputs, the same proposal is idempotent again.
    const again = await t.run(["review", FILE], T2);
    expect(again.exit).toBe(4);
    expect(again.env.results[0]).toEqual(rebased.env.results[0]);
  });

  it("reuses a four-character decision ID on review and keeps its obligation ID on rebase", async () => {
    await mkdir(join(t.repo, "test"), { recursive: true });
    await writeFile(join(t.repo, "test/legacy.test.mjs"), "export {};\n");
    await withObligation("test/legacy.test.mjs");
    const proposal = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, FILE), "utf8")));
    const modern = (await t.run(["review", FILE])).env;
    const current = decisionOf(modern);
    const ledger = await openLedger(t.root);
    const d = (await ledger.read("Decision", current.id))!;
    const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    const id = d.id.slice(0, -4);
    const c = proposal.candidates.find((x) => x.obligations?.length)!;
    const obligation = makeId("OBL", c.obligations![0]!.key, `${id}\0${c.key}`).slice(0, -4);
    await rm(join(t.root.ledger, "decisions", `${d.id}.json`));
    const old = await ledger.write("Decision", { ...content, id, obligations: d.obligations.map((o) => ({ ...o, id: obligation })) }, { expectRevision: null, actor: "agent", now: T1 });
    const again = await t.run(["review", FILE], T2);
    expect(again.env.errors).toEqual([]);
    expect(decisionOf(again.env)).toMatchObject({ id, revision: old.revision });
    await appendFile(join(t.repo, "src/booking.ts"), "\n// edited before rebase\n");
    const rebased = await t.run(["review", FILE, "--rebase"], T2);
    expect(rebased.env.errors).toEqual([]);
    expect((await ledger.read("Decision", id))?.obligations.map((o) => o.id)).toEqual([obligation]);
    expect(await decisions()).toEqual([`${id}.json`]);
  });

  it("names a recorded input that changed since the review, offers --rebase, and writes nothing until then", async () => {
    const recorded = decisionOf((await t.run(["review", FILE])).env);
    const req = join(t.root.root, "inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace("title: 同じ枠の二重予約を防ぐ", "title: 同じ枠の二重予約を確実に防ぐ"));
    const { exit, env } = await t.run(["review", FILE], T2);
    expect(exit).toBe(3);
    expect(env.errors).toEqual([
      expect.objectContaining({
        code: "E_REVISION_CONFLICT",
        path: "REQ-no-double-booking",
        got: "changed",
        fix: expect.objectContaining({
          kind: "resolve_conflict",
          blocking: [recorded.id],
          why: { template: "decision_inputs_changed", params: { decision: recorded.id, changed: 1 } },
          do: { argv: ["flareplan", "review", FILE, "--rebase"] },
        }),
      }),
    ]);
    expect((await (await openLedger(t.root)).read("Decision", recorded.id))?.revision).toBe(recorded.revision);
    expect((await t.run(["review", FILE, "--rebase"], T2)).exit).toBe(4);
  });

  it("refuses a second decision under a recorded key, names the one to update, and the update then goes through", async () => {
    const recorded = decisionOf((await t.run(["review", FILE])).env);
    await editProposal((p) => {
      p.title = "Booking path, edited after the review";
    });
    const { exit, env } = await t.run(["review", FILE], T2);
    expect(exit).toBe(3);
    expect(env.errors).toEqual([
      expect.objectContaining({
        code: "E_REVISION_CONFLICT",
        path: "/decision/existing",
        allowed: [recorded.id],
        fix: expect.objectContaining({
          kind: "resolve_conflict",
          blocking: [recorded.id],
          why: { template: "decision_key_taken", params: { decision: recorded.id, revision: recorded.revision } },
          do: { argv: ["flareplan", "review", FILE] },
        }),
      }),
    ]);
    expect(await decisions()).toEqual([`${recorded.id}.json`]);

    await editProposal((p) => {
      p.decision.existing = recorded.id;
      p.decision.expect_revision = recorded.revision;
    });
    const updated = await t.run(["review", FILE], T2);
    expect(updated.exit).toBe(4);
    expect(decisionOf(updated.env).id).toBe(recorded.id);
    expect(await decisions()).toEqual([`${recorded.id}.json`]);
    expect(await readdir(join(t.root.root, "adr"))).toEqual(["20261206-booking-path.md"]);
  });

  it("an update keeps its decision's key: never another decision's (and its ADR), never a new one", async () => {
    const a = decisionOf((await t.run(["review", FILE])).env);
    await editProposal((p) => {
      p.decision.key = "other-path";
    });
    const b = decisionOf((await t.run(["review", FILE])).env);
    const adrs = async () => Promise.all((await readdir(join(t.root.root, "adr"))).sort().map(async (n) => [n, await readFile(join(t.root.root, "adr", n), "utf8")]));
    const before = await adrs();
    expect(before.map(([n]) => n)).toEqual(["20261206-booking-path.md", "20261206-other-path.md"]);
    for (const key of ["other-path", "fresh-key"]) {
      await editProposal((p) => {
        p.decision = { key, existing: a.id, expect_revision: a.revision };
      });
      const { exit, env } = await t.run(["review", FILE], T2);
      expect(exit, key).toBe(2);
      expect(env.errors, key).toEqual([expect.objectContaining({ code: "E_VALIDATION", path: "/decision/key", got: key, allowed: ["booking-path"] })]);
    }
    expect(await adrs()).toEqual(before);
    const m = await loadModel(t.root, { now: T1 });
    expect(m.decisions.map((d) => [d.id, d.key, d.revision]).sort()).toEqual([[a.id, "booking-path", a.revision], [b.id, "other-path", b.revision]].sort());
  });

  it("never writes an ADR from a revision older than the ledger's (a slower command that ran concurrently)", async () => {
    const r1 = decisionOf((await t.run(["review", FILE])).env);
    const ledger = await openLedger(t.root);
    const old = (await ledger.read("Decision", r1.id))!;
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = old;
    const newer = await ledger.write("Decision", { ...content, title: "Booking path, revised" }, { expectRevision: revision, actor: "agent", now: T2 });
    const m = await loadModel(t.root, { now: T2 });
    const rel = await writeAdr(t.root, newer, m, "keep", []);
    const adr = await readFile(join(t.root.root, rel), "utf8");
    expect(adr).toContain("Booking path, revised");
    // The slower command renders the revision it read before the newer one was written.
    expect(await writeAdr(t.root, old, m, "keep", [])).toBe(rel);
    expect(await readFile(join(t.root.root, rel), "utf8")).toBe(adr);
  });

  it("compares with and rebases only the scaffold's own file, never another file of the same name", async () => {
    await mkdir(join(t.repo, "docs"));
    await writeFile(join(t.repo, "docs/booking-path.json"), await readFile(join(t.repo, FILE), "utf8"));
    const was = await base();
    expect((await t.run(["review", "docs/booking-path.json"])).env.results).toContainEqual({ proposal_base: "not_found" });
    expect((await t.run(["review", "docs/booking-path.json", "--rebase"], T2)).env.results).toContainEqual({ proposal_base: "not_found" });
    expect(await base()).toEqual(was);
  });

  it("compares the scaffold with its base also when it is reviewed through a link under another name", async () => {
    await mkdir(join(t.repo, "docs"));
    await symlink(join(t.repo, FILE), join(t.repo, "docs/alias.json"));
    expect((await t.run(["review", "docs/alias.json"])).env.results).toContainEqual({ proposal_base: "compared" });
  });

  it("says whether the proposal was compared with its base", async () => {
    expect((await t.run(["review", FILE])).env.results).toContainEqual({ proposal_base: "compared" });
    expect((await t.run(["review", FILE, "--rebase"])).env.results).toContainEqual({ proposal_base: "rebased" });
    // A proposal written by hand, or reviewed where its base is not kept, is not compared, and says so.
    expect((await t.run(["review", ".flareplan/inputs/proposals/booking-write-path.json"])).env.results).toContainEqual({ proposal_base: "not_found" });
    await rm(join(t.root.privateDir, "proposals/booking-path.base.json"));
    expect((await t.run(["review", FILE])).env.results).toContainEqual({ proposal_base: "not_found" });
  });

  it("reports a cited file the scan skipped as not examined, and keeps its old digest on --rebase", async () => {
    const before = (await base()).code[CODE];
    const original = await readFile(join(t.repo, "src/booking.ts"), "utf8");
    // A symlinked source is never followed, so the snapshot has no digest for it.
    await mkdir(join(t.repo, "lib"));
    await writeFile(join(t.repo, "lib/booking.ts"), original);
    await rm(join(t.repo, "src/booking.ts"));
    await symlink("../lib/booking.ts", join(t.repo, "src/booking.ts"));
    const { exit, env } = await t.run(["review", FILE]);
    expect(exit).toBe(3);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", path: "src/booking.ts", got: "not_examined" });

    expect((await t.run(["review", FILE, "--rebase"])).exit).toBe(4);
    expect((await base()).code[CODE]).toBe(before);
    // Readable again but changed: the old digest still catches it.
    await rm(join(t.repo, "src/booking.ts"));
    await writeFile(join(t.repo, "src/booking.ts"), `${original}\n// changed while it was not examined\n`);
    expect((await t.run(["review", FILE])).env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", path: "src/booking.ts", got: "content_changed" });
  });

  it("keeps the recorded digest of a cited file the scan skipped, so the decision still depends on it", async () => {
    await t.run(["review", FILE]);
    const recorded = (await loadModel(t.root, { now: T1 })).decisions[0]!.deps.code[CODE];
    expect(recorded).toMatch(/^sha256:/);
    const original = await readFile(join(t.repo, "src/booking.ts"), "utf8");
    await mkdir(join(t.repo, "lib"));
    await writeFile(join(t.repo, "lib/booking.ts"), original);
    await rm(join(t.repo, "src/booking.ts"));
    await symlink("../lib/booking.ts", join(t.repo, "src/booking.ts"));
    await t.run(["review", FILE, "--rebase"], T2);
    // Dropped, a later change to the file would write no ChangeImpact; only a re-review would see it.
    expect((await loadModel(t.root, { now: T2 })).decisions[0]!.deps.code[CODE]).toBe(recorded);
  });

  it("still refuses a plain re-review while a cited file cannot be examined; only --rebase keeps its old digest", async () => {
    // A hand-written proposal has no base: only the record's deps can show that the file was skipped.
    await mkdir(join(t.repo, "docs"));
    await writeFile(join(t.repo, "docs/hand.json"), await readFile(join(t.repo, FILE), "utf8"));
    await t.run(["review", "docs/hand.json"]);
    const original = await readFile(join(t.repo, "src/booking.ts"), "utf8");
    await mkdir(join(t.repo, "lib"));
    await writeFile(join(t.repo, "lib/booking.ts"), original);
    await rm(join(t.repo, "src/booking.ts"));
    await symlink("../lib/booking.ts", join(t.repo, "src/booking.ts"));
    const { env } = await t.run(["review", "docs/hand.json"], T2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_REVISION_CONFLICT", path: CODE, got: "not_examined" })]);
  });
});

describe("what a reconsider-when watches is a dependency too", () => {
  it("R3-4 reports a watched deletion, but not a file merely dropped from the main's imports", async () => {
    const predicate = { code_changed: "src/watched.ts" };
    const entry = join(t.repo, "src/index.ts");
    const original = await readFile(entry, "utf8");
    const watched = join(t.repo, predicate.code_changed);
    await writeFile(watched, "export const value = 1;\n");
    await appendFile(entry, '\nimport "./watched";\n');
    await editProposal((p) => p.not_selected[0].reconsider_when.push(predicate));
    const id = decisionOf((await t.run(["review", FILE])).env).id;
    const status = async (expected: string) => {
      const { env } = await t.run(["explain", id], T2);
      expect(env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([{ candidate: expect.any(String), predicate, status: expected }]) });
    };
    await writeFile(entry, original);
    await status("not_evaluated");
    await rm(watched);
    await status("fired");
    expect(await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2)).toContainEqual(expect.objectContaining({ trigger: predicate, notify: true }));
  });

  it("reports a watched deletion even while the entrypoint still imports it", async () => {
    const predicate = { code_changed: "src/watched.ts" };
    const entry = join(t.repo, "src/index.ts");
    const watched = join(t.repo, predicate.code_changed);
    await writeFile(watched, "export const value = 1;\n");
    await appendFile(entry, '\nimport "./watched";\n');
    await editProposal((p) => p.not_selected[0].reconsider_when.push(predicate));
    const id = decisionOf((await t.run(["review", FILE])).env).id;
    await rm(watched);
    const { env } = await t.run(["explain", id], T2);
    expect(env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([{ candidate: expect.any(String), predicate, status: "fired" }]) });
    expect(await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2)).toContainEqual(expect.objectContaining({ trigger: predicate, notify: true }));
  });

  it("R3-20 explains how to clear scan gaps before rebaselining an entrypoint-limited watch", async () => {
    const entry = join(t.repo, "src/index.ts");
    await appendFile(entry, '\nimport "./missing";\n');
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: "src/*.ts" }));
    const id = decisionOf((await t.run(["review", FILE])).env).id;
    const { env } = await t.run(["explain", id], T2);
    expect(env.actions).toContainEqual(expect.objectContaining({
      why: expect.objectContaining({ template: "code_watch_entrypoint_scan" }),
      do: { argv: ["flareplan", "inspect"] },
      done_when: expect.stringMatching(/complete scan.*exact scanned paths/i),
    }));
  });
  it("does not report an unchanged glob when main leaves matching files unscanned", async () => {
    const glob = "scripts/**/*.ts";
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: glob }));
    const first = await t.run(["review", FILE]);
    const id = decisionOf(first.env).id;
    await mkdir(join(t.repo, "scripts"), { recursive: true });
    await writeFile(join(t.repo, "scripts/unimported.ts"), "export const value = 1;\n");
    const { env } = await t.run(["explain", id], T2);
    expect(env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([expect.objectContaining({
      predicate: { code_changed: glob }, status: "not_evaluated",
    })]) });
    expect(env.actions).toContainEqual(expect.objectContaining({ why: expect.objectContaining({ template: "code_watch_entrypoint_scan" }) }));
  });

  it("still fires for an edited registered test outside the source scan", async () => {
    const testFile = "test/winner.test.ts";
    await mkdir(join(t.repo, "test"), { recursive: true });
    await writeFile(join(t.repo, testFile), "// registered test\n");
    await withObligation(testFile);
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: "test/*.ts" }));
    const first = await t.run(["review", FILE]);
    const id = decisionOf(first.env).id;
    await appendFile(join(t.repo, testFile), "// changed\n");
    const { env } = await t.run(["explain", id], T2);
    expect(env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([expect.objectContaining({ predicate: { code_changed: "test/*.ts" }, status: "fired" })]) });
    const impacts = await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2);
    expect(impacts).toContainEqual(expect.objectContaining({ trigger: { code_changed: "test/*.ts" }, notify: true }));
  });
  it("offers an action for a watch whose matching set is unverified on a partial scan", async () => {
    const config = join(t.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^  "main": .*\n/m, ""));
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: "src/*.tsx" }));
    const first = await t.run(["review", FILE]);
    await symlink("missing.tsx", join(t.repo, "src/broken.tsx"));
    const { env } = await t.run(["explain", decisionOf(first.env).id], T2);
    expect(env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([expect.objectContaining({ predicate: { code_changed: "src/*.tsx" }, status: "not_evaluated" })]) });
    expect(env.actions).toContainEqual(expect.objectContaining({ do: { argv: ["flareplan", "inspect"] } }));
  });
  it.each(["src/*.tsx", "src/new-*.tsx"])("detects files added to %s and records their new baseline on rebase", async (glob) => {
    // With no main, the scanner inventories all sources, including an added file without imports.
    const config = join(t.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^  "main": .*\n/m, ""));
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: glob }));
    const first = await t.run(["review", FILE]);
    expect([0, 1, 4]).toContain(first.exit);
    const status = (m: Awaited<ReturnType<typeof loadModel>>) => explainDecision(m.decisions[0]!, m).reconsider_when.find((r) => "code_changed" in r.predicate)?.status;
    expect(status(await loadModel(t.root, { now: T1 }))).toBe("not_fired");

    await writeFile(join(t.repo, "src/new-handler.tsx"), "export const handler = 1;\n");
    const later = await loadModel(t.root, { now: T2 });
    expect(later.code.files.map((f) => f.path)).toContain("src/new-handler.tsx");
    expect(status(later)).toBe("fired");
    expect(await computeImpacts(t.root, later, T2)).toContainEqual(expect.objectContaining({ trigger: { code_changed: glob }, notify: true }));
    expect((await t.run(["review", FILE], T2)).env.errors).toContainEqual(expect.objectContaining({ code: "E_REVISION_CONFLICT" }));
    const rebased = await t.run(["review", FILE, "--rebase"], T2);
    expect(rebased.env.errors).toEqual([]);
    expect(decisionOf(rebased.env).revision).not.toBe(decisionOf(first.env).revision);
    expect(status(await loadModel(t.root, { now: T2 }))).toBe("not_fired");
  });

  it("C5 records unscanned watched code deps so deleting 9+ files deduplicates after scan recovery", async () => {
    const config = join(t.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^  "main": .*\n/m, ""));
    for (let i = 0; i < 8; i++) await writeFile(join(t.repo, `src/extra-${i}.tsx`), `export const n = ${i};\n`);
    await mkdir(join(t.repo, "node_modules"), { recursive: true });
    await writeFile(join(t.repo, "node_modules/claim.tsx"), "export {};\n");
    await withObligation("node_modules/claim.tsx");
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: "**/*.tsx" }));
    const first = await t.run(["review", FILE]);
    expect([0, 1, 4]).toContain(first.exit);
    const recorded = (await loadModel(t.root, { now: T1 })).decisions[0]!;
    expect(recorded.deps.unscanned_code).toEqual(["node_modules/claim.tsx"]);
    // Re-reviewing with unchanged inputs is idempotent.
    const repeat = await t.run(["review", FILE], T2);
    expect(repeat.env.errors).toEqual([]);
    expect(decisionOf(repeat.env).revision).toBe(recorded.revision);

    // Delete 8 scanned files + 1 unscanned test while another file makes the scan partial, then recover scan coverage.
    for (let i = 0; i < 8; i++) await rm(join(t.repo, `src/extra-${i}.tsx`));
    await rm(join(t.repo, "node_modules/claim.tsx"));
    await symlink("missing.tsx", join(t.repo, "src/broken.tsx"));
    expect(await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2)).toContainEqual(
      expect.objectContaining({ trigger: { code_changed: "**/*.tsx" }, notify: true }),
    );
    await rm(join(t.repo, "src/broken.tsx"));
    expect(await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2)).toEqual([]);
    await writeFile(join(t.repo, "src/added.tsx"), "export const added = 1;\n");
    expect(await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2)).toContainEqual(
      expect.objectContaining({ trigger: { code_changed: "**/*.tsx" }, notify: true }),
    );
  });

  it("R1-5 review --rebase does not reset a reviewed legacy decision that only lacked unscanned_code metadata", async () => {
    const config = join(t.repo, "wrangler.jsonc");
    await writeFile(config, (await readFile(config, "utf8")).replace(/^  "main": .*\n/m, ""));
    await mkdir(join(t.repo, "node_modules"), { recursive: true });
    await writeFile(join(t.repo, "node_modules/claim.tsx"), "export {};\n");
    await withObligation("node_modules/claim.tsx");
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: "**/*.tsx" }));
    await t.run(["review", FILE]);

    // Simulate a legacy decision recorded before unscanned_code existed, already reviewed with a human judgment.
    const m = await loadModel(t.root, { now: T1 });
    const d = m.decisions[0]!;
    const { unscanned_code: _u, ...legacyDeps } = d.deps;
    const p = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, FILE), "utf8")));
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _t, updated_by: _b, ...content } = d;
    const judgment = { about: { requirement: "REQ-no-double-booking", candidate: "status-quo" }, verdict: "insufficient" as const, reasoning: "r", evidence: [], accepted: true, reason: null };
    const legacy = await (await openLedger(t.root)).write(
      "Decision",
      { ...content, review: "reviewed", judgments: [judgment], deps: legacyDeps, inputs_digest: decisionInputsDigest(digest(p), legacyDeps) },
      { expectRevision: revision, actor: "human", now: T1 },
    );

    // Rebuilding a broken proposal base with --rebase must keep the reviewed decision and its judgments intact.
    await writeFile(join(t.root.privateDir, "proposals/booking-path.base.json"), "{broken");
    const rebased = await t.run(["review", FILE, "--rebase"], T2);
    expect(rebased.env.errors).toEqual([]);
    expect(decisionOf(rebased.env).revision).toBe(legacy.revision);
    const after = await (await openLedger(t.root)).read("Decision", d.id);
    expect(after?.review).toBe("reviewed");
    expect(after?.judgments).toHaveLength(1);
  });

  it("records a baseline for a watched fact no claim cites and a watched requirement the proposal does not answer", async () => {
    const req = join(t.repo, ".flareplan/inputs/requirements");
    await writeFile(join(req, "audit-log.yaml"), (await readFile(join(req, "no-double-booking.yaml"), "utf8")).replace("key: no-double-booking", "key: audit-log"));
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ fact_changed: "SF-api-d1-list" }, { requirement_changed: "REQ-audit-log" }));
    const { exit } = await t.run(["review", FILE]);
    expect([0, 1, 4]).toContain(exit);
    const m = await loadModel(t.root, { now: T1 });
    const d = m.decisions[0]!;
    expect(Object.keys(d.deps.facts)).toContain("SF-api-d1-list");
    expect(Object.keys(d.deps.requirements)).toContain("REQ-audit-log");
    // With a baseline, explain can judge both: unchanged, not "not evaluated" forever.
    const watched = explainDecision(d, m).reconsider_when.filter((r) => JSON.stringify(r.predicate).match(/SF-api-d1-list|REQ-audit-log/));
    expect(watched.map((r) => r.status)).toEqual(["not_fired", "not_fired"]);
  });

  it("records a baseline for each scanned file a watched code_changed glob matches, so an edit to an uncited one fires", async () => {
    // src/index.ts is scanned, but no claim cites it (they cite src/booking.ts).
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ code_changed: "src/index.ts" }));
    expect([0, 1, 4]).toContain((await t.run(["review", FILE])).exit);
    const status = (m: Awaited<ReturnType<typeof loadModel>>) => explainDecision(m.decisions[0]!, m).reconsider_when.find((r) => "code_changed" in r.predicate)?.status;
    const m = await loadModel(t.root, { now: T1 });
    expect(Object.keys(m.decisions[0]!.deps.code)).toContain("src/index.ts");
    expect(status(m)).toBe("not_fired");
    await appendFile(join(t.repo, "src/index.ts"), "\n// edited after the review\n");
    const later = await loadModel(t.root, { now: T2 });
    expect(status(later)).toBe("fired");
    expect(await computeImpacts(t.root, later, T2)).toContainEqual(expect.objectContaining({ trigger: { code_changed: "src/index.ts" } }));
  });

  it("a decision an older FlarePlan recorded without those baselines stays as it is: what it did not record is no change", async () => {
    await editProposal((p) => p.not_selected[0].reconsider_when.push({ fact_changed: "SF-api-d1-list" }, { code_changed: "src/index.ts" }));
    await t.run(["review", FILE]);
    // What an older FlarePlan recorded: the same proposal, without the watched fact and file in deps.
    const d = (await loadModel(t.root, { now: T1 })).decisions[0]!;
    const { "SF-api-d1-list": _fact, ...facts } = d.deps.facts;
    const { "src/index.ts": _file, ...code } = d.deps.code;
    const { code_globs: _globs, ...olderDeps } = d.deps;
    const deps = { ...olderDeps, facts, code };
    const p = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, FILE), "utf8")));
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    const old = await (await openLedger(t.root)).write("Decision", { ...content, deps, inputs_digest: decisionInputsDigest(digest(p), deps) }, { expectRevision: revision, actor: "agent", now: T1 });
    // Not refused, and not rewritten: a rewrite would start the decision over (review and judgments gone).
    const again = await t.run(["review", FILE], T2);
    expect(again.env.errors).toEqual([]);
    expect(decisionOf(again.env).revision).toBe(old.revision);
    // Without a baseline, explain says the watched fact cannot be judged, never that it did not change.
    const m = await loadModel(t.root, { now: T2 });
    expect(explainDecision(m.decisions[0]!, m).reconsider_when.filter((r) => "fact_changed" in r.predicate && r.predicate.fact_changed === "SF-api-d1-list").map((r) => r.status)).toEqual(["not_evaluated"]);
    // A real change is still refused, and only it is named.
    const req = join(t.root.root, "inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace("title: 同じ枠の二重予約を防ぐ", "title: 同じ枠の二重予約を確実に防ぐ"));
    expect((await t.run(["review", FILE], T2)).env.errors).toEqual([expect.objectContaining({ code: "E_REVISION_CONFLICT", path: "REQ-no-double-booking", got: "changed" })]);
  });
});

describe("the account snapshot as a dependency (spec §6.7: only what the claims cite)", () => {
  it("does not refuse or reset a decision that cites no observation when a snapshot appears", async () => {
    const recorded = decisionOf((await t.run(["review", FILE])).env);
    const m = await loadModel(t.root, { now: T1 });
    const packet = buildPacket(m.decisions.find((d) => d.id === recorded.id)!, "status-quo", m).id;
    const judgment = { about: { requirement: "REQ-no-double-booking", candidate: "status-quo" }, verdict: "insufficient", reasoning: "r", evidence: [] };
    await writeFile(join(t.repo, "j.json"), JSON.stringify({ packet, judgments: [judgment] }));
    const judged = decisionOf((await t.run(["review", "--judgments", "j.json"], T2)).env);

    await saveSnapshot();
    const again = await t.run(["review", FILE], T2);
    expect(again.exit).toBe(4);
    expect(decisionOf(again.env)).toEqual(judged);
    expect((await (await openLedger(t.root)).read("Decision", recorded.id))?.judgments).toHaveLength(1);
  });

  it("refuses, naming the snapshot, when a claim cites an observation and the account changed", async () => {
    await editProposal((p) => {
      p.candidates[0].claims[0].evidence.push({ observation: "SNAP-account-7b1d:kv_namespace/example-kv" });
    });
    const recorded = decisionOf((await t.run(["review", FILE])).env);
    await saveSnapshot();
    const { exit, env } = await t.run(["review", FILE], T2);
    expect(exit).toBe(3);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_REVISION_CONFLICT", path: "snapshot", got: "changed", fix: expect.objectContaining({ blocking: [recorded.id] }) })]);
  });
});

describe("secrets files (spec §8.1)", () => {
  it.each([".dev.vars", ".DEV.VARS", "config/.env.production"])("never opens or hashes an obligation test named %s", async (name) => {
    await writeFile(join(t.repo, ".dev.vars"), `API_TOKEN=${SECRET}\n`);
    await withObligation(name);
    const { exit, env, out } = await t.run(["review", FILE]);
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_NOT_ALLOWED", path: "/candidates/1/obligations/0/test/file", got: "secrets_file" })]);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(digestText(`API_TOKEN=${SECRET}\n`));
    expect(await decisions()).toEqual([]);
  });

  it("refuses an obligation test that is a symlink, so a link cannot rename a secrets file", async () => {
    await writeFile(join(t.repo, ".dev.vars"), `API_TOKEN=${SECRET}\n`);
    await mkdir(join(t.repo, "test"));
    await symlink("../.dev.vars", join(t.repo, "test/booking.test.ts"));
    await withObligation("test/booking.test.ts");
    const { exit, env, out } = await t.run(["review", FILE]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_SYMLINK", path: "/candidates/1/obligations/0/test/file" });
    expect(out).not.toContain(digestText(`API_TOKEN=${SECRET}\n`));
    expect(await decisions()).toEqual([]);
  });

  it.each([
    ["review", ["review", "j.json"]],
    ["review --judgments", ["review", "--judgments", "j.json"]],
    ["proposal validate", ["proposal", "validate", "j.json"]],
    ["review, named in another case", ["review", ".DEV.VARS"]],
  ])("%s refuses agent JSON that resolves to .dev.vars, and prints none of it", async (_label, argv) => {
    await writeFile(join(t.repo, ".dev.vars"), JSON.stringify(SECRET));
    await symlink(".dev.vars", join(t.repo, "j.json"));
    const { exit, env, out } = await t.run(argv);
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_NOT_ALLOWED", got: "secrets_file" })]);
    expect(out).not.toContain(SECRET);
  });

  it.each([
    ["review", ["review", "j.json"]],
    ["review --judgments", ["review", "--judgments", "j.json"]],
    ["proposal validate", ["proposal", "validate", "j.json"]],
  ])("%s refuses agent JSON that is a hard link: its own name and realpath pass every check", async (_label, argv) => {
    await writeFile(join(t.repo, ".dev.vars"), JSON.stringify(SECRET));
    await link(join(t.repo, ".dev.vars"), join(t.repo, "j.json"));
    const { exit, env, out } = await t.run(argv);
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_NOT_ALLOWED", got: "hard_link" })]);
    expect(out).not.toContain(SECRET);
  });

  it("refuses an obligation test that is a hard link, so a second name cannot rename a secrets file", async () => {
    await writeFile(join(t.repo, ".dev.vars"), `API_TOKEN=${SECRET}\n`);
    await mkdir(join(t.repo, "test"));
    await link(join(t.repo, ".dev.vars"), join(t.repo, "test/booking.test.ts"));
    await withObligation("test/booking.test.ts");
    const { exit, env, out } = await t.run(["review", FILE]);
    expect(exit).toBe(2);
    // The reason survives: the agent must see that the second name is the problem, not a missing file.
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED", path: "/candidates/1/obligations/0/test/file", got: "hard_link" });
    expect(out).not.toContain(digestText(`API_TOKEN=${SECRET}\n`));
    expect(await decisions()).toEqual([]);
  });

  it.each([["check"], ["next"]])("%s never prints a secrets file hard-linked into the inputs", async (command) => {
    await writeFile(join(t.repo, ".dev.vars"), `API_TOKEN=${SECRET}\n`);
    await link(join(t.repo, ".dev.vars"), join(t.root.root, "inputs/requirements/leak.yaml"));
    const { exit, env, out } = await t.run([command]);
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_NOT_ALLOWED", got: "hard_link" })]);
    expect(out).not.toContain(SECRET);
  });

  it("refuses a secrets file by the name given, in any spelling macOS opens as it, before looking for it", async () => {
    // ſ (long s) folds to s: `.dev.varſ` opens `.dev.vars` on a case-folding volume.
    const { exit, env } = await t.run(["review", ".dev.varſ"]);
    expect(exit).toBe(2);
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_NOT_ALLOWED", got: "secrets_file" })]);
  });
});
