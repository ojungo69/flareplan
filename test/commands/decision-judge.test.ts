import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { conditionDigest, manualConditionStatus } from "../../src/changes/predicates.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import type { CheckResult, Decision } from "../../src/core/schema/records.ts";
import { BOOKING_KV, sandbox, type Sandbox } from "../cli/helpers.ts";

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
      [`${d.id}#status-quo#1`, "unknown", 2],
      [`${d.id}#status-quo#2`, "unknown", 2],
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
    // The condition text is the agent's: it stays in untrusted[], never in an action or a message.
    expect(r.env?.untrusted.map((u) => u.text)).toEqual([FIRST, SECOND]);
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
    expect(await codes(["--condition", "1", "--does-not-hold", "--until", "2026-12-06"])).toEqual([["E_VALIDATION", "--until"]]);
    expect(await codes(["--condition", "1", "--does-not-hold", "--until", "someday"])).toEqual([["E_VALIDATION", "--until"]]);
    expect(await codes(["--condition", "3", "--does-not-hold"])).toEqual([["E_VALIDATION", "--condition"]]);
    expect(await codes(["--condition", "0", "--does-not-hold"])).toEqual([["E_VALIDATION", "--condition"]]);
    expect(await codes(["--condition", "1"])).toEqual([["E_VALIDATION", "argv"]]);
    expect(await codes(["--condition", "1", "--holds", "--does-not-hold"])).toEqual([["E_VALIDATION", "argv"]]);
    const other = await atTerminal(() => sb.run(["decision", "judge", d.id, "--candidate", "nope", "--condition", "1", "--holds", "--json"]));
    expect(other.env?.errors.map((e) => [e.code, e.path])).toEqual([["E_NOT_FOUND", "--candidate"]]);
    expect((await read()).revision).toBe(d.revision);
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
