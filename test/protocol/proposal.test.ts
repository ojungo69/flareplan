import { link, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { discover } from "../../src/discover/discover.ts";
import { newProposal, readBase, validateProposal, writeBase, writeScaffold } from "../../src/protocol/proposal.ts";
import { withEditLock } from "../../src/protocol/requirements.ts";
import { rejects, T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, link: vi.fn(fs.link), rename: vi.fn(fs.rename) };
});

let t: TempRepo;
let m: Model;
beforeEach(async () => {
  t = await tempRepo();
  m = await loadModel(t.root, { now: T1 });
});
afterEach(() => {
  vi.mocked(link).mockReset();
  vi.mocked(rename).mockReset();
  return t.done();
});

const fixture = async () => JSON.parse(await readFile(join(t.repo, PROPOSAL), "utf8"));

describe("proposal new", () => {
  it("writes a scaffold with TODO markers, the discover candidates and pre-filled evidence", async () => {
    const rel = await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    expect(rel).toBe("inputs/proposals/booking-path.json");
    const s = JSON.parse(await readFile(join(t.root.root, rel), "utf8"));
    expect(s).toMatchObject({ proposal_version: 1, decision: { key: "booking-path", existing: null }, requirements: ["REQ-no-double-booking"] });
    expect(s.title).toMatch(/^TODO: /);
    const quo = s.candidates.find((c: { kind: string }) => c.kind === "status-quo");
    // The status quo keeps today's code, so it cites the requirement's linked code as well as the catalog facts.
    expect(quo.claims[0].evidence).toEqual(expect.arrayContaining([{ fact: "SF-kv-no-atomic" }, { code: "kv.read-then-write:src/booking.ts#claimSlot" }]));
    expect(JSON.stringify(s)).not.toMatch(/sha256:|revision|"id"/);
  });

  it("carries a chosen service's capability and stage references into the proposal and its base", async () => {
    const original = m.requirements[0]!;
    const req = { ...original, input: { ...original.input, capabilities: ["git-compatible-repositories"] } };
    const rel = await writeScaffold(t.root, m, req, discover(req, m), "git-service", T1);
    const proposal = JSON.parse(await readFile(join(t.root.root, rel), "utf8"));
    const planned = proposal.candidates.find((c: { kind: string }) => c.kind === "minimal-change");
    const current = proposal.candidates.find((c: { kind: string }) => c.kind === "status-quo");
    expect(planned.claims[0].evidence).toEqual(expect.arrayContaining([{ fact: "SF-artifacts-git-client" }, { fact: "SF-status-artifacts" }]));
    expect(current.claims[0].evidence).not.toContainEqual({ fact: "SF-status-artifacts" });
    const base = await readBase(t.root, "git-service");
    expect(base?.facts).toHaveProperty("SF-status-artifacts");
  });

  it("records the digests of exactly what it pre-filled in privateDir", async () => {
    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const s = JSON.parse(await readFile(join(t.root.root, "inputs/proposals/booking-path.json"), "utf8"));
    const base = JSON.parse(await readFile(join(t.root.privateDir, "proposals/booking-path.base.json"), "utf8"));
    const evidence = s.candidates.flatMap((c: { claims: { evidence: Record<string, string>[] }[] }) => c.claims.flatMap((cl) => cl.evidence));
    expect(Object.keys(base.facts).sort()).toEqual([...new Set(evidence.flatMap((e: Record<string, string>) => (e.fact ? [e.fact] : [])))].sort());
    expect(base.code).toEqual({ "kv.read-then-write:src/booking.ts#claimSlot": m.code.files.find((f) => f.path === "src/booking.ts")!.digest });
    expect(base.facts["SF-kv-no-atomic"]).toEqual({ quote: m.facts.get("SF-kv-no-atomic")!.quote_digest, context: m.facts.get("SF-kv-no-atomic")!.context_digest });
  });

  it("never replaces an existing proposal", async () => {
    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    expect((await rejects(newProposal(t.root, "REQ-no-double-booking", "booking-path", T1))).info).toMatchObject({ code: "E_VALIDATION", got: "booking-path" });
    expect((await rejects(newProposal(t.root, "REQ-no-double-booking", "booking-write-path", T1))).code).toBe("E_VALIDATION");
  });

  it("preserves the base when an external editor wins exclusive creation", async () => {
    const key = "booking-path";
    const target = join(t.root.root, "inputs/proposals", `${key}.json`);
    const base = { version: 1 as const, requirement: "REQ-no-double-booking", created_at: "2026-12-05T10:00:00.000Z", facts: {}, code: {} };
    await writeBase(t.root, key, base);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(link).mockImplementationOnce(async (temp, dest) => {
      await fs.writeFile(target, "external draft\n", { flag: "wx" });
      return fs.link(temp, dest);
    });

    await expect(newProposal(t.root, "REQ-no-double-booking", key, T1)).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(await readFile(target, "utf8")).toBe("external draft\n");
    expect(await readBase(t.root, key)).toEqual(base);
  });

  it("refuses an older base if publication was interrupted after creating the scaffold", async () => {
    const key = "booking-path";
    const base = { version: 1 as const, requirement: "REQ-no-double-booking", created_at: "2026-12-05T10:00:00.000Z", facts: {}, code: {} };
    await writeBase(t.root, key, base);
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const target = join(t.root.privateDir, "proposals", `${key}.base.json`);
    const scaffold = join(t.root.root, "inputs/proposals", `${key}.json`);
    vi.mocked(rename).mockImplementation(async (temp, dest) => {
      if (dest === target && await fs.stat(scaffold).then(() => true, () => false)) throw new Error("base publication interrupted");
      return fs.rename(temp, dest);
    });
    await expect(newProposal(t.root, "REQ-no-double-booking", key, T1)).rejects.toMatchObject({ code: "E_REVISION_CONFLICT" });
    expect(JSON.parse(await readFile(scaffold, "utf8")).requirements).toEqual([base.requirement]);
    await expect(readBase(t.root, key)).rejects.toMatchObject({
      code: "E_REVISION_CONFLICT", info: { fix: { do: { argv: ["flareplan", "review", "<proposal.json>", "--rebase"] } } },
    });
    vi.mocked(rename).mockReset();
    await writeBase(t.root, key, { ...base, created_at: T1 });
    await expect(readBase(t.root, key)).resolves.toMatchObject({ created_at: T1 });
  });

  it("publishes no scaffold until its base can be saved, then allows retry", async () => {
    const blocked = join(t.root.privateDir, "proposals");
    await writeFile(blocked, "obstruction");
    await expect(newProposal(t.root, "REQ-no-double-booking", "booking-path", T1)).rejects.toThrow();
    await expect(readFile(join(t.root.root, "inputs/proposals/booking-path.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await rm(blocked);
    await expect(newProposal(t.root, "REQ-no-double-booking", "booking-path", T1)).resolves.toBe("inputs/proposals/booking-path.json");
  });

  it("waits for an input edit in another checkout of the same state root", async () => {
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withEditLock(t.root, async () => {
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    const req = m.requirements[0]!;
    const other = { ...t.root, privateDir: join(t.base, "other-checkout-state") };
    const writing = writeScaffold(other, m, req, discover(req, m), "booking-path", T1);
    const publishedWhileLocked = await Promise.race([
      writing.then(() => true),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 100)),
    ]).finally(release.resolve);
    await holder;
    expect(await writing).toBe("inputs/proposals/booking-path.json");
    expect(publishedWhileLocked).toBe(false);
  });

  it("two scaffolds racing for one key: one is written with its base, the other is refused", async () => {
    const r = m.requirements[0]!;
    const found = discover(r, m);
    const results = await Promise.allSettled([writeScaffold(t.root, m, r, found, "booking-path", T1), writeScaffold(t.root, m, r, found, "booking-path", T1)]);
    expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(results.flatMap((x) => (x.status === "rejected" ? [x.reason] : []))).toEqual([expect.objectContaining({ code: "E_VALIDATION", info: expect.objectContaining({ got: "booking-path" }) })]);
  });

  it("reports an unknown requirement and a bad key", async () => {
    expect((await rejects(newProposal(t.root, "REQ-no-double-bookng", "k", T1))).info).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: ["REQ-no-double-booking"] });
    expect((await rejects(newProposal(t.root, "REQ-no-double-booking", "Bad Key", T1))).code).toBe("E_BAD_KEY");
  });

  it("is the proposal new command", async () => {
    const { exit, env } = await t.run(["proposal", "new", "REQ-no-double-booking", "--key", "booking-path"]);
    expect(exit).toBe(0);
    expect(env.results[0]).toEqual({ requirement: "REQ-no-double-booking", scaffold: ".flareplan/inputs/proposals/booking-path.json" });
  });
});

describe("validateProposal", () => {
  it("accepts the fixture proposal", async () => {
    expect(validateProposal(await fixture(), m)).toEqual([]);
  });

  it("lists every TODO marker of an unfilled scaffold, and nothing else", async () => {
    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const errors = validateProposal(JSON.parse(await readFile(join(t.root.root, "inputs/proposals/booking-path.json"), "utf8")), m);
    expect(errors.length).toBeGreaterThan(3);
    expect(errors.every((e) => e.code === "E_VALIDATION" && e.got === "TODO")).toBe(true);
    expect(errors.map((e) => e.path)).toEqual(expect.arrayContaining(["/title", "/selected", "/candidates/0/claims/0/verdict"]));
  });

  it("takes only the scaffold's own marker for a TODO, not text that starts with the word", async () => {
    expect(validateProposal({ ...(await fixture()), title: "TODO list storage for the tasks app" }, m)).toEqual([]);
  });

  it("rejects a derived field such as revision with E_DERIVED_FIELD", async () => {
    expect(validateProposal({ ...(await fixture()), revision: `sha256:${"0".repeat(64)}` }, m)[0]).toMatchObject({ code: "E_DERIVED_FIELD", path: "/revision" });
  });

  it("rejects an unknown fact ID with E_UNKNOWN_FACT and the nearest IDs", async () => {
    const p = await fixture();
    p.candidates[1].claims[0].evidence = [{ fact: "SF-d1-conditional-updte" }];
    p.not_selected[0].reconsider_when = [{ fact_changed: "SF-kv-no-atomc" }];
    const errors = validateProposal(p, m);
    expect(errors.map((e) => [e.code, e.path, e.did_you_mean?.[0]])).toEqual([
      ["E_UNKNOWN_FACT", "/candidates/1/claims/0/evidence/0/fact", "SF-d1-conditional-update"],
      ["E_UNKNOWN_FACT", "/not_selected/0/reconsider_when/0/fact_changed", "SF-kv-no-atomic"],
    ]);
  });

  it("checks references between the parts of the proposal", async () => {
    const p = await fixture();
    p.candidates.push({ ...p.candidates[2] });
    p.candidates[0].claims[0].about = "REQ-other";
    p.not_selected[0].candidate = p.selected;
    p.not_selected[1].reconsider_when = [{ requirement_changed: "REQ-no-double-bookng" }];
    expect(validateProposal(p, m).map((e) => [e.code, e.path])).toEqual([
      ["E_VALIDATION", "/candidates/0/claims/0/about"],
      ["E_VALIDATION", "/candidates/3/key"],
      ["E_VALIDATION", "/not_selected/0/candidate"],
      ["E_VALIDATION", "/not_selected/1/reconsider_when/0/requirement_changed"],
    ]);
  });

  it("rejects a second obligation key in one candidate and a second disposition of one candidate", async () => {
    const p = await fixture();
    const obligation = { key: "one-winner", level: 1, statement: "Only one of two parallel bookings wins.", test: { runner: "vitest", file: "test/x.test.ts" } };
    // Both would get one OBL ID, and attest could then run only the first.
    p.candidates[1].obligations = [obligation, { ...obligation, statement: "Another test." }];
    // The same key in another candidate is another obligation: its ID includes the candidate.
    p.candidates[2].obligations = [obligation];
    // The ADR would show the first disposition while both reconsider-when lists are evaluated.
    p.not_selected.push({ ...p.not_selected[0], state: "deferred" });
    expect(validateProposal(p, m).map((e) => [e.code, e.path, e.got])).toEqual([
      ["E_VALIDATION", "/candidates/1/obligations/1/key", "one-winner"],
      ["E_VALIDATION", "/not_selected/2/candidate", "status-quo"],
    ]);
  });

  it("rejects a code_changed glob whose matching can take time without bound, and keeps the usual ones", async () => {
    const p = await fixture();
    const globs = ["src/{a,b}.ts", "src/{1..99999999}.ts", "*a*a*a*a*b", "src/+(a).ts", "src/**one**two.ts", "src/**/*.ts", "**/handlers/**/*.test.ts", "src/*/x?[ab]*.ts"];
    p.not_selected[0].reconsider_when = globs.map((code_changed) => ({ code_changed }));
    expect(validateProposal(p, m).map((e) => [e.code, e.path, e.got])).toEqual(
      globs.slice(0, 5).map((g, j) => ["E_VALIDATION", `/not_selected/0/reconsider_when/${j}/code_changed`, g]),
    );
  });

  it("is the proposal validate command", async () => {
    expect((await t.run(["proposal", "validate", PROPOSAL])).env.results[0]).toEqual({ file: "inputs/proposals/booking-write-path.json", valid: true });
    const bad = await t.run(["proposal", "validate", ".flareplan/inputs/requirements/no-double-booking.yaml"]);
    expect(bad.exit).toBe(2);
    expect(bad.env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "invalid_json" });
  });
});
