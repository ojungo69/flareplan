import { describe, expect, it } from "vitest";
import { actionsOf } from "../../src/core/actions.ts";
import { AccountSnapshot } from "../../src/core/schema/account.ts";
import { snapshotCoverage } from "../../src/rules/snapshot-coverage.ts";
import { account, model, withBindings, withOp } from "./deterministic-model.ts";

const run = (over: Parameters<typeof model>[0]) => snapshotCoverage.evaluate(model(over));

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

  it("asks the user, never to refresh, for a denied listing whose permission no fact names", () => {
    const r = run({ account: withOp("do.namespaces.list", "denied") }).find((x) => x.subject === "do.namespaces.list");
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user", actor: "user", why: { template: "listing_denied_unknown_permission" } }] });
  });

  it("is unknown, with the config question, when no config could be read", () => {
    expect(run({ config: null })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", why: { template: "config_unreadable" } }] }]);
  });
});
