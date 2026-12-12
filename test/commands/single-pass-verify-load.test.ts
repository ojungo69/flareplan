import { chmod, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { check } from "../../src/commands/check.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { verifyLedger } from "../../src/commands/doctor.ts";
import { report } from "../../src/commands/report.ts";
import { review } from "../../src/commands/review.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import * as paths from "../../src/core/paths.ts";
import { BOOKING_KV, PROPOSAL, sandbox, type Sandbox } from "../cli/helpers.ts";

let sb: Sandbox;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
  process.env.FLAREPLAN_HOME = join(sb.base, "home");
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.FLAREPLAN_HOME;
  else process.env.FLAREPLAN_HOME = savedHome;
  await sb.cleanup();
});

function makeCtx(repo: string): { ctx: CommandContext; output: () => string } {
  let out = "";
  const ctx: CommandContext = {
    cwd: repo,
    now: "2026-12-06T12:00:00.000Z",
    exec: async () => {
      throw new Error("unexpected exec");
    },
    fetcher: async () => {
      throw new Error("unexpected fetch");
    },
    stdout: (s: string) => {
      out += s;
    },
  };
  return { ctx, output: () => out };
}

function recordReadCounts(spy: ReturnType<typeof vi.spyOn>, ledgerDir: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const call of spy.mock.calls) {
    const filePath = String(call[0]);
    if (
      filePath.startsWith(join(ledgerDir, "facts")) ||
      filePath.startsWith(join(ledgerDir, "decisions")) ||
      filePath.startsWith(join(ledgerDir, "impacts"))
    ) {
      counts.set(filePath, (counts.get(filePath) ?? 0) + 1);
    }
  }
  return counts;
}

describe("single-pass verifyAndLoad and preloaded model reuse", { timeout: 30_000 }, () => {
  it("verifyLedger returns records: null on a symlinked or unreadable ledger directory", async () => {
    const root = await paths.resolveStateRoot({ repo: sb.repo });
    await mkdir(root.ledger, { recursive: true });
    await symlink(sb.base, join(root.ledger, "decisions"));
    expect(await verifyLedger(root)).toEqual({
      problems: [{ problem: "unreadable", path: "ledger" }],
      records: null,
    });
  });

  it.skipIf(process.getuid?.() === 0)("verifyLedger returns records: null on EACCES ledger directory", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    const root = await paths.resolveStateRoot({ repo: sb.repo });
    const dir = join(root.ledger, "decisions");
    await chmod(dir, 0o000);
    try {
      expect(await verifyLedger(root)).toEqual({
        problems: [{ problem: "unreadable", path: "ledger" }],
        records: null,
      });
    } finally {
      await chmod(dir, 0o755);
    }
  });

  it("loadModel skips ledger file reads when preloaded records are supplied and overlays preloaded facts onto seedFacts", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    const root = await paths.resolveStateRoot({ repo: sb.repo });
    const { problems, records } = await verifyLedger(root);
    expect(problems).toEqual([]);
    expect(records).not.toBeNull();

    const readSpy = vi.spyOn(paths, "readFileCapped");
    const model = await loadModel(root, {
      now: "2026-12-06T12:00:00.000Z",
      preloaded: { decisions: records!.Decision, facts: records!.SourceFact },
    });

    const counts = recordReadCounts(readSpy, root.ledger);
    expect(counts.size).toBe(0);
    expect(model.decisions).toEqual(records!.Decision);
    expect(model.facts.get("SF-kv-no-atomic")).toBeDefined();
  });

  it("check and check --full read each ledger record file exactly once", async () => {
    const rev = await sb.run(["review", PROPOSAL, "--json"]);
    expect(rev.exit).not.toBe(2);
    const root = await paths.resolveStateRoot({ repo: sb.repo });
    const ledger = await openLedger(root);
    const decisions = await ledger.list("Decision");
    expect(decisions.length).toBeGreaterThan(0);

    // 1. Plain `check --json`
    const spyCheck = vi.spyOn(paths, "readFileCapped");
    const c1 = makeCtx(sb.repo);
    await check(["--json"], c1.ctx);
    const checkCounts = recordReadCounts(spyCheck, root.ledger);
    expect(checkCounts.size).toBeGreaterThan(0);
    for (const [file, count] of checkCounts) {
      expect(count, `check read ${file} ${count} times`).toBe(1);
    }

    // 2. `check --full --json`
    spyCheck.mockClear();
    const c2 = makeCtx(sb.repo);
    await check(["--full", "--json"], c2.ctx);
    const fullCounts = recordReadCounts(spyCheck, root.ledger);
    expect(fullCounts.size).toBeGreaterThan(0);
    for (const [file, count] of fullCounts) {
      expect(count, `check --full read ${file} ${count} times`).toBe(1);
    }
  });

  it("report and review --adr reuse preloaded records without calling ledger.list()", async () => {
    const rev = await sb.run(["review", PROPOSAL, "--json"]);
    expect(rev.exit).not.toBe(2);
    const root = await paths.resolveStateRoot({ repo: sb.repo });
    const ledger = await openLedger(root);
    const decisions = await ledger.list("Decision");
    expect(decisions.length).toBeGreaterThan(0);
    const decId = decisions[0]!.id;
    const decFile = join(root.ledger, "decisions", `${decId}.json`);
    // Also seed a ledger SourceFact so we verify non-target ledger records are read only once.
    const factFixture = JSON.parse(await readFile(new URL("../../fixtures/schema/SourceFact.json", import.meta.url), "utf8"));
    const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...factContent } = factFixture;
    await ledger.write("SourceFact", factContent, { expectRevision: null, actor: "flareplan", now: "2026-12-06T12:00:00.000Z" });
    const factFile = join(root.ledger, "facts", `${factContent.id}.json`);

    // 1. `report --json`
    const readSpy = vi.spyOn(paths, "readFileCapped");
    const rCtx = makeCtx(sb.repo);
    await report(["--json"], rCtx.ctx);
    const reportCounts = recordReadCounts(readSpy, root.ledger);
    expect(reportCounts.get(decFile)).toBe(1);
    expect(reportCounts.get(factFile)).toBe(1);

    // 2. `review --adr DEC-... --json`
    readSpy.mockClear();
    const aCtx = makeCtx(sb.repo);
    const exit = await review(["--adr", decId, "--json"], aCtx.ctx);
    expect(exit).toBe(0);
    const adrCounts = recordReadCounts(readSpy, root.ledger);
    // Facts are read once in verifyAndLoad() and never re-read via ledger.list().
    expect(adrCounts.get(factFile)).toBe(1);
    // Target decision is read once in verifyAndLoad() and once by writeAdr's strictRevision guard (not a third time by list()).
    expect(adrCounts.get(decFile)).toBe(2);
  });

  it("preserves non-fatal out_of_band_edit in check/report while rejecting it in review --adr", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    const root = await paths.resolveStateRoot({ repo: sb.repo });
    const decisions = await (await openLedger(root)).list("Decision");
    const decId = decisions[0]!.id;
    const decFile = join(root.ledger, "decisions", `${decId}.json`);
    const parsed = JSON.parse(await readFile(decFile, "utf8")) as Record<string, unknown>;
    await writeFile(decFile, `${JSON.stringify({ ...parsed, hand_edit: true }, null, 2)}\n`);

    const readSpy = vi.spyOn(paths, "readFileCapped");
    const cCtx = makeCtx(sb.repo);
    const checkExit = await check(["--allow-needs", "--json"], cCtx.ctx);
    expect(checkExit).toBe(1);
    const checkEnv = JSON.parse(cCtx.output());
    expect(checkEnv.summary).not.toContain("ledger unreadable");
    expect(checkEnv.results.some((r: { rule?: string }) => r.rule === "ledger.out_of_band_edit")).toBe(true);
    expect(recordReadCounts(readSpy, root.ledger).get(decFile)).toBe(1);

    const aCtx = makeCtx(sb.repo);
    const adrExit = await review(["--adr", decId, "--json"], aCtx.ctx);
    expect(adrExit).toBe(2);
    expect(JSON.parse(aCtx.output()).errors[0]?.got).toBe("out_of_band_edit");
  });
});
