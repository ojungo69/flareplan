import { readFileSync } from "node:fs";
import * as z from "zod";
import { SfId } from "../core/schema/common.ts";
import type { SourceFact } from "../core/schema/records.ts";
import { loadSeedFacts } from "./catalog.ts";

export type WorkersPlan = "free" | "paid";
export type ZonePlan = "free" | "pro" | "business" | "enterprise";
export type PlanInput = { workers_plan?: WorkersPlan; zone_plan?: ZonePlan };

const Listing = z.enum(["listed", "plan_change", "additional_purchase", "unverified"]);
const evidence = { condition: z.string().min(1).max(300), fact_ids: z.array(SfId).min(1) };
const Access = z.discriminatedUnion("scope", [
  z.strictObject({ ...evidence, scope: z.literal("workers"), free: Listing, paid: Listing }),
  z.strictObject({ ...evidence, scope: z.literal("zone"), free: Listing, pro: Listing, business: Listing, enterprise: Listing }),
  z.strictObject({ ...evidence, scope: z.literal("separate"), state: z.enum(["listed", "additional_purchase"]) }),
]);
type PlanAccess = {
  state: z.infer<typeof Listing> | "plan_needed";
  scope: z.infer<typeof Access>["scope"] | "unknown";
  condition: string | null;
  fact_ids: string[];
};

const catalog = new Map(Object.entries(z.record(z.string(), Access).parse(
  JSON.parse(readFileSync(new URL("../../catalog/plan-access.json", import.meta.url), "utf8")),
)));

export function planFactIds(slug: string): string[] {
  return [...(catalog.get(slug)?.fact_ids ?? [])];
}

export function allPlanFactIds(): string[] {
  return [...new Set([...catalog.values()].flatMap(row => row.fact_ids))];
}

// A matching ID alone cannot replace the reviewed passage that supports this particular plan mapping.
function confirmed(id: string, fact: SourceFact | undefined) {
  if (!fact || fact.freshness !== "current" || fact.needs_review || fact.set_aside || fact.retired ||
    fact.origin !== "seed" || fact.review !== "reviewed" || fact.suspicious_content) return false;
  const seed = loadSeedFacts().find(entry => entry.id === id);
  return seed && fact.id === id && fact.url === seed.url && fact.section === seed.section && fact.quote === seed.quote &&
    fact.context === seed.context && fact.context_digest === seed.context_digest;
}

/** A listing describes documented plan requirements only. No account entitlement or available quota is inferred. */
export function planAccess(slug: string, input: PlanInput, facts: ReadonlyMap<string, SourceFact>): PlanAccess {
  const row = catalog.get(slug);
  const fact_ids = planFactIds(slug);
  if (!row || !fact_ids.every(id => confirmed(id, facts.get(id)))) {
    return { state: "unverified", scope: row?.scope ?? "unknown", condition: null, fact_ids };
  }
  let state: PlanAccess["state"] | undefined;
  if (row.scope === "separate") state = row.state;
  else if (row.scope === "workers") state = input.workers_plan && row[input.workers_plan];
  else state = input.zone_plan && row[input.zone_plan];
  return { state: state ?? "plan_needed", scope: row.scope, condition: row.condition, fact_ids };
}
