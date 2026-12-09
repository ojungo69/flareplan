import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import type { CheckResult, Decision } from "../../src/core/schema/records.ts";
import { matchesCodeGlob, normalizeCodePath } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { obligationKey } from "../../src/rules/templates.ts";
import { heuristicModel, withProof } from "../rules/heuristic-model.ts";
import { NOW, run, type Sandbox, sandbox, writeUserConfig } from "./helpers-15b.ts";

vi.setConfig({ testTimeout: 30_000 });

const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
const PROPOSAL_KEY = "booking-write-path-r37";
const PROPOSAL = `.flareplan/inputs/proposals/${PROPOSAL_KEY}.json`;
const T2 = "2026-12-09T11:30:00.000Z";

const BOOKING_CODE = [
  "export async function claimSlot(env: { DB: D1Database }, slot: string, user: string): Promise<boolean> {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row && row.booked_by !== null) return false;",
  '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
  "  return true;",
  "}",
  "",
].join("\n");

describe("Codex round-37 protocol findings", () => {
  describe("R37-3 normalizes registered file paths when evaluating code_changed watches", () => {
    let s: Sandbox;

    beforeEach(async () => {
      s = await sandbox("booking-kv");
    });

    afterEach(async () => {
      await s.cleanup();
    });

    it("normalizes relative file paths in normalizeCodePath and matchesCodeGlob", () => {
      expect(normalizeCodePath("./test/worker.test.ts")).toBe("test/worker.test.ts");
      expect(matchesCodeGlob("./test/worker.test.ts", "./test/worker.test.ts")).toBe(true);
      expect(matchesCodeGlob("./test/worker.test.ts", "test/worker.test.ts")).toBe(true);
      expect(matchesCodeGlob("./test/worker.test.ts", "test/*.test.ts")).toBe(true);
      expect(matchesCodeGlob("../outside.ts", "outside.ts")).toBe(false);
    });

    it("tracks edits and deletions for ./test/worker.test.ts across same-form and normalized watches", async () => {
      const testFile = "./test/worker.test.ts";
      await writeFile(
        join(s.repo, "wrangler.jsonc"),
        JSON.stringify({
          name: "watch-dot-slash",
          main: "src/index.ts",
          compatibility_date: "2026-11-01",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
      );
      await writeFile(
        join(s.repo, "src/index.ts"),
        [
          'import { claimSlot } from "./booking";',
          "export default {",
          "  async fetch(_req: Request, env: { DB: D1Database }) {",
          '    return new Response(String(await claimSlot(env, "s1", "u1")));',
          "  },",
          "};",
        ].join("\n"),
      );
      await writeFile(join(s.repo, "src/booking.ts"), BOOKING_CODE);
      const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
      await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
      await writeUserConfig(s);
      await mkdir(join(s.repo, dirname(testFile)), { recursive: true });
      await writeFile(join(s.repo, testFile), 'import { it } from "vitest";\nit("one winner", () => {});\n');

      const root = await s.root();
      await newProposal(root, "REQ-no-double-booking", PROPOSAL_KEY, NOW);
      await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
      await writeFile(
        join(s.repo, PROPOSAL),
        JSON.stringify({
          proposal_version: 1,
          decision: { key: PROPOSAL_KEY, existing: null },
          title: "Booking write path",
          requirements: ["REQ-no-double-booking"],
          context: "Slots are claimed with a D1 SELECT, then an UPDATE.",
          drivers: ["no double booking"],
          candidates: [
            {
              key: "status-quo",
              kind: "status-quo",
              title: "Keep the KV get then put",
              products: ["kv"],
              claims: [{ about: "REQ-no-double-booking", verdict: "contradicts", text: "KV has no atomic read-modify-write.", evidence: [{ fact: "SF-kv-no-atomic" }] }],
            },
            {
              key: "d1-conditional-update",
              kind: "minimal-change",
              title: "Keep the SELECT then UPDATE, proven by a concurrency test",
              products: ["d1"],
              claims: [{ about: "REQ-no-double-booking", verdict: "supports", text: "The concurrency test shows one winner.", evidence: [{ code: SUBJECT }, { fact: "SF-d1-conditional-update" }] }],
              obligations: [
                {
                  key: obligationKey("concurrent-claims", SUBJECT),
                  level: 1,
                  statement: "20 concurrent claims for one slot: exactly one wins",
                  test: { runner: "vitest", file: testFile },
                  negative_control: { env: { BOOKING_IMPL: "unconditional" }, expect: "fail" },
                },
              ],
            },
          ],
          selected: "d1-conditional-update",
          not_selected: [
            {
              candidate: "status-quo",
              state: "rejected",
              reason: "Revisit when the test changes.",
              reconsider_when: [
                { code_changed: "./test/worker.test.ts" },
                { code_changed: "test/worker.test.ts" },
                { code_changed: "test/*.test.ts" },
              ],
            },
          ],
        }),
      );

      const rev = await run(s, ["review", PROPOSAL]);
      expect(rev.env.errors).toEqual([]);
      const dec = (await openLedger(root).then((l) => l.list("Decision")))[0]!;

      const explainUnchanged = await run(s, ["explain", dec.id], undefined, T2);
      expect((explainUnchanged.env.results[0] as { reconsider_when: unknown[] }).reconsider_when).toEqual([
        expect.objectContaining({ predicate: { code_changed: "./test/worker.test.ts" }, status: "not_fired" }),
        expect.objectContaining({ predicate: { code_changed: "test/worker.test.ts" }, status: "not_fired" }),
        expect.objectContaining({ predicate: { code_changed: "test/*.test.ts" }, status: "not_evaluated" }),
      ]);

      await writeFile(join(s.repo, testFile), 'import { it } from "vitest";\nit("one winner edited", () => {});\n');

      const explainEdited = await run(s, ["explain", dec.id], undefined, T2);
      expect((explainEdited.env.results[0] as { reconsider_when: unknown[] }).reconsider_when).toEqual([
        expect.objectContaining({ predicate: { code_changed: "./test/worker.test.ts" }, status: "fired" }),
        expect.objectContaining({ predicate: { code_changed: "test/worker.test.ts" }, status: "fired" }),
        expect.objectContaining({ predicate: { code_changed: "test/*.test.ts" }, status: "fired" }),
      ]);

      const mEdited = await loadModel(root, { now: T2 });
      const impactsEdited = await computeImpacts(root, mEdited, T2);
      const dotSlashImpact = impactsEdited.find((imp) => "code_changed" in imp.trigger && imp.trigger.code_changed === "./test/worker.test.ts");
      expect(dotSlashImpact).toBeDefined();
      expect(dotSlashImpact!.notify).toBe(true);
      expect(dotSlashImpact!.before).not.toBe(dotSlashImpact!.after);
      const plainImpact = impactsEdited.find((imp) => "code_changed" in imp.trigger && imp.trigger.code_changed === "test/worker.test.ts");
      expect(plainImpact?.notify).toBe(true);
      const globImpact = impactsEdited.find((imp) => "code_changed" in imp.trigger && imp.trigger.code_changed === "test/*.test.ts");
      expect(globImpact?.notify).toBe(true);

      // Pure unit check on explainDecision with scanned vs unscanned files map normalization.
      const scannedModel = {
        ...mEdited,
        code: {
          ...mEdited.code,
          files: [...mEdited.code.files, { path: "test/worker.test.ts", digest: digestText("edited in scan") }],
        },
      };
      const exDirect = explainDecision(dec, scannedModel, { files: new Map(scannedModel.code.files.map((f) => [f.path, f.digest])) });
      expect(exDirect.reconsider_when).toEqual(
        expect.arrayContaining([expect.objectContaining({ predicate: { code_changed: "./test/worker.test.ts" }, status: "fired" })]),
      );

      await rm(join(s.repo, testFile));
      const explainDeleted = await run(s, ["explain", dec.id], undefined, T2);
      expect((explainDeleted.env.results[0] as { reconsider_when: unknown[] }).reconsider_when).toEqual([
        expect.objectContaining({ predicate: { code_changed: "./test/worker.test.ts" }, status: "fired" }),
        expect.objectContaining({ predicate: { code_changed: "test/worker.test.ts" }, status: "fired" }),
        expect.objectContaining({ predicate: { code_changed: "test/*.test.ts" }, status: "fired" }),
      ]);
    });
  });

  describe("R37-4 does not label an inconclusive/zero-test run as passed when the decision is stale", () => {
    const Q = "queue.consumer:src/index.ts#queue";
    const D1 = "d1.check-then-act:src/booking.ts#reserve";

    function runOne(model: ReturnType<typeof heuristicModel>, rule: typeof queuesIdempotency | typeof d1CheckThenAct): CheckResult {
      const [r] = rule.evaluate(model);
      return r!;
    }

    it("uses inconclusive wording instead of 'A test passed' for stale open/failed runs with tests_counted: 0", () => {
      const mQueue = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q });
      const dQ = mQueue.decisions[0]!;
      const oQ = dQ.obligations[0]!;
      const editedTests = new Map(mQueue.obligationTests);
      editedTests.set(oQ.test.file, digestText("edited test"));

      const openZeroModel = {
        ...mQueue,
        obligationTests: editedTests,
        decisions: [
          {
            ...dQ,
            obligations: [
              {
                ...oQ,
                status: "open" as const,
                strength: "none" as const,
                last_run: { ...oQ.last_run!, exit_code: 0, tests_counted: 0, negative_control: "not_run" as const },
              },
            ],
          },
        ] as Decision[],
      };
      const openZeroRes = runOne(openZeroModel, queuesIdempotency);
      expect(openZeroRes).toMatchObject({
        status: "unknown",
        freshness: "stale",
        actions: [{ kind: "resolve_conflict", why: { template: "obligation_stale_decision" } }],
      });
      expect(openZeroRes.message).not.toContain("A test passed");
      expect(openZeroRes.message).not.toContain("passed");
      expect(openZeroRes.message).toContain("did not establish a verdict");

      const mD1 = withProof(heuristicModel("d1-race-linked"), { kind: "concurrent-claims", subject: D1 });
      const dD1 = mD1.decisions[0]!;
      const oD1 = dD1.obligations[0]!;
      const editedD1Tests = new Map(mD1.obligationTests);
      editedD1Tests.set(oD1.test.file, digestText("edited d1 test"));

      const failedZeroModel = {
        ...mD1,
        obligationTests: editedD1Tests,
        decisions: [
          {
            ...dD1,
            obligations: [
              {
                ...oD1,
                status: "failed" as const,
                strength: "none" as const,
                last_run: { ...oD1.last_run!, exit_code: 1, tests_counted: 0, negative_control: "not_run" as const },
              },
            ],
          },
        ] as Decision[],
      };
      const failedZeroRes = runOne(failedZeroModel, d1CheckThenAct);
      expect(failedZeroRes).toMatchObject({ status: "fail", freshness: "stale" });
      expect(failedZeroRes.message).not.toContain("A test passed");
      expect(failedZeroRes.message).toContain("did not establish a verdict");
    });

    it("positive control: preserves 'A test passed' wording when open obligation recorded exit_code: 0 and tests_counted >= 1", () => {
      const mQueue = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q });
      const dQ = mQueue.decisions[0]!;
      const oQ = dQ.obligations[0]!;
      const code = {
        ...mQueue.code,
        files: mQueue.code.files.map((f) => (f.path === "src/index.ts" ? { ...f, digest: digestText("edited consumer") } : f)),
      };
      const openPassedModel = {
        ...mQueue,
        code,
        decisions: [
          {
            ...dQ,
            obligations: [
              {
                ...oQ,
                status: "open" as const,
                strength: "none" as const,
                last_run: { ...oQ.last_run!, exit_code: 0, tests_counted: 1, negative_control: "failed_as_expected" as const },
              },
            ],
          },
        ] as Decision[],
      };
      const res = runOne(openPassedModel, queuesIdempotency);
      expect(res.message).toContain(
        "A test passed, but the decision cites an earlier version of the code, so re-review is required before it can count as proof.",
      );
    });
  });
});
