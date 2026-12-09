import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { UsageInput } from "../../src/core/schema/inputs.ts";
import { estimateAccountCost } from "../../src/cost/estimate.ts";
import { loadPrices } from "../../src/cost/prices.ts";

const usage = (plan: "free" | "paid", m: Record<string, number>): UsageInput =>
  UsageInputOf({ version: 1, plan, provenance: "estimated", scenarios: { low: m, mid: m, high: m } });
const UsageInputOf = (v: unknown) => v as UsageInput;
const est = (plan: "free" | "paid", projects: UsageInput[], extra: Partial<Parameters<typeof estimateAccountCost>[0]> = {}) =>
  estimateAccountCost({ plan, projects, unregistered: null, candidate: null, scenario: "mid", ...extra });
const line = (e: ReturnType<typeof est>, metric: string) => e.base.find((l) => l.metric === metric);

describe("estimateAccountCost", () => {
  it("applies the allowance once per account: two projects at 6M requests bill 2M, not 0", () => {
    const e = est("paid", [usage("paid", { "workers.requests": 6_000_000 }), usage("paid", { "workers.requests": 6_000_000 })]);
    expect(line(e, "workers.requests")).toMatchObject({ usage: 12_000_000, included: 10_000_000, billable: 2_000_000, scope_basis: "inferred" });
    expect(line(e, "workers.requests")?.price).toBeCloseTo(0.6);
  });

  it("marks d1 storage as documented and sums it across databases", () => {
    const e = est("paid", [usage("paid", { "d1.storage_gb": 3 }), usage("paid", { "d1.storage_gb": 4 })]);
    expect(line(e, "d1.storage_gb")).toMatchObject({ usage: 7, included: 5, billable: 2, scope_basis: "documented" });
    expect(line(e, "d1.storage_gb")?.fact_ids).toContain("SF-d1-storage-account-sum");
  });

  it("adds a note when unregistered usage is missing, and none about it when given", () => {
    const p = [usage("paid", { "workers.requests": 1 })];
    expect(est("paid", p).notes.join("\n")).toContain("not registered");
    expect(est("paid", p, { unregistered: usage("paid", { "workers.requests": 1 }) }).notes.join("\n")).not.toContain("not registered");
  });

  it("counts unregistered usage against the shared allowance", () => {
    const e = est("paid", [usage("paid", { "workers.requests": 6_000_000 })], { unregistered: usage("paid", { "workers.requests": 6_000_000 }) });
    expect(line(e, "workers.requests")?.billable).toBe(2_000_000);
  });

  it("Free plan over 100,000 requests/day is limits_exceeded and carries no price", () => {
    const e = est("free", [usage("free", { "workers.requests": 4_000_000 })]);
    expect(e.limits_exceeded).toEqual([{ metric: "workers.requests", period: "day" }]);
    expect(line(e, "workers.requests")?.price).toBeNull();
    expect(e.uncomputed).not.toContain("workers.requests");
  });

  it("Free plan under the limit is not exceeded", () => {
    expect(est("free", [usage("free", { "workers.requests": 2_000_000 })]).limits_exceeded).toEqual([]);
  });

  it("lists a metric with no price or no usage as uncomputed, never as a 0 line", () => {
    const e = est("free", [usage("free", { "workers.cpu_ms": 5 })]);
    expect(e.uncomputed).toContain("workers.cpu_ms"); // free plan has no CPU allowance entry
    expect(e.uncomputed).toContain("kv.reads"); // nobody gave usage
    expect(e.base.map((l) => l.metric)).not.toContain("kv.reads");
  });

  it("notes a metric that only some projects give", () => {
    const e = est("paid", [usage("paid", { "kv.reads": 1 }), usage("paid", { "workers.requests": 1 })]);
    expect(e.notes.join("\n")).toContain("kv.reads is given by 1 of 2 projects");
  });

  it("computes the increase from a candidate on top of the shared allowance", () => {
    const e = est("paid", [usage("paid", { "workers.requests": 9_000_000 })], { candidate: usage("paid", { "workers.requests": 3_000_000 }) });
    expect(e.incremental).toBeCloseTo(0.6); // 2M over the 10M allowance, not 3M
    expect(est("paid", [usage("paid", {})], { candidate: usage("paid", { "workers.cpu_ms": 1 }) }).incremental).not.toBeNull();
  });

  it("gives no increase on the free plan, where usage is limited and not priced", () => {
    expect(est("free", [usage("free", {})], { candidate: usage("free", { "workers.requests": 1 }) }).incremental).toBeNull();
  });

  it("R2 bills beyond its free tier on the free Workers plan too", () => {
    const e = est("free", [usage("free", { "r2.class_a": 3_000_000 })]);
    expect(line(e, "r2.class_a")).toMatchObject({ billable: 2_000_000, scope_basis: "inferred" });
    expect(line(e, "r2.class_a")?.price).toBeCloseTo(9);
    expect(e.limits_exceeded).toEqual([]);
  });
});

describe("catalog/prices.json", () => {
  const seed = new Set((JSON.parse(readFileSync(new URL("../../catalog/facts.seed.json", import.meta.url), "utf8")) as { id: string }[]).map((f) => f.id));
  it("cites only seed facts", () => {
    const t = loadPrices();
    const ids = [...t.subscription.fact_ids, ...t.allowances.flatMap((a) => [...a.fact_ids, ...a.scope.fact_ids])];
    expect(ids.filter((i) => !seed.has(i))).toEqual([]);
  });
  it("has one entry per plan and metric", () => {
    const keys = loadPrices().allowances.map((a) => `${a.plan}:${a.metric}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe("estimateAccountCost: base and candidate limits", () => {
  it("limits_exceeded is about the usage given; a limit only the candidate crosses is listed apart", () => {
    const base = usage("free", { "workers.requests": 2_000_000 });
    const candidate = usage("free", { "workers.requests": 2_000_000 });
    const e = est("free", [base], { candidate });
    expect(e.limits_exceeded).toEqual([]);
    expect(e.candidate_limits_exceeded).toEqual([{ metric: "workers.requests", period: "day" }]);
  });
});
