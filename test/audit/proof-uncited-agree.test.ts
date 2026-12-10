import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { Action } from "../../src/core/schema/actions.ts";
import type { ChangeImpact, CheckResult, Decision } from "../../src/core/schema/records.ts";
import { nextActions } from "../../src/protocol/next.ts";
import type { ReportDocument } from "../../src/report/report.ts";
import { obligationCurrent } from "../../src/rules/heuristic-support.ts";
import { kvAtomicRequirement } from "../../src/rules/kv-atomic-requirement.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";
import { heuristicModel, withProof } from "../rules/heuristic-model.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 600_000 });

// Honesty rules: every `unknown` carries an Action that resolves it; status and freshness are separate axes. A strong
// pass of a decision whose claims do not cite the tested code is `uncited` for the rule (heuristic-support findProof):
// unknown, nothing changed, and only a review that cites the code clears it. The report, the ADR, change impacts, next
// and explain judge the same pass with obligationCurrent, so they must say the same: not a current proof, not stale,
// and never an attest, which cannot clear it.

const Q = "queue.consumer:src/index.ts#queue";
const PROPOSAL = ".flareplan/inputs/proposals/notify-once.json";
const FILE = obligationFile("duplicate-delivery", Q);
const LATER = "2026-12-08T12:00:00.000Z";

const proposal = (decision: { key: string; existing: string | null; expect_revision?: string }, citeCode: boolean) => ({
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
    { key: "dedup-table", kind: "minimal-change", title: "Record a dedup key in D1 first", products: ["d1"], claims: [] },
  ],
  selected: "status-quo",
  not_selected: [{ candidate: "dedup-table", state: "deferred", reason: "Not needed while the test shows one effect.", reconsider_when: [{ after: "2026-12-07" }] }],
});

async function reviewAndAttest(s: Sandbox, p: unknown): Promise<Decision> {
  await writeFile(join(s.repo, PROPOSAL), JSON.stringify(p));
  expect((await run(s, ["review", PROPOSAL])).env.errors).toEqual([]);
  const [d] = (await loadModel(await s.root(), { now: NOW })).decisions;
  const attested = await run(s, ["attest", d!.obligations[0]!.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
  expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong" } });
  return (await loadModel(await s.root(), { now: NOW })).decisions[0]!;
}

/** What each view says about the decision's one obligation. */
async function views(s: Sandbox, d: Decision) {
  const o = d.obligations[0]!;
  const about = (actions: readonly Action[]) => ({
    attest: actions.filter((a) => a.do.argv[1] === "attest" && a.do.argv[2] === o.id).length,
    cite: actions.filter((a) => a.why.template === "obligation_code_uncited").length,
  });
  const rule = ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "queues.idempotency" && r.subject === Q)!;
  const explained = await run(s, ["explain", d.id]);
  const json = ((await run(s, ["report", "--format", "json"])).env.results[0] as { report: { content: ReportDocument } }).report.content;
  const html = ((await run(s, ["report", "--format", "html"])).env.results[0] as { report: { content: string } }).report.content;
  const adr = await run(s, ["review", "--adr", d.id]);
  const { adr: adrPath } = (adr.env.results as { adr?: string }[]).find((x) => x.adr !== undefined)!;
  return {
    rule: { status: rule.status, freshness: rule.freshness, ...about(rule.actions) },
    next: about((await run(s, ["next"])).env.actions),
    explain: { open: (explained.env.results[0] as { open_obligations: string[] }).open_obligations, ...about(explained.env.actions) },
    counts: json.decisions[0]!.obligations,
    html: new RegExp(`<td>${o.id}</td>(?:<td>[^<]*</td>){3}<td>([a-z]*)</td>`).exec(html)?.[1],
    adr: (await readFile(join((await s.root()).root, adrPath!), "utf8")).split("\n").find((l) => l.startsWith(`- ${o.id} `)),
  };
}

it("check, next, explain, the report, the ADR and a change impact agree on a strong pass the decision does not cite", async () => {
  const s = await sandbox("notify-queue");
  try {
    await writeUserConfig(s);
    await mkdir(join(s.repo, dirname(FILE)), { recursive: true });
    await writeFile(join(s.repo, FILE), 'import { it } from "vitest";\nit("one effect", () => {});\n');
    await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
    const d1 = await reviewAndAttest(s, proposal({ key: "notify-once", existing: null }, false));
    const o = d1.obligations[0]!;

    const uncited = await views(s, d1);
    // Control: the rule reads the pass as uncited, unknown but not stale, and asks for a review that cites the code.
    expect(uncited.rule).toEqual({ status: "unknown", freshness: "current", attest: 0, cite: 1 });
    // next and explain ask for the same review, never for an attest that would change nothing.
    expect(uncited.next).toMatchObject({ attest: 0 });
    expect(uncited.next.cite).toBeGreaterThan(0);
    expect(uncited.explain).toEqual({ open: [o.id], attest: 0, cite: 1 });
    // The report and the ADR count it neither as a proof of the current code nor as stale.
    expect(uncited.counts).toMatchObject({ passed: 0, stale: 0, uncited: 1 });
    expect(uncited.html).toBe("uncited");
    expect(uncited.adr).toContain(": passed, strong, uncited, ");
    // A change impact keeps it among the remaining concerns, under the same name.
    const impacts = ((await run(s, ["changes"], undefined, LATER)).env.results as ChangeImpact[]).filter((i) => i.decision === d1.id);
    expect(impacts.length).toBeGreaterThan(0);
    for (const i of impacts) expect(i.remaining_concerns).toContain(`${o.id}: passed, uncited`);

    // Doing what the Action says (cite the code, then attest again) settles it in every view.
    const d2 = await reviewAndAttest(s, proposal({ key: "notify-once", existing: d1.id, expect_revision: d1.revision }, true));
    const cited = await views(s, d2);
    expect(cited.rule).toEqual({ status: "pass", freshness: "current", attest: 0, cite: 0 });
    expect(cited.next).toEqual({ attest: 0, cite: 0 });
    expect(cited.explain).toEqual({ open: [], attest: 0, cite: 0 });
    expect(cited.counts).toMatchObject({ passed: 1, stale: 0, uncited: 0 });
    expect(cited.html).toBe("current");
    expect(cited.adr).toContain(": passed, strong, `");
  } finally {
    await s.cleanup();
  }
});

it("an uncited failed run keeps the rule unknown and still says that the registered test failed", () => {
  const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, status: "failed", recorded: null });
  const [r] = queuesIdempotency.evaluate(m);
  expect(r).toMatchObject({ status: "unknown", provenance: "inferred", freshness: "current" });
  expect(r!.message).toContain("A registered test failed, but the decision's claims do not cite this code");
  expect(r!.actions.map((a) => a.why.template)).toEqual(["obligation_code_uncited"]);
});

it("the rules and next ask for one review per decision, naming each subject the decision leaves uncited", () => {
  const K = "kv.read-then-write:src/booking.ts#claimSlot";
  const a = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, recorded: null });
  const b = withProof(heuristicModel("kv-booking-linked"), { kind: "concurrent-claims", subject: K, recorded: null });
  // One decision with both obligations, over a scan that holds both facts and both requirements.
  const files = [...a.code.files, ...b.code.files.filter((f) => !a.code.files.some((x) => x.path === f.path))];
  const code = { ...a.code, facts: [...a.code.facts, ...b.code.facts], files };
  const d = { ...a.decisions[0]!, obligations: [...a.decisions[0]!.obligations, b.decisions[0]!.obligations[0]!] };
  const m = { ...a, code, decisions: [d], requirements: [...a.requirements, ...b.requirements] };
  expect(d.obligations.map((o) => obligationCurrent(m, d, o))).toMatchObject([{ reason: "uncited", subject: Q }, { reason: "uncited", subject: K }]);
  const cites = (actions: readonly Action[]) => actions.filter((x) => x.why.template === "obligation_code_uncited");
  // Each rule asks for its own subject only.
  const [forQ] = cites(queuesIdempotency.evaluate(m).flatMap((r) => r.actions));
  const [forK] = cites(kvAtomicRequirement.evaluate(m).flatMap((r) => r.actions));
  expect([forQ!.done_when.includes(Q), forQ!.done_when.includes(K), forK!.done_when.includes(K)]).toEqual([true, false, true]);
  // next lists one review of the decision that asks for both, whichever rules asked: none, one of them, or both.
  const q = queuesIdempotency.evaluate(m);
  const k = kvAtomicRequirement.evaluate(m);
  for (const results of [[], q, k, [...q, ...k]]) {
    const asked = cites(nextActions(m, results).agent);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.done_when.split("; ").sort()).toEqual([forK!.done_when, forQ!.done_when].sort());
  }
});

it("asks a decision whose obligations are uncited and changed for the cite, whatever their order", () => {
  const K = "kv.read-then-write:src/booking.ts#claimSlot";
  const a = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, recorded: null });
  const b = withProof(heuristicModel("kv-booking-linked"), { kind: "concurrent-claims", subject: K, recorded: null });
  const files = [...a.code.files, ...b.code.files.filter((f) => !a.code.files.some((x) => x.path === f.path))];
  const code = { ...a.code, facts: [...a.code.facts, ...b.code.facts], files };
  const uncited = a.decisions[0]!.obligations[0]!;
  // The other obligation's registered test changed since the decision recorded it.
  const original = b.decisions[0]!.obligations[0]!;
  const changed = { ...original, test: { ...original.test, file_digest: `sha256:${"9".repeat(64)}` as const } };
  for (const obligations of [[uncited, changed], [changed, uncited]]) {
    const d = { ...a.decisions[0]!, obligations };
    const m = { ...a, code, decisions: [d], requirements: [...a.requirements, ...b.requirements] };
    expect(obligationCurrent(m, d, changed)).toMatchObject({ reason: "test_changed" }); // control
    const templates = nextActions(m, []).agent.map((x) => x.why.template);
    // One review of the decision: the one that cites the code, which also records the current test.
    expect(templates.filter((t) => t === "obligation_code_uncited" || t === "obligation_stale_decision")).toEqual(["obligation_code_uncited"]);
  }
});

it("next asks for the review that cites the code, not for attest, even when no rule result asks for it", () => {
  // The decision records no digest of the consumer's file: the strong pass is uncited.
  const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, recorded: null });
  const [d] = m.decisions;
  const o = d!.obligations[0]!;
  expect(obligationCurrent(m, d!, o)).toEqual({ current: false, reason: "uncited", subject: Q });
  const { agent } = nextActions(m, []);
  expect(agent.filter((a) => a.do.argv[1] === "attest")).toEqual([]);
  expect(agent.filter((a) => a.why.template === "obligation_code_uncited")).toMatchObject([
    { kind: "resolve_conflict", blocking: [d!.id], do: { argv: ["flareplan", "review", "<proposal.json>"] }, why: { params: { existing: d!.id, expect_revision: d!.revision } } },
  ]);
});
