import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { CheckResult, Decision } from "../../src/core/schema/records.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

// Honesty rule: every `unknown` carries an Action that actually resolves it. A decision whose claims cite facts but
// not the consumer's code records no digest of the file under test, so findProof calls every run of the matching
// obligation stale (src/rules/heuristic-support.ts:270, recordedFileDigest undefined). The result says a test "passed
// on an earlier version of this code" although no file changed, and its action, done exactly as written (update the
// decision against the current code, then attest again), gives the same result again.

const Q = "queue.consumer:src/index.ts#queue";
const PROPOSAL = ".flareplan/inputs/proposals/notify-once.json";
const FILE = obligationFile("duplicate-delivery", Q);

const proposal = (decision: { key: string; existing: string | null; expect_revision?: string }, citeCode = false) => ({
  proposal_version: 1,
  decision,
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
      // Unless citeCode, the claim cites the documented behaviour only, not the consumer's code key.
      claims: [{ about: "REQ-notify-once", verdict: "supports", text: "Queues deliver at least once; the test covers it.", evidence: [{ fact: "SF-queues-at-least-once" }, ...(citeCode ? [{ code: Q }] : [])] }],
      obligations: [
        {
          key: obligationKey("duplicate-delivery", Q),
          level: 1,
          statement: "a message delivered twice has one effect",
          test: { runner: "vitest", file: FILE },
          negative_control: { env: { NOTIFY_IMPL: "no-dedup" }, expect: "fail" },
        },
      ],
    },
  ],
  selected: "status-quo",
  not_selected: [],
});

async function reviewAndAttest(s: Sandbox, p: unknown): Promise<Decision> {
  await writeFile(join(s.repo, PROPOSAL), JSON.stringify(p));
  const reviewed = await run(s, ["review", PROPOSAL]);
  expect(reviewed.env.errors).toEqual([]);
  const [d] = (await loadModel(await s.root(), { now: NOW })).decisions;
  const attested = await run(s, ["attest", d!.obligations[0]!.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
  // Control: a strong pass on the code as it is now, with no stale cited dependency or scan gap reported by attest.
  expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong", last_run: { negative_control: "failed_as_expected" } } });
  expect(attested.env.actions).toEqual([]);
  return (await loadModel(await s.root(), { now: NOW })).decisions[0]!;
}

const idempotency = async (s: Sandbox) => ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "queues.idempotency" && r.subject === Q)!;

it("a strong run on unchanged code is not called stale, and following the rereview action resolves it", async () => {
  const s = await sandbox("notify-queue");
  try {
    await writeUserConfig(s);
    await mkdir(join(s.repo, dirname(FILE)), { recursive: true });
    await writeFile(join(s.repo, FILE), 'import { it } from "vitest";\nit("one effect", () => {});\n');
    await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
    const d1 = await reviewAndAttest(s, proposal({ key: "notify-once", existing: null }));
    const first = await idempotency(s);
    // Control: the rule reports on the consumer (its status is what the assertions below judge, so it is not pinned here).
    expect(first?.rule).toBe("queues.idempotency");
    const firstAction = first.actions.find((a) => a.why.template === "obligation_stale_decision");

    // Do exactly what the action says: update the decision (existing + expect_revision) against the current code, then
    // attest again. No file has changed at any point.
    const d2 = await reviewAndAttest(s, proposal({ key: "notify-once", existing: d1.id, expect_revision: d1.revision }));
    const second = await idempotency(s);
    const seen = (r: CheckResult) => ({ status: r.status, freshness: r.freshness, actions: r.actions.map((a) => `${a.why.template}: ${a.done_when.replace(/DEC-\S+/g, "DEC")}`) });

    // Control: the same update that also cites the consumer's code key gives a pass on the same kind of run, so the
    // cause is the missing citation, which the action never names.
    await reviewAndAttest(s, proposal({ key: "notify-once", existing: d2.id, expect_revision: d2.revision }, true));
    expect(await idempotency(s)).toMatchObject({ status: "pass", provenance: "tested", freshness: "current" });

    // Defects: nothing changed, yet the result says stale and "on an earlier version of this code"; and the action,
    // once done as written, comes back unchanged, so it never resolves the unknown.
    expect.soft(first.freshness, `freshness of a run on the unchanged code; first result ${JSON.stringify(seen(first))}`).toBe("current");
    expect.soft(first.message, "message").not.toContain("on an earlier version of this code");
    expect.soft(seen(second), "result after doing what the first result's action says").not.toEqual({
      status: "unknown",
      freshness: "stale",
      actions: [`${firstAction?.why.template}: ${firstAction?.done_when.replace(/DEC-\S+/g, "DEC")}`],
    });
  } finally {
    await s.cleanup();
  }
});
