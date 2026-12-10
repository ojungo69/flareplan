import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import type { ReportDocument } from "../../src/report/report.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

// Honesty rules: never report something as passed that was not established; status and freshness are separate axes.
// After the code under test changes, the strong run no longer proves anything about it (check says so), yet the
// report and the ADR FlarePlan writes afterwards still present the obligation as passed and strong.

const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
const CODE = [
  "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");
const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";

/** As test/protocol/attest.test.ts reviewThenAttest: the decision comes from review, the run from attest. */
async function reviewThenAttest(s: Sandbox) {
  await writeFile(join(s.repo, "src/booking.ts"), CODE);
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
  expect(reviewed.env.errors).toEqual([]);
  const [decision] = (await loadModel(await s.root(), { now: NOW })).decisions;
  const attested = await run(s, ["attest", decision!.obligations[0]!.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
  expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong" } });
  return decision!;
}

const byRule = async (s: Sandbox) => ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "d1.check-then-act" && r.subject === SUBJECT);
const jsonReport = async (s: Sandbox) => ((await run(s, ["report", "--format", "json"])).env.results[0] as { report: { content: ReportDocument } }).report.content;
const mdReport = async (s: Sandbox) => ((await run(s, ["report", "--format", "md"])).env.results[0] as { report: { content: string } }).report.content;
const adrText = async (s: Sandbox, id: string) => {
  const r = await run(s, ["review", "--adr", id]);
  expect(r.env.errors).toEqual([]);
  const { adr } = (r.env.results as { adr?: string }[]).find((x) => x.adr !== undefined)!;
  return readFile(join((await s.root()).root, adr!), "utf8");
};
/** The ADR's line for the obligation (Confirmation > Proof obligations) and its Confirmation row for the rule. */
const adrLines = async (s: Sandbox, d: { id: string; obligations: { id: string }[] }) => {
  const lines = (await adrText(s, d.id)).split("\n");
  return { obligation: lines.find((l) => l.startsWith(`- ${d.obligations[0]!.id} `))!, confirmation: lines.find((l) => l.startsWith("| d1.check-then-act |"))! };
};

it("report and ADR do not present a strong run as passed once the code under test has changed", async () => {
  const s = await sandbox("booking-d1");
  try {
    const d = await reviewThenAttest(s);
    // Baseline: while the run is current, check passes and the report and ADR say passed, strong.
    expect(await byRule(s)).toMatchObject({ status: "pass", provenance: "tested", freshness: "current" });
    expect((await jsonReport(s)).decisions[0]!.obligations).toMatchObject({ passed: 1 });
    expect((await adrLines(s, d)).obligation).toMatch(/: passed, strong, `/);

    // The code under test changes after the run.
    await appendFile(join(s.repo, "src/booking.ts"), "export const SLOT_MINUTES = 15;\n");
    // Control: FlarePlan knows the run no longer proves anything about this code.
    expect(await byRule(s)).toMatchObject({ status: "fail", provenance: "inferred", freshness: "stale" });

    // Defect (src/report/report.ts:46-50 countObligations): the report still counts it as a pass, with nothing that
    // says it is no longer current. Either honest form satisfies this: not counted under passed, or marked stale.
    const notCurrentPass = (o: Record<string, number>) => o.passed === 0 || (o.stale ?? 0) >= 1;
    const counts = (await jsonReport(s)).decisions[0]!.obligations;
    expect.soft(notCurrentPass(counts), `JSON report: decisions[0].obligations ${JSON.stringify(counts)} counts it as passed, not stale`).toBe(true);
    const mdLine = (await mdReport(s)).split("\n").find((l) => l.startsWith("- Proof obligations:"));
    // As notCurrentPass: the line always names "stale", so only a count of at least one says it.
    expect.soft(mdLine, "Markdown report: obligations line").toMatch(/passed 0\b|stale [1-9]/);
    // Defect (src/report/madr.ts:205): the ADR written now, next to a stale Confirmation row, says passed, strong.
    const adr = await adrLines(s, d);
    expect(adr.confirmation).toMatch(/\| fail \| stale \|/); // control: the same ADR's Confirmation row is stale
    expect.soft(!/: passed, strong,/.test(adr.obligation) || /stale/.test(adr.obligation), `ADR obligation line: ${adr.obligation}`).toBe(true);
  } finally {
    await s.cleanup();
  }
});
