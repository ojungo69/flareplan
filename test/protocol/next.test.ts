import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMANDS } from "../../src/commands/index.ts";
import { makeAction } from "../../src/core/actions.ts";
import { type Action, ActionKind } from "../../src/core/schema/actions.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { ChangeImpact, CheckResult, Decision, Obligation } from "../../src/core/schema/records.ts";
import { countAttempts, nextActions, STUCK_AFTER } from "../../src/protocol/next.ts";
import { unlinkGoneAction } from "../../src/protocol/requirements.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { digestText } from "../../src/core/canonical.ts";
import { heuristicModel, withProof } from "../rules/heuristic-model.ts";
import { fakeRunner, KV_SUBJECT, run, type Sandbox, sandbox, seedDecision, withTty, writeUserConfig } from "./helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const ZERO = `sha256:${"0".repeat(64)}` as const;

function res(over: Partial<CheckResult> & Pick<CheckResult, "status" | "actions">): CheckResult {
  return {
    rule: "test.rule",
    rule_version: 1,
    rule_kind: "deterministic",
    subject: "s",
    freshness: "current",
    provenance: "observed",
    severity: "medium",
    message: "m",
    evidence: [],
    scope: { examined: [], not_examined: [] },
    inputs_digest: ZERO,
    reused: false,
    ...over,
  };
}

/**
 * The verbs each kind of Action sends to across src (spec §13.1: every kind of `next` maps to a CLI verb). The table
 * must name every kind; `flareplan next` below checks the actions it hands out against it.
 */
const VERBS: Record<ActionKind, readonly string[]> = {
  ask_user: ["attest", "check", "cost", "explain", "inspect"],
  fill_requirement: ["next"],
  link_code: ["req"],
  fetch_source: ["discover", "sources"],
  retry_with_quote: ["sources"],
  run_obligation: ["attest", "next"],
  grant_permission: ["inspect"],
  confirm_account: ["check", "inspect"],
  refresh_snapshot: ["inspect"],
  triage_change: ["change"],
  resolve_conflict: ["facts", "review"],
  review_decision: ["decision"],
};

const act = (subject: string, over: Partial<Parameters<typeof makeAction>[1]> = {}): Action =>
  makeAction(subject, { kind: "ask_user", actor: "agent", template: "t", argv: ["check", subject], doneWhen: "done", ...over });

const model = (over: Partial<Model> = {}) => ({ decisions: [], requirements: [], ...over }) as unknown as Model;

function obl(id: string, over: Partial<Obligation> = {}): Obligation {
  return {
    id,
    candidate: "chosen",
    statement: "s",
    level: 1,
    test: { runner: "vitest", file: "t.test.ts", file_digest: ZERO, args: [] },
    negative_control: null,
    status: "open",
    last_run: null,
    strength: "none",
    reviewed_by_human: false,
    ...over,
  };
}

const decision = (id: string, over: Partial<Decision> = {}) =>
  ({ id, status: "proposed", review: "reviewed", selected: "chosen", requirements: ["REQ-a"], obligations: [], ...over }) as Decision;

describe("nextActions ordering and split (spec §13.3)", () => {
  it("ranks decision blockers, then scope tokens, then fails by severity, then stale evidence, then the rest", () => {
    const other = act("other");
    const failLow = act("fail-low");
    const failCritical = act("fail-critical");
    const blocksDecision = act("blocks-decision", { blocking: ["DEC-booking-write-path-1a2b"] });
    const blocksAccount = act("blocks-account", { blocking: ["account"] });
    const stale = act("stale");
    const forUser = act("for-user", { actor: "user" });
    const results = [
      res({ status: "unknown", actions: [other] }),
      res({ status: "fail", severity: "low", actions: [failLow] }),
      res({ status: "fail", severity: "critical", actions: [failCritical] }),
      res({ status: "unknown", actions: [blocksDecision] }),
      res({ status: "unknown", actions: [blocksAccount] }),
      res({ status: "unknown", freshness: "stale", actions: [stale] }),
      res({ status: "unknown", actions: [forUser] }),
    ];
    const plan = nextActions(model(), results);
    expect(plan.agent.map((a) => a.id)).toEqual([blocksDecision, blocksAccount, failCritical, failLow, stale, other].map((a) => a.id));
    expect(plan.waiting_on_user.map((a) => a.id)).toEqual([forUser.id]);
  });

  it("lists an action once, even when several results carry it", () => {
    const a = act("shared");
    expect(nextActions(model(), [res({ status: "unknown", actions: [a] }), res({ status: "fail", actions: [a] })]).agent).toHaveLength(1);
  });

  it("asks to run open, failed and weak obligations of the selected candidate, and to review draft decisions", () => {
    const control = { env: { BOOKING_IMPL: "kv" }, expect: "fail" as const };
    const run = (negative_control: "not_run" | "passed_unexpectedly") => ({ run: ZERO, at: "2026-12-06T12:00:00.000Z", exit_code: 0, tests_counted: 2, output_digest: ZERO, inputs_digest: ZERO, negative_control, local: true });
    const d = decision("DEC-x-0001", {
      review: "draft",
      revision: ZERO,
      obligations: [
        obl("OBL-open-0001"),
        obl("OBL-failed-0001", { status: "failed" }),
        // The control did not run (it crashed or counted no test): running again can still make it strong.
        obl("OBL-weak-0001", { status: "passed", strength: "weak", negative_control: control, last_run: run("not_run") }),
        obl("OBL-strong-0001", { status: "passed", strength: "strong" }),
        obl("OBL-waived-0001", { status: "waived", waived_reason: "covered by the staging soak test" }),
        obl("OBL-other-0001", { candidate: "not-chosen" }),
      ],
    });
    const dead = decision("DEC-y-0001", { status: "superseded", review: "draft", obligations: [obl("OBL-dead-0001")] });
    const plan = nextActions(model({ decisions: [d, dead] }), []);
    expect(plan.agent.map((a) => [a.kind, a.do.argv.slice(1), a.blocking])).toEqual([
      ["run_obligation", ["attest", "OBL-open-0001"], ["DEC-x-0001"]],
      ["run_obligation", ["attest", "OBL-failed-0001"], ["DEC-x-0001"]],
      ["run_obligation", ["attest", "OBL-weak-0001"], ["DEC-x-0001"]],
    ]);
    expect(plan.waiting_on_user).toEqual([expect.objectContaining({ kind: "review_decision", actor: "user", blocking: [], do: { argv: ["flareplan", "decision", "review", "DEC-x-0001"] } })]);
  });

  it("a weak obligation without a control, or whose control passed, goes back to review: attest alone cannot make it strong", () => {
    const control = { env: { BOOKING_IMPL: "kv" }, expect: "fail" as const };
    const passed = { run: ZERO, at: "2026-12-06T12:00:00.000Z", exit_code: 0, tests_counted: 2, output_digest: ZERO, inputs_digest: ZERO, local: true };
    const d = decision("DEC-x-0001", {
      revision: ZERO,
      obligations: [
        obl("OBL-no-control-0001", { status: "passed", strength: "weak", last_run: { ...passed, negative_control: "not_run" } }),
        obl("OBL-control-passed-0001", { status: "passed", strength: "weak", negative_control: control, last_run: { ...passed, negative_control: "passed_unexpectedly" } }),
      ],
    });
    // Even when a rule asks to attest it, the way out is a control that fails.
    const fromRule = act("rule", { kind: "run_obligation", blocking: ["DEC-x-0001"], argv: ["attest", "OBL-no-control-0001"] });
    const plan = nextActions(model({ decisions: [d] }), [res({ status: "unknown", actions: [fromRule] })]);
    expect(plan.agent.map((a) => [a.why.template, a.do.argv.slice(1), a.why.params])).toEqual([
      ["t", ["attest", "OBL-no-control-0001"], {}],
      ["obligation_control_missing", ["review", "<proposal.json>"], { existing: "DEC-x-0001", expect_revision: ZERO }],
      ["obligation_control_passed", ["review", "<proposal.json>"], { existing: "DEC-x-0001", expect_revision: ZERO }],
    ]);
  });

  it("lists the review for a weak pass without a control once, though the rule asks for it too", () => {
    const Q = "queue.consumer:src/index.ts#queue";
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, strength: "weak", negative_control: "not_run" });
    const results = queuesIdempotency.evaluate(m);
    expect(results.flatMap((r) => r.actions.map((a) => a.why.template))).toContain("obligation_control_missing");
    expect(nextActions(m, results).agent.filter((a) => a.why.template === "obligation_control_missing")).toHaveLength(1);
  });

  it("drops every attest action for an obligation a person waived, a rule's included: attest would refuse it", () => {
    const d = decision("DEC-x-0001", { obligations: [obl("OBL-waived-0001", { status: "waived", waived_reason: "covered by the staging soak test" }), obl("OBL-open-0001")] });
    const fromRule = act("rule", { kind: "run_obligation", blocking: ["DEC-x-0001"], argv: ["attest", "OBL-waived-0001"] });
    const plan = nextActions(model({ decisions: [d] }), [res({ status: "unknown", actions: [fromRule] })]);
    expect(plan.agent.map((a) => a.do.argv.slice(1))).toEqual([["attest", "OBL-open-0001"]]);
  });

  it("does not repeat an obligation a rule already asks to attest", () => {
    const d = decision("DEC-x-0001", { obligations: [obl("OBL-open-0001")] });
    const fromRule = act("rule", { kind: "run_obligation", blocking: ["DEC-x-0001"], argv: ["attest", "OBL-open-0001"] });
    const plan = nextActions(model({ decisions: [d] }), [res({ status: "unknown", actions: [fromRule] })]);
    expect(plan.agent.map((a) => a.id)).toEqual([fromRule.id]);
  });

  it("asks to triage open change impacts", () => {
    const imp = { id: "IMP-kv-no-atomic-0001", decision: "DEC-x-0001", triage: "open" } as ChangeImpact;
    const done = { ...imp, id: "IMP-done-0001", triage: "still-valid" } as ChangeImpact;
    const plan = nextActions(model(), [], { impacts: [imp, done] });
    expect(plan.agent).toEqual([
      expect.objectContaining({ kind: "triage_change", blocking: ["IMP-kv-no-atomic-0001", "DEC-x-0001"], options: ["still-valid", "needs-redecision", "dismissed"] }),
    ]);
    expect(plan.agent[0]!.do.argv.slice(1, 4)).toEqual(["change", "triage", "IMP-kv-no-atomic-0001"]);
  });

  it("--for keeps what concerns the requirement, its decisions and their obligations; --limit caps each list", () => {
    const d = decision("DEC-x-0001", { requirements: ["REQ-a"], obligations: [obl("OBL-open-0001"), obl("OBL-two-0001")] });
    const elsewhere = decision("DEC-z-0001", { requirements: ["REQ-b"], obligations: [obl("OBL-z-0001")] });
    const link = act("link", { kind: "link_code", argv: ["req", "link", "REQ-a", "--code", "<code-key>"] });
    const unrelated = act("unrelated");
    const m = model({ decisions: [d, elsewhere] });
    const plan = nextActions(m, [res({ status: "unknown", actions: [link, unrelated] })], { for: "REQ-a" });
    expect(plan.agent.map((a) => a.do.argv[2])).toEqual(["OBL-open-0001", "OBL-two-0001", "link"]);
    expect(nextActions(m, [], { limit: 1 }).agent).toHaveLength(1);
  });
});

describe("nextActions link_code", () => {
  const req = (links?: string[]) => ({ id: "REQ-a", input: { capabilities: ["single-winner"], semantics: {}, ...(links ? { links: { code: links } } : {}) } });
  const code = { facts: [{ kind: "d1.statement", key: "d1.statement:x" }], scope: { not_examined: [] }, config: {} };
  const plan = (r: ReturnType<typeof req>, results: CheckResult[] = []) => nextActions(model({ requirements: [r], code } as unknown as Partial<Model>), results).agent.filter((a) => a.kind === "link_code");

  it("asks an unlinked requirement to link code, listing the candidate keys", () => {
    expect(plan(req())).toMatchObject([{ blocking: ["REQ-a"], options: ["d1.statement:x"] }]);
  });
  it("stops once a key is linked", () => {
    expect(plan(req(["d1.statement:x"]))).toEqual([]);
  });
  it("keeps its own blocking list with the count, and drops a rule's narrower link_code for the same requirement", () => {
    const rule = act("rule-link", { kind: "link_code", argv: ["req", "link", "REQ-a", "--code", "<code-key>"] });
    const other = act("rule-link-b", { kind: "link_code", argv: ["req", "link", "REQ-b", "--code", "<code-key>"] });
    const got = plan(req(), [res({ status: "unknown", actions: [rule, other] })]);
    expect(got.map((a) => a.id)).not.toContain(rule.id);
    expect(got).toContainEqual(expect.objectContaining({ blocking: ["REQ-a"], why: expect.objectContaining({ params: expect.objectContaining({ candidates: 1 }) }) }));
    expect(got.map((a) => a.id)).toContain(other.id);
  });
});

describe("attempts", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  // The state after `attest` ran n times on OBL-a-0001 (n = 0: never).
  const ranTimes = (n: number) => {
    const run = n === 0 ? null : { run: `sha256:${String(n).repeat(64)}`, at: "2026-12-06T12:00:00.000Z", exit_code: 1, tests_counted: 2, output_digest: ZERO, inputs_digest: ZERO, negative_control: "not_run", local: true };
    return model({ decisions: [decision("DEC-x-0001", { obligations: [obl("OBL-a-0001", { status: n === 0 ? "open" : "failed", last_run: run as Obligation["last_run"] })] })] });
  };
  const attestA = act("attest-a", { kind: "run_obligation", argv: ["attest", "OBL-a-0001"] });

  it("counts an attest run that left its action pending, not the times next listed it", async () => {
    const root = await s.root();
    const pending = new Set([attestA.id]);
    const count = async (n: number) => (await countAttempts(root, ranTimes(n), [attestA], pending))[0]!.attempts;
    expect(await count(0)).toBe(0);
    expect(await count(0)).toBe(0);
    expect(await count(1)).toBe(1);
    expect(await count(1)).toBe(1);
    expect(await count(2)).toBe(2);
    // Resolved (no longer pending): it starts over if it ever comes back.
    await countAttempts(root, ranTimes(2), [], new Set());
    expect(await count(3)).toBe(0);
  });

  it("counts a review that re-proposed the decision but left the action pending, never another write to the decision", async () => {
    const root = await s.root();
    const control = act("control", { kind: "resolve_conflict", blocking: ["DEC-x-0001"], argv: ["review", "<proposal.json>"], params: { existing: "DEC-x-0001", expect_revision: ZERO } });
    const pending = new Set([control.id]);
    // Only review writes a decision's inputs; an attest run or a person's review gives it a new revision only.
    const reviewed = (n: number, revision: string = ZERO) => model({ decisions: [decision("DEC-x-0001", { inputs_digest: `sha256:${String(n).repeat(64)}`, revision } as Partial<Decision>)] });
    const count = async (m: Model) => (await countAttempts(root, m, [control], pending))[0]!.attempts;
    expect(await count(reviewed(1))).toBe(0);
    expect(await count(reviewed(1, `sha256:${"a".repeat(64)}`))).toBe(0);
    for (let n = 2; n <= STUCK_AFTER + 1; n++) expect(await count(reviewed(n))).toBe(n - 1);
  });

  it("counts what req and inspect --account leave behind: the requirement and the account snapshot", async () => {
    const root = await s.root();
    const link = act("link", { kind: "link_code", argv: ["req", "link", "REQ-a", "--code", "<code-key>"] });
    const refresh = act("refresh", { kind: "refresh_snapshot", argv: ["inspect", "--account"] });
    const pending = new Set([link.id, refresh.id]);
    const after = (n: number) => model({ requirements: [{ id: "REQ-a", digest: `sha256:${String(n).repeat(64)}`, input: { links: { code: [`k${n}`] } } }], account: { id: `SNAP-example-${n}` } } as unknown as Partial<Model>);
    for (let n = 1; n <= STUCK_AFTER + 1; n++) {
      expect((await countAttempts(root, after(n), [link, refresh], pending)).map((a) => a.attempts)).toEqual([n - 1, n - 1]);
    }
  });

  it("counts a link or unlink attempt only when the links change, not any other edit of the requirement", async () => {
    const root = await s.root();
    const link = act("link", { kind: "link_code", argv: ["req", "link", "REQ-a", "--code", "<code-key>"] });
    const unlink = act("unlink", { kind: "link_code", argv: ["req", "unlink", "REQ-a", "--code", "<code key>"] });
    const pending = new Set([link.id, unlink.id]);
    const after = (n: number) => model({ requirements: [{ id: "REQ-a", digest: `sha256:${String(n).repeat(64)}`, input: { title: `t${n}` } }] } as unknown as Partial<Model>);
    for (let n = 1; n <= STUCK_AFTER + 2; n++) expect((await countAttempts(root, after(n), [link, unlink], pending)).map((a) => a.attempts)).toEqual([0, 0]);
  });

  // Each unlink of a gone key changes the links, and the keys still gone ask a new question: that is progress, not a
  // stalled attempt. An unlink that leaves every gone key linked is one.
  it("does not count an unlink that removed a gone key as an attempt that left the action pending", async () => {
    const root = await s.root();
    const code = { facts: [{ key: "src/a.ts#found" }], scope: { not_examined: [] }, config: {} } as never;
    const req = (links: string[]) => ({ id: "REQ-a", file: "requirements/REQ-a.yaml", digest: `sha256:${"0".repeat(64)}`, input: { links: { code: links } } }) as never;
    const step = async (links: string[]) => {
      const r = req(links);
      const action = unlinkGoneAction(r, code)!;
      return (await countAttempts(root, model({ requirements: [r] } as unknown as Partial<Model>), [action], new Set([action.id])))[0]!.attempts;
    };
    const gone = ["src/b.ts#k1", "src/b.ts#k2", "src/b.ts#k3", "src/b.ts#k4"];
    const counted: number[] = [];
    for (let left = gone.length; left >= 1; left--) counted.push(await step(gone.slice(gone.length - left)));
    expect(counted).toEqual([0, 0, 0, 0]);
    // Control: removing a key the scan still finds leaves every gone key linked, so it counts.
    expect(await step(["src/b.ts#k5", "src/a.ts#found"])).toBe(0);
    expect(await step(["src/b.ts#k5"])).toBe(1);
  });

  it("never counts what FlarePlan cannot see the agent run, nor what waits on the user", async () => {
    const root = await s.root();
    const other = act("other", { kind: "fetch_source", argv: ["sources", "sync"] });
    const forUser = act("for-user", { kind: "review_decision", actor: "user", argv: ["attest", "OBL-a-0001"] });
    const pending = new Set([other.id, forUser.id]);
    for (const n of [0, 1, 2, 3, 4]) {
      expect((await countAttempts(root, ranTimes(n), [other, forUser], pending)).map((a) => a.attempts)).toEqual([0, 0]);
    }
  });

  it("starts over from a torn counter file", async () => {
    const root = await s.root();
    const pending = new Set([attestA.id]);
    await countAttempts(root, ranTimes(1), [attestA], pending);
    await writeFile(join(root.privateDir, "next/attempts.json"), "{ torn");
    expect((await countAttempts(root, ranTimes(2), [attestA], pending))[0]!.attempts).toBe(0);
  });
});

describe("flareplan next", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("returns ranked actions whose verbs are registered; an action is stuck only after attest runs that left it pending", async () => {
    await writeUserConfig(s);
    // The decision records the file as it is, so the failing run below counts for it (a run on other code is stale, and a review clears that).
    const { decision: d, obligation } = await seedDecision(s, { codeDeps: { [KV_SUBJECT]: digestText(await readFile(join(s.repo, "src/booking.ts"), "utf8")) } });
    // Listing an action is not an attempt.
    for (let i = 0; i <= STUCK_AFTER; i++) await run(s, ["next"]);
    let last = await run(s, ["next"]);
    expect(last.env.actions.map((a) => a.attempts)).toEqual(last.env.actions.map(() => 0));
    for (let i = 1; i <= STUCK_AFTER; i++) {
      await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-fail" }), `2026-12-06T12:0${i}:00.000Z`);
      last = await run(s, ["next"]);
    }
    const { exit, env } = last;
    expect(exit).toBe(4);
    for (const a of env.actions) expect(VERBS[a.kind], a.kind).toContain(a.do.argv[1]);
    // The rule asks for this obligation: it is first (it blocks the decision) and not repeated.
    const attest = env.actions.filter((a) => a.do.argv[1] === "attest");
    expect(attest).toHaveLength(1);
    expect(attest[0]).toMatchObject({ kind: "run_obligation", blocking: [d.id], do: { argv: ["flareplan", "attest", obligation.id] }, attempts: STUCK_AFTER });
    expect(env.actions[0]!.id).toBe(attest[0]!.id);
    const [r] = env.results as { agent: string[]; waiting_on_user: string[]; stuck: string[] }[];
    expect(r!.stuck).toEqual([attest[0]!.id]);
    // What waits on the user is never the agent's attempt.
    const review = env.actions.find((a) => a.kind === "review_decision")!;
    expect(r!.waiting_on_user).toContain(review.id);
    expect(review.attempts).toBe(0);
    expect(env.summary).toContain("stuck");
  });

  it("after a person's waiver, nothing asks the agent to attest that obligation, and next says it is waived", async () => {
    await writeUserConfig(s);
    const { obligation } = await seedDecision(s);
    const asksFor = (actions: Action[]) => actions.filter((a) => a.do.argv[1] === "attest" && a.do.argv[2] === obligation.id);
    // The rule asks for it until then.
    expect(asksFor((await run(s, ["next"])).env.actions)).toHaveLength(1);
    expect((await withTty(true, () => run(s, ["obligation", "waive", obligation.id, "--reason", "covered by the staging soak test"]))).exit).toBe(0);
    const { env } = await run(s, ["next"]);
    expect(asksFor(env.actions)).toEqual([]);
    expect(env.results[0]).toMatchObject({ waived: [obligation.id] });
    expect(env.summary).toContain("1 waived by a person");
  });

  it("--for an unknown requirement is not found, with near IDs", async () => {
    const { exit, env } = await run(s, ["next", "--for", "REQ-no-double-bookin"]);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", did_you_mean: ["REQ-no-double-booking"] });
  });

  it("--limit must be a positive integer", async () => {
    expect((await run(s, ["next", "--limit", "0"])).env.errors[0]).toMatchObject({ code: "E_VALIDATION" });
  });
});

describe("flareplan next --for REQ hands out obligation templates", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox("booking-d1");
  });
  afterEach(() => s.cleanup());

  it("returns the template the obligation_missing action sent the agent for", async () => {
    // A D1 check-then-act linked to a single-winner requirement, with no proof yet.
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
    await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", "d1.check-then-act:src/booking.ts#claimSlot"));
    const subject = "d1.check-then-act:src/booking.ts#claimSlot";

    const { env } = await run(s, ["next", "--for", "REQ-no-double-booking"]);
    const missing = env.actions.find((a) => a.why.template === "obligation_missing");
    expect(missing?.do.argv).toEqual(["flareplan", "next", "--for", "REQ-no-double-booking"]);
    const [r] = env.results as { templates: { kind: string; subject: string; obligation_key: string; file: string; content: string }[] }[];
    expect(r!.templates).toHaveLength(1);
    expect(r!.templates[0]).toMatchObject({ kind: "concurrent-claims", subject, obligation_key: obligationKey("concurrent-claims", subject), file: obligationFile("concurrent-claims", subject) });
    expect(r!.templates[0]!.content).toContain(JSON.stringify(subject));
    // The template says how it becomes an obligation attest can run: listed in the proposal, then reviewed again.
    expect(r!.templates[0]!.content).toContain(`"obligations"`);
    expect(r!.templates[0]!.content).toContain(`"${obligationKey("concurrent-claims", subject)}"`);
    expect(r!.templates[0]!.content).toContain("flareplan review");
    for (const field of ['"level"', '"statement"', '"runner"', '"negative_control"', "decision.existing", "decision.expect_revision"]) {
      expect(r!.templates[0]!.content).toContain(field);
    }

    // Plain `next` hands out no template for an action that points at `next --for`.
    const plain = await run(s, ["next"]);
    expect((plain.env.results[0] as { templates: unknown[] }).templates).toEqual([]);
  });
});

describe("every Action names a registered verb", () => {
  it("every Action kind maps to verbs that are registered commands", () => {
    expect(Object.keys(VERBS).sort()).toEqual([...ActionKind.options].sort());
    for (const [kind, verbs] of Object.entries(VERBS)) {
      expect(verbs.length, kind).toBeGreaterThan(0);
      for (const v of verbs) expect(Object.keys(COMMANDS), `${kind}: ${v}`).toContain(v);
    }
  });

  it("every literal argv in src starts with a registered verb", async () => {
    const src = fileURLToPath(new URL("../../src", import.meta.url));
    const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith(".ts"));
    const verbs = new Set<string>();
    for (const f of files) {
      const text = await readFile(join(src, f), "utf8");
      // `argv: [...]`, `argv: x ? [...] : [...]`, and constants used as `argv: RETRY`.
      const named = [...text.matchAll(/\bargv: ([A-Z_]+)\b/g)].map((m) => m[1]!);
      for (const line of text.split("\n").filter((l) => /\bargv: /.test(l) || named.some((n) => l.includes(`const ${n} = [`)))) {
        for (const m of line.matchAll(/(?:argv: |\? |: |= )\[\s*"([a-z][a-z-]*)"(?:,\s*"([a-z][a-z-]*)")?/g)) {
          // A full argv starts with "flareplan"; its verb is the next word.
          const verb = m[1] === "flareplan" ? m[2] : m[1];
          if (verb !== undefined) verbs.add(verb);
        }
      }
    }
    expect(verbs.size).toBeGreaterThan(5);
    for (const v of verbs) expect(Object.keys(COMMANDS), `argv verb ${v}`).toContain(v);
  });
});
