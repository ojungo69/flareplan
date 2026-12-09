import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { NOW, run, type Sandbox, sandbox, writeUserConfig } from "./helpers-15b.ts";

vi.setConfig({ testTimeout: 30_000 });

const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

const CODE_V1 = [
  "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");

const CODE_V2 = CODE_V1.replace("  return true;", "  return Boolean(user);");

async function seedD1Review(
  s: Sandbox,
  opts: { obligationFileOverride?: string; obligationKeyOverride?: string } = {},
) {
  await writeFile(join(s.repo, "src/booking.ts"), CODE_V1);
  const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
  await writeUserConfig(s);
  const file = opts.obligationFileOverride ?? obligationFile("concurrent-claims", SUBJECT);
  await mkdir(join(s.repo, dirname(file)), { recursive: true });
  await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one winner", () => {});\n');
  await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
  await writeFile(
    join(s.repo, PROPOSAL),
    JSON.stringify({
      proposal_version: 1,
      decision: { key: "booking-write-path", existing: null },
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
          claims: [{ about: "REQ-no-double-booking", verdict: "supports", text: "The concurrency test shows one winner.", evidence: [{ code: SUBJECT }] }],
          obligations: [
            {
              key: opts.obligationKeyOverride ?? obligationKey("concurrent-claims", SUBJECT),
              level: 1,
              statement: "20 concurrent claims for one slot: exactly one wins",
              test: { runner: "vitest", file },
              negative_control: { env: { BOOKING_IMPL: "unconditional" }, expect: "fail" },
            },
          ],
        },
      ],
      selected: "status-quo",
      not_selected: [],
    }),
  );
  const reviewed = await run(s, ["review", PROPOSAL]);
  expect([0, 1, 4]).toContain(reviewed.exit);
  const root = await s.root();
  const [decision] = (await loadModel(root, { now: NOW })).decisions;
  return { root, decision: decision!, obligation: decision!.obligations[0]! };
}

describe("Codex round-32 R32-4 blocks pre-attest next recommendations when stale deps, changed tests, or scan gaps exist", () => {
  let s: Sandbox;

  beforeEach(async () => {
    s = await sandbox("booking-d1");
  });

  afterEach(async () => {
    await s.cleanup();
  });

  it("emits obligation_stale_decision and no attest action before first attest when cited code changes", async () => {
    const { decision, obligation } = await seedD1Review(s);
    await writeFile(join(s.repo, "src/booking.ts"), CODE_V2);

    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({
          template: "obligation_stale_decision",
          params: { existing: decision.id, expect_revision: decision.revision },
        }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
    expect(nxt.env.actions.filter((a) => a.kind === "run_obligation" && a.do.argv[2] === obligation.id)).toEqual([]);

    const checked = await run(s, ["check"]);
    const d1Res = (checked.env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act")!;
    expect(d1Res).toMatchObject({
      status: "fail",
      freshness: "stale",
      actions: [
        expect.objectContaining({
          kind: "resolve_conflict",
          why: expect.objectContaining({ template: "obligation_stale_decision" }),
          do: { argv: ["flareplan", "review", "<proposal.json>"] },
        }),
      ],
    });
    expect(d1Res.message).not.toContain("A test passed");

    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
  });

  it("emits obligation_code_scan_incomplete and no attest action before first attest when scan has unexamined inputs", async () => {
    await writeFile(join(s.repo, "src/helper.ts"), "export const h = 1;\n");
    const indexPath = join(s.repo, "src/index.ts");
    await writeFile(indexPath, `import "./helper";\n${await readFile(indexPath, "utf8")}`);
    const { decision, obligation } = await seedD1Review(s);

    await writeFile(join(s.repo, "src/helper.ts"), "export const = ;");

    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        actor: "user",
        blocking: [decision.id],
        why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
        do: { argv: ["flareplan", "check"] },
      }),
    );
    expect(nxt.env.actions.filter((a) => a.kind === "run_obligation" && a.do.argv[2] === obligation.id)).toEqual([]);

    const checked = await run(s, ["check"]);
    const d1Res = (checked.env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act")!;
    expect(d1Res.actions).toEqual([
      expect.objectContaining({
        kind: "ask_user",
        why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
      }),
    ]);

    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
        do: { argv: ["flareplan", "check"] },
      }),
    );
  });

  it("emits obligation_stale_decision and no attest action before first attest when registered test file changes", async () => {
    const { decision, obligation } = await seedD1Review(s);
    await writeFile(join(s.repo, obligation.test.file), 'import { it } from "vitest";\nit("edited before attest", () => {});\n');

    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
    expect(nxt.env.actions.filter((a) => a.kind === "run_obligation" && a.do.argv[2] === obligation.id)).toEqual([]);

    const checked = await run(s, ["check"]);
    const d1Res = (checked.env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act")!;
    expect(d1Res).toMatchObject({
      status: "fail",
      freshness: "stale",
      actions: [expect.objectContaining({ kind: "resolve_conflict", why: expect.objectContaining({ template: "obligation_stale_decision" }) })],
    });
    expect(d1Res.message).not.toContain("A test passed");

    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
      }),
    );
  });

  it("handles unrun custom obligation not matched by heuristic rules and emits blocking guidance directly in next", async () => {
    const { obligation } = await seedD1Review(s, {
      obligationFileOverride: "flareplan-tests/custom-unmatched.test.ts",
      obligationKeyOverride: "custom-unmatched-check",
    });

    // Positive control right after review: clean state still asks to attest.
    const cleanNext = await run(s, ["next"]);
    expect(cleanNext.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "run_obligation",
        why: expect.objectContaining({ template: "obligation_not_run" }),
        do: { argv: ["flareplan", "attest", obligation.id] },
      }),
    );

    // Modify cited code before first attest: next must switch to re-review and drop attest.
    await writeFile(join(s.repo, "src/booking.ts"), CODE_V2);
    const staleNext = await run(s, ["next"]);
    expect(staleNext.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
      }),
    );
    expect(staleNext.env.actions.filter((a) => a.kind === "run_obligation" && a.do.argv[2] === obligation.id)).toEqual([]);
  });

  it("positive control: recommends attest right after clean review before any drift", async () => {
    const { obligation } = await seedD1Review(s);
    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "run_obligation",
        why: expect.objectContaining({ template: "obligation_not_run" }),
        do: { argv: ["flareplan", "attest", obligation.id] },
      }),
    );
  });
});
