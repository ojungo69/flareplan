import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { ChangeImpact, CheckResult, Decision } from "../../src/core/schema/records.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

// Honesty rules: never report something as passed or complete that was not established; a heuristic proof counts only
// as a strong, current run. A ChangeImpact lists the decision's "remaining concerns" (spec §6 ChangeImpact: まだ残る懸念).
// src/changes/impact.ts:367 leaves out every obligation whose status is "passed", whatever its strength or freshness,
// so a weak pass (its negative control proved nothing) and a pass the very change made stale read as settled.

const impactsOf = (results: unknown[], decision: string) => results.filter((r): r is ChangeImpact => (r as ChangeImpact).decision === decision);
const listsObligation = (impacts: readonly ChangeImpact[], obligation: string) => impacts.map(() => expect.arrayContaining([expect.stringContaining(obligation)]));

it("the impact of a change to the code under test still lists the obligation whose strong run that change made stale", async () => {
  const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
  const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";
  const s = await sandbox("booking-d1");
  try {
    await writeFile(
      join(s.repo, "src/booking.ts"),
      [
        "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
        '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
        "  if (row && row.booked_by !== null) return false;",
        '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
        "  return true;",
        "}",
        "",
      ].join("\n"),
    );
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
    expect((await run(s, ["review", PROPOSAL])).env.errors).toEqual([]);
    const d: Decision = (await loadModel(await s.root(), { now: NOW })).decisions[0]!;
    const o = d.obligations[0]!;
    const attested = await run(s, ["attest", o.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong" } });
    const byRule = async () => ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act" && r.subject === SUBJECT);
    expect(await byRule()).toMatchObject({ status: "pass", provenance: "tested", freshness: "current" });
    await run(s, ["changes"]); // the baseline of rule statuses

    await appendFile(join(s.repo, "src/booking.ts"), "export const SLOT_MINUTES = 15;\n");
    // Control: the run no longer proves anything about this code, and changes records the impact of the change.
    expect(await byRule()).toMatchObject({ status: "fail", provenance: "inferred", freshness: "stale" });
    const impacts = impactsOf((await run(s, ["changes"])).env.results, d.id);
    expect(impacts.length).toBeGreaterThan(0);
    expect(impacts.map((i) => i.trigger)).toContainEqual({ rule_status_changed: expect.objectContaining({ rule: "d1.check-then-act", from: "pass", to: "fail" }) });

    // Defect: the obligation whose proof this change made stale is not among the remaining concerns.
    expect(impacts.map((i) => i.remaining_concerns)).toEqual(listsObligation(impacts, o.id));
  } finally {
    await s.cleanup();
  }
});

it("an impact lists an obligation whose only run is a weak pass (no negative control) as a remaining concern", async () => {
  const Q = "queue.consumer:src/index.ts#queue";
  const PROPOSAL = ".flareplan/inputs/proposals/notify-once.json";
  const s = await sandbox("notify-queue");
  try {
    await writeUserConfig(s);
    const file = obligationFile("duplicate-delivery", Q);
    await mkdir(join(s.repo, dirname(file)), { recursive: true });
    await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one effect", () => {});\n');
    await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
    await writeFile(
      join(s.repo, PROPOSAL),
      JSON.stringify({
        proposal_version: 1,
        decision: { key: "notify-once", existing: null },
        title: "Notify once",
        requirements: ["REQ-notify-once"],
        context: "The consumer sends one notice per message.",
        drivers: ["one notice per booking"],
        candidates: [
          {
            key: "status-quo",
            kind: "status-quo",
            title: "Keep the consumer, proven by a duplicate-delivery test",
            products: ["queues"],
            claims: [{ about: "REQ-notify-once", verdict: "supports", text: "The test delivers a message twice.", evidence: [{ code: Q }] }],
            obligations: [{ key: obligationKey("duplicate-delivery", Q), level: 1, statement: "a message delivered twice has one effect", test: { runner: "vitest", file } }],
          },
          { key: "dedup-table", kind: "minimal-change", title: "Record a dedup key in D1 first", products: ["d1"], claims: [] },
        ],
        selected: "status-quo",
        not_selected: [{ candidate: "dedup-table", state: "deferred", reason: "Not needed while the test shows one effect.", reconsider_when: [{ after: "2026-12-07" }] }],
      }),
    );
    expect((await run(s, ["review", PROPOSAL])).env.errors).toEqual([]);
    const d: Decision = (await loadModel(await s.root(), { now: NOW })).decisions[0]!;
    const o = d.obligations[0]!;
    const attested = await run(s, ["attest", o.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
    // Control: the run is weak (no negative control ran) and the rule does not count it.
    expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "weak", last_run: { negative_control: "not_run" } } });
    const later = "2026-12-08T12:00:00.000Z";
    const r = ((await run(s, ["check"], undefined, later)).env.results as CheckResult[]).find((x) => x.rule === "queues.idempotency" && x.subject === Q);
    expect(r).toMatchObject({ status: "unknown", provenance: "inferred" });
    const impacts = impactsOf((await run(s, ["changes"], undefined, later)).env.results, d.id);
    expect(impacts.map((i) => i.trigger)).toContainEqual({ after: "2026-12-07" });

    // Defect: the weak, unproven obligation is not among the remaining concerns.
    expect(impacts.map((i) => i.remaining_concerns)).toEqual(listsObligation(impacts, o.id));
  } finally {
    await s.cleanup();
  }
});
