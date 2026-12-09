import { describe, expect, it } from "vitest";
import { ALLOWLIST } from "../../src/collect/account/allowlist.ts";
import { actionsOf } from "../../src/core/actions.ts";
import { AccountSnapshot, type OpCoverage, OpName } from "../../src/core/schema/account.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { snapshotCoverage } from "../../src/rules/snapshot-coverage.ts";
import { account, model, settings, withBindings, withOp } from "./deterministic-model.ts";

const run = (over: Parameters<typeof model>[0]) => snapshotCoverage.evaluate(model(over));
/** The snapshot with one listing's coverage patched (status, reason, codes). */
const withCoverage = (op: OpName, patch: Partial<OpCoverage>) => AccountSnapshot.parse({ ...account, operations: account.operations.map((o) => (o.op === op ? { ...o, ...patch } : o)) });

describe("snapshot.coverage (spec §9.2)", () => {
  it("gives one result per referenced listing, and passes when all are complete", () => {
    expect(run({}).map((r) => [r.subject, r.status])).toEqual([
      ["d1.databases.list", "pass"],
      ["do.namespaces.list", "pass"],
      ["kv.namespaces.list", "pass"],
      ["queues.list", "pass"],
      ["r2.buckets.list", "pass"],
      ["workers.list", "pass"],
    ]);
  });

  it("marks a complete listing stale once the snapshot is older than 7 days", () => {
    const old = run({ now: "2026-12-26T12:00:00.000Z" });
    expect(old.every((r) => r.status === "unknown" && r.freshness === "stale")).toBe(true);
    expect(old[0]?.message).toContain("older than 7 days");
    expect(run({}).every((r) => r.freshness === "current")).toBe(true);
  });

  it("reads the bindings of every environment, not only the default one", () => {
    const onlyStaging = withBindings("default", []);
    const noD1 = run({ config: onlyStaging }).map((r) => r.subject);
    expect(noD1).toContain("kv.namespaces.list");
    expect(noD1).not.toContain("d1.databases.list");
  });

  it("two listings that need a refresh give two distinct Actions (the P1 audit defect)", () => {
    const results = run({ account: null });
    const refreshes = actionsOf(results).filter((a) => a.kind === "refresh_snapshot");
    expect(results.every((r) => r.actions.length === 1)).toBe(true);
    expect(refreshes).toHaveLength(results.length);
    expect(new Set(refreshes.map((a) => a.id)).size).toBe(results.length);
    expect(refreshes.map((a) => a.why.params.op).sort()).toEqual(results.map((r) => r.subject).sort());
  });

  it("keeps one Action per op when two listings are cut off", () => {
    const partial = AccountSnapshot.parse({ ...account, operations: account.operations.map((o) => (o.op === "kv.namespaces.list" || o.op === "queues.list" ? { ...o, status: "partial" } : o)) });
    const refreshes = actionsOf(run({ account: partial })).filter((a) => a.kind === "refresh_snapshot");
    expect(refreshes.map((a) => a.why.params.op).sort()).toEqual(["kv.namespaces.list", "queues.list"]);
  });

  it("turns a denied listing into unknown with the permission to grant, never pass or fail", () => {
    const r = run({ account: withOp("kv.namespaces.list", "denied") }).find((x) => x.subject === "kv.namespaces.list");
    expect(r).toMatchObject({ status: "unknown", freshness: "unavailable", actions: [{ kind: "grant_permission", why: { params: { fact: "SF-api-kv-perms" } } }] });
  });

  it("asks to refresh when the snapshot lacks a listing that the config needs", () => {
    const missing = AccountSnapshot.parse({ ...account, operations: account.operations.filter((o) => o.op !== "d1.databases.list") });
    expect(run({ account: missing }).find((x) => x.subject === "d1.databases.list")).toMatchObject({ status: "unknown", actions: [{ kind: "refresh_snapshot", why: { template: "listing_not_taken" } }] });
  });

  it.each<[OpName]>([["kv.namespaces.list"], ["workers.list"], ["do.namespaces.list"]])("names the permission and fact of a denied %s from ALLOWLIST, as inspect does", (op) => {
    // One table for both: inspect and check never disagree on what to grant (the wave-1 review's two tables).
    const { requiredPermission: permission, fact } = ALLOWLIST[op];
    const r = run({ account: withOp(op, "denied") }).find((x) => x.subject === op);
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "grant_permission", actor: "user", why: { template: "listing_denied" } }] });
    expect(r?.actions[0]?.why.params).toEqual({ op, permission, ...(fact === null ? {} : { fact }) });
  });

  it("asks the user, never the agent, about a listing that re-running cannot complete", () => {
    // Drift, a missing page echo or FlarePlan's page limit come back on every inspect: a refresh would loop.
    for (const [status, reason, template] of [
      ["unsupported", "unparseable_stdout", "cf_output_unrecognized"],
      ["error", "exit_nonzero", "cf_call_failed"],
      ["partial", "total_unknown", "cf_output_unrecognized"],
      ["partial", "page_mismatch", "cf_output_unrecognized"],
      ["partial", "max_pages", "listing_limit"],
    ] as const) {
      const r = run({ account: withCoverage("kv.namespaces.list", { status, reason }) }).find((x) => x.subject === "kv.namespaces.list");
      expect(r, reason).toMatchObject({ status: "unknown", freshness: "unavailable", actions: [{ kind: "ask_user", actor: "user", why: { template, params: { op: "kv.namespaces.list", status, reason } } }] });
    }
  });

  it("lets the agent refresh a listing that failed for a transient reason", () => {
    for (const [status, reason, codes] of [["partial", "timeout", []], ["partial", "count_mismatch", []], ["partial", "cursor_repeat", []], ["error", "exit_nonzero", [7003]]] as const) {
      const r = run({ account: withCoverage("kv.namespaces.list", { status, reason, error_codes: [...codes] }) }).find((x) => x.subject === "kv.namespaces.list");
      expect(r?.actions, reason).toMatchObject([{ kind: "refresh_snapshot", actor: "agent", why: { template: "listing_incomplete" } }]);
    }
  });

  it("cites every permission fact ALLOWLIST names", () => {
    const facts = OpName.options.flatMap((op) => (ALLOWLIST[op].fact === null ? [] : [ALLOWLIST[op].fact]));
    expect([...snapshotCoverage.sources].sort()).toEqual([...new Set(facts)].sort());
  });

  it("is unknown, with the config question, when no config could be read", () => {
    expect(run({ config: null })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", why: { template: "config_unreadable" } }] }]);
    // Decision 5: flareplan.yaml names no config, so the question is which one to read.
    const { config: _named, ...rest } = settings;
    expect(run({ config: null, settings: ProjectSettings.parse(rest) })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", why: { template: "config_not_chosen" } }] }]);
  });
});

it("asks to refresh stale listings even when the historical listing was complete", () => {
  const old = run({ now: "2026-12-26T12:00:00.000Z" });
  for (const r of old) expect(r).toMatchObject({ status: "unknown", freshness: "stale", actions: [{ kind: "refresh_snapshot", why: { params: { op: r.subject } } }] });
});
