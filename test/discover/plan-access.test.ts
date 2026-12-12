import { describe, expect, it } from "vitest";
import { refreshFact } from "../../src/collect/sources/facts.ts";
import type { SourceFact } from "../../src/core/schema/records.ts";
import { loadSeedFacts } from "../../src/discover/catalog.ts";
import { allPlanFactIds, planAccess, planFactIds } from "../../src/discover/plan-access.ts";

const facts = new Map(loadSeedFacts().map(fact => [fact.id, fact]));

describe("plan listings", () => {
  it.each(["containers", "sandbox", "dynamic-workers"])("uses the Workers requirement for %s, independently of the zone", slug => {
    expect(planAccess(slug, { zone_plan: "enterprise" }, facts)).toMatchObject({ scope: "workers", state: "plan_needed" });
    expect(planAccess(slug, { workers_plan: "free", zone_plan: "enterprise" }, facts)).toMatchObject({
      state: "plan_change", condition: expect.stringContaining("Workers Paid"),
    });
    expect(planAccess(slug, { workers_plan: "paid", zone_plan: "free" }, facts).state).toBe("listed");
  });

  it.each(["workers", "kv", "d1", "queues", "durable-objects", "workflows", "hyperdrive", "vectorize",
    "workers-ai", "browser-run", "email-service", "artifacts", "workers-vpc", "ai-search"])("lists %s on both documented Workers plans", slug => {
    expect(planAccess(slug, {}, facts).state).toBe("plan_needed");
    for (const workers_plan of ["free", "paid"] as const) {
      expect(planAccess(slug, { workers_plan }, facts)).toMatchObject({ scope: "workers", state: "listed" });
    }
  });

  it("keeps feature conditions on listings", () => {
    expect(planAccess("durable-objects", { workers_plan: "free" }, facts).condition).toContain("SQLite");
    expect(planAccess("email-service", { workers_plan: "free" }, facts).condition).toContain("verified");
    expect(planAccess("workers-ai", { workers_plan: "free" }, facts).condition).toContain("prepaid AI Gateway credits");
  });

  it("distinguishes an explicit Free exclusion from a Paid listing alone", () => {
    expect(planAccess("k2", { workers_plan: "free" }, facts)).toMatchObject({
      state: "plan_change", condition: expect.stringContaining("public beta"),
    });
    expect(planAccess("k2", { workers_plan: "paid" }, facts).state).toBe("listed");
    expect(planAccess("basin-pipelines", { workers_plan: "free" }, facts).state).toBe("unverified");
    expect(planAccess("basin-pipelines", { workers_plan: "paid" }, facts).state).toBe("listed");
  });

  it.each(["basin-sql", "basin-catalog"])("keeps the R2 and card requirements for %s", slug => {
    expect(planAccess(slug, { workers_plan: "paid" }, facts)).toMatchObject({
      scope: "separate", state: "listed", condition: expect.stringMatching(/R2.*card/),
    });
  });

  it("does not transfer a gateway listing to its models", () => {
    expect(planAccess("ai-gateway", {}, facts)).toMatchObject({
      scope: "separate", state: "listed", condition: expect.stringContaining("all plans"),
    });
  });

  it("uses zone columns for Waiting Room and Spectrum, independently of Workers", () => {
    expect(planAccess("waiting-room", { workers_plan: "paid" }, facts)).toMatchObject({ scope: "zone", state: "plan_needed" });
    const states = (slug: string) => (["free", "pro", "business", "enterprise"] as const)
      .map(zone_plan => planAccess(slug, { zone_plan }, facts).state);
    expect(states("waiting-room")).toEqual(["plan_change", "plan_change", "listed", "listed"]);
    expect(states("spectrum")).toEqual(["plan_change", "additional_purchase", "additional_purchase", "listed"]);
  });

  it.each([
    ["email-service", /Workers Free plan, Email Sending sends only to verified destination addresses/],
    ["load-balancing", /confirm payment/],
  ] as const)("requires direct evidence for the %s restriction", (slug, statement) => {
    const ids = planFactIds(slug);
    const support = ids.find(id => statement.test(facts.get(id)!.quote));
    expect(support).toBeDefined();
    const partial = new Map(facts);
    partial.delete(support!);
    expect(planAccess(slug, { workers_plan: "free", zone_plan: "business" }, partial)).toMatchObject({
      state: "unverified", condition: null, fact_ids: ids,
    });
  });

  it("distinguishes add-ons and a separate subscription with a free allocation", () => {
    expect(planAccess("load-balancing", { zone_plan: "business" }, facts)).toMatchObject({
      scope: "separate", state: "additional_purchase", condition: expect.stringContaining("billing profile"),
    });
    expect(planAccess("r2", {}, facts)).toMatchObject({ scope: "separate", state: "listed", condition: expect.stringContaining("subscription") });
    expect(planAccess("cache/advanced-configuration/cache-reserve", {}, facts)).toMatchObject({
      scope: "separate", state: "additional_purchase",
    });
  });

  it.each(["images", "turnstile"])("does not equate a zone or Workers plan with the separate %s tier", slug => {
    const result = planAccess(slug, {}, facts);
    expect(result).toMatchObject({ scope: "separate", state: "listed", condition: expect.stringContaining("Free") });
    expect(planAccess(slug, { workers_plan: "paid", zone_plan: "enterprise" }, facts)).toEqual(result);
  });

  it("has unique, retrievable references and returns independent arrays", () => {
    const ids = allPlanFactIds();
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(facts.get(id)?.url).toMatch(/^https:\/\/developers\.cloudflare\.com\//);
    const saved = planFactIds("waiting-room");
    expect(saved.length).toBeGreaterThanOrEqual(2);
    planFactIds("waiting-room").pop();
    expect(planFactIds("waiting-room")).toEqual(saved);
    for (const id of saved) {
      const partial = new Map(facts);
      partial.delete(id);
      expect(planAccess("waiting-room", { zone_plan: "free" }, partial)).toEqual({
        scope: "zone", state: "unverified", condition: null, fact_ids: saved,
      });
    }
  });

  it("withholds both inclusion and exclusion after any prerequisite loses its reviewed evidence", () => {
    const ids = planFactIds("sandbox");
    expect(ids.length).toBeGreaterThan(1);
    for (const id of ids) {
      const seed = facts.get(id)!;
      const at = seed.fetched_at;
      const changed = refreshFact(seed, "Except for the following cases, " + seed.quote, at);
      const invalid: Partial<SourceFact>[] = [
        { freshness: "stale" }, { freshness: "conflict" }, { freshness: "unavailable" }, { needs_review: true },
        { retired: { at, reason: "Outdated" } }, { set_aside: { at, reason: "Superseded", kept: ids[0]! } },
        { review: "unreviewed" }, { suspicious_content: true }, { origin: "added" }, { url: "https://developers.cloudflare.com/" },
        { context: "Changed" }, { section: "Changed" }, { quote: "Changed" }, { context_digest: facts.get("SF-plan-d1")!.context_digest }, changed,
      ];
      for (const change of invalid) {
        const altered = new Map(facts).set(id, { ...seed, ...change });
        for (const workers_plan of ["free", "paid"] as const) {
          expect(planAccess("sandbox", { workers_plan }, altered)).toEqual({
            scope: "workers", state: "unverified", condition: null, fact_ids: ids,
          });
        }
      }
    }
  });

  it.each(["unmapped", "__proto__", "constructor", "product:sandbox"])("does not infer a plan for %s", slug => {
    expect(planFactIds(slug)).toEqual([]);
    expect(planAccess(slug, { workers_plan: "paid" }, facts)).toEqual({
      scope: "unknown", state: "unverified", condition: null, fact_ids: [],
    });
  });
});
