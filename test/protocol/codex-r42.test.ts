import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "./helpers-15b.ts";

vi.setConfig({ testTimeout: 30_000 });

const T2 = "2026-12-07T10:00:00.000Z";
const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

const OLD_V1 = [
  "export async function claimOld(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");

const ACTIVE_V1 = [
  "export async function claimActive(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");

const OLD_V2 = OLD_V1.replace("  return true;", "  return Boolean(user);");

describe("Codex round-42 R42-2 stores watch-only preserved digests under file path instead of removed CodeKey", () => {
  let s: Sandbox;

  beforeEach(async () => {
    s = await sandbox("booking-d1");
  });

  afterEach(async () => {
    await s.cleanup();
  });

  it("allows attest after removing a CodeKey during partial scan and restoring the file outside the dependency graph", async () => {
    const oldSubject = "d1.check-then-act:src/old.ts#claimOld";
    const activeSubject = "d1.check-then-act:src/active.ts#claimActive";
    await writeFile(join(s.repo, "src/old.ts"), OLD_V1);
    await writeFile(join(s.repo, "src/active.ts"), ACTIVE_V1);
    const indexPath = join(s.repo, "src/index.ts");
    const baseIndex = await readFile(indexPath, "utf8");
    await writeFile(indexPath, `import "./old";\nimport "./active";\n${baseIndex}`);

    const reqPath = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    await writeFile(reqPath, (await readFile(reqPath, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", activeSubject));
    await writeUserConfig(s);

    const testFile = obligationFile("concurrent-claims", activeSubject);
    await mkdir(join(s.repo, dirname(testFile)), { recursive: true });
    await writeFile(join(s.repo, testFile), 'import { it } from "vitest";\nit("one winner", () => {});\n');

    const makeProposal = (opts: { includeOld: boolean; existing: string | null; expectRevision?: string }) => ({
      proposal_version: 1,
      decision: opts.existing
        ? { key: "booking-write-path", existing: opts.existing, expect_revision: opts.expectRevision }
        : { key: "booking-write-path", existing: null },
      title: "Booking write path",
      requirements: ["REQ-no-double-booking"],
      context: "Slots are claimed with a D1 SELECT, then an UPDATE.",
      drivers: ["no double booking"],
      candidates: [
        {
          key: "status-quo",
          kind: "status-quo",
          title: "Keep the SELECT then UPDATE, proven by a concurrency test",
          products: ["d1"],
          claims: [
            {
              about: "REQ-no-double-booking",
              verdict: "supports",
              text: "The concurrency test shows one winner.",
              evidence: opts.includeOld ? [{ code: oldSubject }, { code: activeSubject }] : [{ code: activeSubject }],
            },
          ],
          obligations: [
            {
              key: obligationKey("concurrent-claims", activeSubject),
              level: 1,
              statement: "20 concurrent claims for one slot: exactly one wins",
              test: { runner: "vitest", file: testFile },
              negative_control: { env: { BOOKING_IMPL: "unconditional" }, expect: "fail" },
            },
          ],
        },
        {
          key: "d1-conditional-update",
          kind: "minimal-change",
          title: "Conditional D1 UPDATE",
          products: ["d1"],
          claims: [
            {
              about: "REQ-no-double-booking",
              verdict: "insufficient",
              text: "Alternative write path not chosen yet.",
              evidence: [{ fact: "SF-d1-conditional-update" }],
            },
          ],
        },
      ],
      selected: "status-quo",
      not_selected: [
        {
          candidate: "d1-conditional-update",
          state: "deferred",
          reason: "Deferred while handler structure settles.",
          reconsider_when: [{ code_changed: "src/*.ts" }],
        },
      ],
    });

    await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
    await writeFile(join(s.repo, PROPOSAL), JSON.stringify(makeProposal({ includeOld: true, existing: null })));
    const rev1Res = await run(s, ["review", PROPOSAL]);
    expect([0, 1, 4]).toContain(rev1Res.exit);
    const root = await s.root();
    const d1 = (await loadModel(root, { now: NOW })).decisions[0]!;

    // Make src/old.ts temporarily unexamined (too_large) while updating to drop `oldSubject` and keep the watch.
    await writeFile(join(s.repo, "src/old.ts"), `// ${"x".repeat(1024 * 1024 + 100)}\n`);
    await writeFile(
      join(s.repo, PROPOSAL),
      JSON.stringify(makeProposal({ includeOld: false, existing: d1.id, expectRevision: d1.revision })),
    );
    const rev2Res = await run(s, ["review", PROPOSAL], undefined, T2);
    expect([0, 1, 4]).toContain(rev2Res.exit);
    const d2 = (await loadModel(root, { now: T2 })).decisions[0]!;
    expect(d2.parent_revision).toBe(d1.revision);
    expect(d2.deps.code[oldSubject]).toBeUndefined();
    expect(d2.deps.code["src/old.ts"]).toBe(digestText(OLD_V1));

    // Restore src/old.ts outside the entrypoint dependency graph (complete scan with 0 gaps).
    await writeFile(join(s.repo, "src/old.ts"), OLD_V1);
    await writeFile(indexPath, `import "./active";\n${baseIndex}`);

    const attested = await run(s, ["attest", d2.obligations[0]!.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }), T2);
    expect(attested.env.errors).toEqual([]);
    expect(attested.exit).toBe(0);
    expect(attested.env.results[0]).toMatchObject({
      obligation: { id: d2.obligations[0]!.id, status: "passed" },
    });

    // Editing src/old.ts on disk must still fire the preserved code_changed watch.
    await writeFile(join(s.repo, "src/old.ts"), OLD_V2);
    const after = await loadModel(root, { now: T2 });
    const latest = after.decisions[0]!;
    expect(explainDecision(latest, after).reconsider_when.find((w) => "code_changed" in w.predicate)?.status).toBe("fired");
    expect(await computeImpacts(root, after, T2)).toContainEqual(
      expect.objectContaining({ trigger: { code_changed: "src/*.ts" }, notify: true }),
    );
  });
});
