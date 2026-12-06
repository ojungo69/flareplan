import { appendFile, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";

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

describe("review of a scaffolded proposal", () => {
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
});
