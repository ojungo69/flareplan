import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { conditionDigest, manualConditionStatus } from "../../src/changes/predicates.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import type { CheckResult, Decision } from "../../src/core/schema/records.ts";
import { BOOKING_KV, PROPOSAL, sandbox, type Sandbox } from "../cli/helpers.ts";

// Decision 1 (docs/superpowers/specs/2026-12-10-decisions.md): a person records, per manual reconsider-when condition,
// whether it holds, until a date; check --full and changes read that judgment, and only that judgment.
const FIRST = "Traffic exceeds one million requests a day";
const SECOND = "A second region is added";
const NOW = "2026-12-06T10:00:00.000Z";
const at = (day: string) => `${day}T10:00:00.000Z`;

/** Runs `f` as if stdin were a terminal: vitest has none, and human-only verbs refuse to run without one. */
async function atTerminal<T>(f: () => Promise<T>): Promise<T> {
  const had = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    return await f();
  } finally {
    if (had) Object.defineProperty(process.stdin, "isTTY", had);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

const checks = (results: unknown[] | undefined) => (results ?? []).filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r);
const manual = (results: unknown[] | undefined) => checks(results).filter((c) => c.rule === "check.manual-condition");

describe("decision judge", () => {
  let sb: Sandbox;
  let d: Decision;
  const judge = (args: string[], now = NOW) => sb.run(["decision", "judge", d.id, "--candidate", "status-quo", ...args, "--json"], now);
  const read = async () => (await (await openLedger(await resolveStateRoot({ repo: sb.repo }))).read("Decision", d.id))!;
  const rewrite = async (reconsider_when: Decision["not_selected"][number]["reconsider_when"]) => {
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const cur = (await ledger.read("Decision", d.id))!;
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = cur;
    await ledger.write("Decision", { ...content, not_selected: [{ ...content.not_selected[0]!, reconsider_when }] }, { expectRevision: revision, actor: "agent", now: NOW });
  };

  beforeEach(async () => {
    sb = await sandbox(BOOKING_KV);
    expect((await sb.run(["init", "--json"])).exit).toBe(0);
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const f = JSON.parse(await readFile(new URL("../../fixtures/schema/Decision.json", import.meta.url), "utf8"));
    const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = f;
    content.not_selected = [{ candidate: "status-quo", state: "deferred", reason: "r", reconsider_when: [{ manual: FIRST }, { after: "2099-01-01" }, { manual: SECOND }] }];
    d = await ledger.write("Decision", content, { expectRevision: null, actor: "agent", now: NOW });
  });
  afterEach(() => sb.cleanup());

  it("refuses without a terminal and writes nothing", async () => {
    const r = await judge(["--condition", "1", "--does-not-hold"]);
    expect(r.exit).toBe(2);
    expect(r.env?.errors.map((e) => e.code)).toEqual(["E_NEEDS_TTY"]);
    expect((await read()).revision).toBe(d.revision);
  });

  it("asks a person to judge each manual condition, with a command that records the judgment", async () => {
    const r = await sb.run(["check", "--full", "--json"], at("2026-12-07"));
    const found = manual(r.env?.results);
    expect(found.map((c) => [c.subject, c.status, c.rule_version])).toEqual([
      [`${d.id}#status-quo#1`, "unknown", 3],
      [`${d.id}#status-quo#2`, "unknown", 3],
    ]);
    expect(found[0]?.actions[0]).toMatchObject({
      kind: "review_decision",
      actor: "user",
      blocking: [d.id],
      do: { argv: ["flareplan", "decision", "judge", d.id, "--candidate", "status-quo", "--condition", "1", "<--holds or --does-not-hold>"] },
      options: ["--does-not-hold", "--holds"],
      done_when: expect.stringContaining("valid today"),
    });
    expect(r.env?.state).toBe("blocked_on_human");
    // The condition text is the agent's: it stays in untrusted[], never in an action or a message. The config strings
    // that the binding results' subjects (default.BOOKINGS, default.API_TOKEN) show follow (decision 16).
    expect(r.env?.untrusted.map((u) => u.text)).toEqual([FIRST, SECOND, "BOOKINGS", "0000000000000000000000000000000a", "API_TOKEN"]);
    expect(JSON.stringify([r.env?.actions, found.map((c) => c.message)])).not.toContain("one million");
  });

  it("passes a condition a person judged not to hold until the date, then asks again", async () => {
    const r = await atTerminal(() => judge(["--condition", "1", "--does-not-hold", "--until", "2026-12-20"]));
    expect(r.exit).toBe(0);
    const stored = await read();
    expect(stored.condition_reviews).toEqual([
      { candidate: "status-quo", condition_digest: conditionDigest(FIRST), verdict: "does_not_hold", judged_at: NOW, valid_until: "2026-12-20" },
    ]);
    expect(stored.updated_by).toBe("human");
    expect(r.env?.untrusted.map((u) => u.text)).toEqual([FIRST]);

    const within = manual((await sb.run(["check", "--full", "--json"], at("2026-12-20"))).env?.results);
    expect(within.map((c) => [c.subject, c.status, c.actions.length])).toEqual([
      [`${d.id}#status-quo#1`, "pass", 0],
      [`${d.id}#status-quo#2`, "unknown", 1],
    ]);
    const after = manual((await sb.run(["check", "--full", "--json"], at("2026-12-21"))).env?.results);
    expect(after.map((c) => c.status)).toEqual(["unknown", "unknown"]);
  });

  it("is no longer blocked once every manual condition has a valid judgment", async () => {
    await atTerminal(() => judge(["--condition", "1", "--does-not-hold"]));
    await atTerminal(() => judge(["--condition", "2", "--does-not-hold"]));
    const r = await sb.run(["check", "--full", "--json"], at("2026-12-07"));
    expect(manual(r.env?.results).map((c) => c.status)).toEqual(["pass", "pass"]);
    expect(r.env?.actions.some((a) => a.kind === "review_decision")).toBe(false);
    // Without --until the judgment holds for 90 days.
    expect((await read()).condition_reviews?.map((c) => c.valid_until)).toEqual(["2027-03-06", "2027-03-06"]);
  });

  it("fails a condition a person judged to hold, and records it as a change to the decision", async () => {
    await atTerminal(() => judge(["--condition", "2", "--holds"]));
    const held = manual((await sb.run(["check", "--full", "--json"], at("2026-12-07"))).env?.results);
    expect(held.map((c) => c.status)).toEqual(["unknown", "fail"]);
    expect(held[1]?.actions).toMatchObject([{ kind: "triage_change", actor: "agent", do: { argv: ["flareplan", "changes"] } }]);
    const root = await resolveStateRoot({ repo: sb.repo });
    const m = await loadModel(root, { now: at("2026-12-07"), account: null });
    const impacts = await computeImpacts(root, m, at("2026-12-07"));
    expect(impacts.filter((i) => i.decision === d.id).map((i) => i.trigger)).toContainEqual({ manual: SECOND });
  });

  it("forgets a judgment once the condition's text changes, and keeps one judgment per condition", async () => {
    await atTerminal(() => judge(["--condition", "1", "--does-not-hold"]));
    await atTerminal(() => judge(["--condition", "1", "--holds"]));
    expect((await read()).condition_reviews?.map((c) => c.verdict)).toEqual(["holds"]);
    await rewrite([{ manual: `${FIRST}, or the plan changes` }, { manual: SECOND }]);
    expect(manual((await sb.run(["check", "--full", "--json"], at("2026-12-07"))).env?.results).map((c) => c.status)).toEqual(["unknown", "unknown"]);
  });

  it("refuses a bad date, an unknown candidate or condition, and no or two verdicts", async () => {
    const codes = async (args: string[]) => (await atTerminal(() => judge(args))).env?.errors.map((e) => [e.code, e.path]);
    expect(await codes(["--condition", "1", "--does-not-hold", "--until", "2027-03-07"])).toEqual([["E_VALIDATION", "--until"]]);
    expect(await codes(["--condition", "1", "--does-not-hold", "--until", "2026-12-05"])).toEqual([["E_VALIDATION", "--until"]]);
    expect(await codes(["--condition", "1", "--does-not-hold", "--until", "someday"])).toEqual([["E_VALIDATION", "--until"]]);
    expect(await codes(["--condition", "3", "--does-not-hold"])).toEqual([["E_VALIDATION", "--condition"]]);
    expect(await codes(["--condition", "0", "--does-not-hold"])).toEqual([["E_VALIDATION", "--condition"]]);
    for (const loose of ["1e0", "0x1", " 1", "1.0", "+1"]) expect(await codes(["--condition", loose, "--does-not-hold"])).toEqual([["E_VALIDATION", "--condition"]]);
    expect(await codes(["--condition", "1"])).toEqual([["E_VALIDATION", "argv"]]);
    expect(await codes(["--condition", "1", "--holds", "--does-not-hold"])).toEqual([["E_VALIDATION", "argv"]]);
    const other = await atTerminal(() => sb.run(["decision", "judge", d.id, "--candidate", "nope", "--condition", "1", "--holds", "--json"]));
    expect(other.env?.errors.map((e) => [e.code, e.path])).toEqual([["E_NOT_FOUND", "--candidate"]]);
    expect((await read()).revision).toBe(d.revision);
  });
});

describe("decision judge, after the judgment", () => {
  let sb: Sandbox;
  let d: Decision;
  const judge = (args: string[], now = NOW) => atTerminal(() => sb.run(["decision", "judge", d.id, "--candidate", "status-quo", ...args, "--json"], now));
  const manualImpacts = async (now: string) => {
    const root = await resolveStateRoot({ repo: sb.repo });
    return (await computeImpacts(root, await loadModel(root, { now, account: null }), now)).filter((i) => i.decision === d.id && "manual" in i.trigger);
  };

  beforeEach(async () => {
    sb = await sandbox(BOOKING_KV);
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const f = JSON.parse(await readFile(new URL("../../fixtures/schema/Decision.json", import.meta.url), "utf8"));
    const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = f;
    content.not_selected = [{ candidate: "status-quo", state: "deferred", reason: "r", reconsider_when: [{ manual: FIRST }] }];
    d = await ledger.write("Decision", content, { expectRevision: null, actor: "agent", now: NOW });
  });
  afterEach(() => sb.cleanup());

  it("swaps the held condition's triage Action for a new judgment once its impact is triaged, and records a new impact for it", async () => {
    await judge(["--condition", "1", "--holds"]);
    const [first, ...more] = await manualImpacts(at("2026-12-07"));
    expect(more).toEqual([]);
    expect(first).toMatchObject({ trigger: { manual: FIRST }, triage: "open", notify: true });
    expect((await sb.run(["change", "triage", first!.id, "--verdict", "still-valid", "--json"], at("2026-12-07"))).exit).toBe(0);
    // Triage is the agent's verdict: the person's fail stays, and its Action asks the person to judge the condition again.
    const triaged = manual((await sb.run(["check", "--full", "--json"], at("2026-12-07"))).env?.results);
    expect(triaged).toMatchObject([{ status: "fail", actions: [{ kind: "review_decision", actor: "user", do: { argv: ["flareplan", "decision", "judge", d.id, "--candidate", "status-quo", "--condition", "1", "<--holds or --does-not-hold>"] }, options: ["--does-not-hold", "--holds"] }] }]);
    // A person judges it again later: a new judgment is a new reason to reconsider, recorded as its own impact.
    await judge(["--condition", "1", "--does-not-hold"], at("2026-12-08"));
    await judge(["--condition", "1", "--holds"], at("2026-12-09"));
    expect(manual((await sb.run(["check", "--full", "--json"], at("2026-12-09"))).env?.results)).toMatchObject([{ status: "fail", actions: [{ kind: "triage_change" }] }]);
    const [second] = await manualImpacts(at("2026-12-09"));
    expect(second?.id).toBeDefined();
    expect(second?.id).not.toBe(first!.id);
    // changes shows the condition's text only in untrusted[].
    const changes = await sb.run(["changes", "--json"], at("2026-12-09"));
    expect(changes.env?.untrusted).toContainEqual({ source: `${second!.id}#trigger`, provenance: "inferred", text: FIRST });
  });

  it("refuses to judge a superseded or deprecated decision, and check --full no longer lists its conditions", async () => {
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    d = await ledger.write("Decision", { ...content, status: "superseded" }, { expectRevision: revision, actor: "agent", now: NOW });
    const r = await judge(["--condition", "1", "--does-not-hold"]);
    expect(r.env?.errors.map((e) => [e.code, e.path])).toEqual([["E_VALIDATION", "argv"]]);
    expect(manual((await sb.run(["check", "--full", "--json"], at("2026-12-07"))).env?.results)).toEqual([]);
  });

  it("keeps one candidate's triaged impact when another candidate's judgment of the same text ends", async () => {
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    const other = { candidate: "other", state: "deferred" as const, reason: "r2", reconsider_when: [{ manual: FIRST }] };
    d = await ledger.write("Decision", { ...content, not_selected: [...content.not_selected, other] }, { expectRevision: revision, actor: "agent", now: NOW });
    await judge(["--condition", "1", "--holds"]); // status-quo, until 2027-03-06
    await atTerminal(() => sb.run(["decision", "judge", d.id, "--candidate", "other", "--condition", "1", "--holds", "--until", "2026-12-08", "--json"], NOW));
    const impacts = await manualImpacts(at("2026-12-07"));
    expect(impacts).toHaveLength(2);
    for (const i of impacts) expect((await sb.run(["change", "triage", i.id, "--verdict", "still-valid", "--json"], at("2026-12-07"))).exit).toBe(0);
    // Each impact names the other candidate's reason as a remaining concern: its own judgment is a separate impact.
    const byReason = new Map(impacts.map((i) => [i.previous_reason, i.remaining_concerns]));
    expect(byReason.get("r")).toContain("other: r2");
    expect(byReason.get("r2")).toContain("status-quo: r");
    // The other candidate's judgment ends on 2026-12-08: status-quo's impact stays triaged, nothing new to triage.
    expect(await manualImpacts(at("2026-12-09"))).toEqual([]);
    const held = manual((await sb.run(["check", "--full", "--json"], at("2026-12-09"))).env?.results);
    expect(held.map((c) => [c.subject, c.status, c.actions.length])).toEqual([
      [`${d.id}#status-quo#1`, "fail", 1],
      [`${d.id}#other#1`, "unknown", 1],
    ]);
    // Triaged, the held condition's fail stays until a person judges it again, and its one Action says so.
    expect(held[0]!.actions[0]!.do.argv).toEqual(["flareplan", "decision", "judge", d.id, "--candidate", "status-quo", "--condition", "1", "<--holds or --does-not-hold>"]);
    expect(held[0]!.actions[0]!.options).toEqual(["--does-not-hold", "--holds"]);
  });

  it("names every position of a condition whose text appears twice", async () => {
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    d = await ledger.write("Decision", { ...content, not_selected: [{ ...content.not_selected[0]!, reconsider_when: [{ manual: FIRST }, { manual: FIRST }] }] }, { expectRevision: revision, actor: "agent", now: NOW });
    const r = await judge(["--condition", "2", "--does-not-hold"]);
    expect(r.env?.results[0]).toMatchObject({ conditions: [`${d.id}#status-quo#1`, `${d.id}#status-quo#2`] });
    expect(r.env?.summary).toContain(`${d.id}#status-quo#1, ${d.id}#status-quo#2`);
    // Judged to hold, the twice-listed condition is one impact, with its reason once.
    await judge(["--condition", "1", "--holds"]);
    const [only, ...rest] = await manualImpacts(at("2026-12-07"));
    expect(rest).toEqual([]);
    expect(only?.previous_reason).toBe("r");
  });

  it("accepts a judgment that ends today", async () => {
    const r = await judge(["--condition", "1", "--does-not-hold", "--until", "2026-12-06"]);
    expect(r.exit).toBe(0);
    expect(r.env?.summary).toContain("2026-12-06 (UTC)");
    expect(manual((await sb.run(["check", "--full", "--json"], at("2026-12-06"))).env?.results)).toMatchObject([{ status: "pass" }]);
  });
});

describe("decision judge and review", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await sandbox(BOOKING_KV);
  });
  afterEach(() => sb.cleanup());

  it("keeps a judgment when review records the decision again with the same condition, and drops it when the text changes", async () => {
    const path = join(sb.repo, PROPOSAL);
    const proposal = JSON.parse(await readFile(path, "utf8"));
    proposal.not_selected[0].reconsider_when.push({ manual: FIRST });
    await writeFile(path, JSON.stringify(proposal, null, 2));
    await sb.run(["review", PROPOSAL, "--json"]);
    const ledger = async () => openLedger(await resolveStateRoot({ repo: sb.repo }));
    const [recorded] = await (await ledger()).list("Decision");
    expect(recorded).toBeDefined();
    const judged = await atTerminal(() => sb.run(["decision", "judge", recorded!.id, "--candidate", "status-quo", "--condition", "1", "--does-not-hold", "--json"]));
    expect(judged.exit).toBe(0);
    const update = async (change: (p: typeof proposal) => void) => {
      const cur = (await (await ledger()).read("Decision", recorded!.id))!;
      const next = JSON.parse(JSON.stringify(proposal));
      next.decision = { key: proposal.decision.key, existing: cur.id, expect_revision: cur.revision };
      change(next);
      await writeFile(path, JSON.stringify(next, null, 2));
      await sb.run(["review", PROPOSAL, "--json"]);
      return (await (await ledger()).read("Decision", recorded!.id))!;
    };
    const retitled = await update((p) => (p.title = `${p.title} (2)`));
    expect(retitled.revision).not.toBe(recorded!.revision);
    expect(retitled.condition_reviews?.map((c) => c.condition_digest)).toEqual([conditionDigest(FIRST)]);
    const reworded = await update((p) => (p.not_selected[0].reconsider_when[1] = { manual: `${FIRST}, twice` }));
    expect(reworded.condition_reviews ?? []).toEqual([]);
  });
});

describe("manualConditionStatus", () => {
  const review = { candidate: "kv", condition_digest: conditionDigest("x"), verdict: "does_not_hold" as const, judged_at: NOW, valid_until: "2026-12-10" };
  it("reads only a valid judgment of the same candidate and text", () => {
    expect(manualConditionStatus({ condition_reviews: [review] }, "kv", "x", at("2026-12-10"))).toBe("not_fired");
    expect(manualConditionStatus({ condition_reviews: [{ ...review, verdict: "holds" }] }, "kv", "x", at("2026-12-10"))).toBe("fired");
    expect(manualConditionStatus({ condition_reviews: [review] }, "kv", "x", at("2026-12-11"))).toBe("not_evaluated");
    expect(manualConditionStatus({ condition_reviews: [review] }, "kv", "y", at("2026-12-10"))).toBe("not_evaluated");
    expect(manualConditionStatus({ condition_reviews: [review] }, "d1", "x", at("2026-12-10"))).toBe("not_evaluated");
    expect(manualConditionStatus({ condition_reviews: [] }, "kv", "x", at("2026-12-10"))).toBe("not_evaluated");
  });
});
