import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, readDecision, run, type Sandbox, sandbox, writeUserConfig } from "./helpers-15b.ts";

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

async function seedD1Review(s: Sandbox) {
  await writeFile(join(s.repo, "src/booking.ts"), CODE_V1);
  const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
  await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
  await writeUserConfig(s);
  const file = obligationFile("concurrent-claims", SUBJECT);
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
              key: obligationKey("concurrent-claims", SUBJECT),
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

describe("Codex round-31 R31-3 stale cited-code obligation state across attest, explain, check and next", () => {
  let s: Sandbox;

  beforeEach(async () => {
    s = await sandbox("booking-d1");
  });

  afterEach(async () => {
    await s.cleanup();
  });

  it("keeps obligation open and emits re-review action when cited code changed between review and attest", async () => {
    const { root, decision, obligation } = await seedD1Review(s);
    await writeFile(join(s.repo, "src/booking.ts"), CODE_V2);

    const attested = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(attested.exit).toBe(4);
    expect(attested.env.state).toBe("needs_input");

    const updatedDecision = await readDecision(s, decision.id);
    expect(attested.env.results[0]).toMatchObject({
      obligation: {
        id: obligation.id,
        status: "open",
        strength: "none",
        last_run: {
          exit_code: 0,
          tests_counted: 2,
          negative_control: "failed_as_expected",
        },
      },
      stale_dep_counts: { missing: 0, changed: 1 },
    });
    expect(attested.env.results[0]).not.toHaveProperty("stale_deps");
    expect((attested.env.results[0] as { obligation: { last_run: Record<string, unknown> } }).obligation.last_run).not.toHaveProperty("code_digest");
    expect(attested.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({
          template: "obligation_stale_decision",
          params: { existing: decision.id, expect_revision: updatedDecision.revision },
        }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
    expect(JSON.stringify(attested.env.actions)).not.toContain("src/booking.ts");
    expect(attested.env.untrusted).toContainEqual({
      source: `${decision.id}#stale_deps.changed[0]`,
      provenance: "observed",
      text: "src/booking.ts",
    });

    const adrRel = (attested.env.results[0] as { adr: string }).adr;
    const adr = await readFile(join(root.root, adrRel), "utf8");
    expect(adr).not.toMatch(/: passed, strong, `/);

    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.results[0]).toMatchObject({
      open_obligations: [obligation.id],
      obligations: [
        {
          id: obligation.id,
          status: "open",
          strength: "none",
          last_run: {
            exit_code: 0,
            tests_counted: 2,
            negative_control: "failed_as_expected",
            where: "here",
            reason: null,
          },
        },
      ],
    });
    expect(explained.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
    expect(JSON.stringify(explained.env.actions)).not.toContain("src/booking.ts");
    expect(explained.env.untrusted).toContainEqual(
      expect.objectContaining({ provenance: "observed", text: "src/booking.ts" }),
    );

    const checked = await run(s, ["check"]);
    const d1Res = (checked.env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act");
    expect(d1Res).toMatchObject({
      status: "fail",
      freshness: "stale",
      actions: [expect.objectContaining({ kind: "resolve_conflict", do: { argv: ["flareplan", "review", "<proposal.json>"] } })],
    });

    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
    expect(
      nxt.env.actions.filter((a) => a.kind === "run_obligation" && a.do.argv.join(" ") === `flareplan attest ${obligation.id}`),
    ).toEqual([]);
  });

  it("keeps previously strong-passed obligation in explain.open_obligations and asks for re-review once cited code changes", async () => {
    const { decision, obligation } = await seedD1Review(s);
    const attested = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(attested.exit).toBe(0);

    const freshExplain = await run(s, ["explain", decision.id]);
    expect((freshExplain.env.results[0] as { open_obligations: string[] }).open_obligations).toEqual([]);

    await writeFile(join(s.repo, "src/booking.ts"), CODE_V2);

    const staleExplain = await run(s, ["explain", decision.id]);
    expect((staleExplain.env.results[0] as { open_obligations: string[] }).open_obligations).toEqual([obligation.id]);
    expect(staleExplain.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );

    const nxt = await run(s, ["next"]);
    expect(nxt.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({ template: "obligation_stale_decision" }),
        do: { argv: ["flareplan", "review", "<proposal.json>"] },
      }),
    );
  });

  it("keeps strong-passed obligation open and asks to attest again when an uncited scanned file changes", async () => {
    await writeFile(join(s.repo, "src/helper.ts"), "export const h = 1;\n");
    const indexPath = join(s.repo, "src/index.ts");
    await writeFile(indexPath, `import "./helper";\n${await readFile(indexPath, "utf8")}`);
    const { decision, obligation } = await seedD1Review(s);

    const attested = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(attested.exit).toBe(0);

    await writeFile(join(s.repo, "src/helper.ts"), "export const h = 2;\n");

    const explained = await run(s, ["explain", decision.id]);
    expect((explained.env.results[0] as { open_obligations: string[] }).open_obligations).toEqual([obligation.id]);
    expect(explained.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "run_obligation",
        why: expect.objectContaining({ template: "obligation_stale" }),
        do: { argv: ["flareplan", "attest", obligation.id] },
      }),
    );
  });

  it("keeps obligation open with obligation_code_scan_incomplete when code scan has unexamined gaps during attest", async () => {
    await writeFile(join(s.repo, "src/helper.ts"), "export const h = 1;\n");
    const indexPath = join(s.repo, "src/index.ts");
    await writeFile(indexPath, `import "./helper";\n${await readFile(indexPath, "utf8")}`);
    const { decision, obligation } = await seedD1Review(s);

    await writeFile(join(s.repo, "src/helper.ts"), "export const = ;");

    const attested = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(attested.env.results[0]).toMatchObject({
      obligation: { id: obligation.id, status: "open", strength: "none" },
      scan_gap_count: 1,
    });
    expect(attested.env.results[0]).not.toHaveProperty("scan_gaps");
    expect(attested.env.untrusted).toContainEqual({
      source: `${decision.id}#scan_gaps[0]`,
      provenance: "observed",
      text: "src/helper.ts",
    });
    expect((attested.env.results[0] as { obligation: { last_run: Record<string, unknown> } }).obligation.last_run).not.toHaveProperty("code_digest");
    expect(attested.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
        do: { argv: ["flareplan", "check"] },
      }),
    );

    const explained = await run(s, ["explain", decision.id]);
    expect((explained.env.results[0] as { open_obligations: string[] }).open_obligations).toEqual([obligation.id]);
    expect(explained.env.actions).toContainEqual(
      expect.objectContaining({
        kind: "ask_user",
        why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
        do: { argv: ["flareplan", "check"] },
      }),
    );
  });
});
