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
const ZoneAccess = z.strictObject({ ...evidence, scope: z.literal("zone"), free: Listing, pro: Listing, business: Listing, enterprise: Listing });
const Feature = ZoneAccess.extend({ for_capability: z.string().min(1), requires_add_on: z.boolean() });
const Access = z.discriminatedUnion("scope", [
  z.strictObject({ ...evidence, scope: z.literal("workers"), free: Listing, paid: Listing }),
  ZoneAccess.extend({ feature: Feature.optional() }),
  z.strictObject({ ...evidence, scope: z.literal("separate"), state: z.enum(["listed", "additional_purchase", "unverified"]),
    for_capability: z.string().min(1).optional() }),
]);
type PlanAccess = {
  state: z.infer<typeof Listing> | "plan_needed";
  scope: z.infer<typeof Access>["scope"] | "unknown";
  condition: string | null;
  fact_ids: string[];
  for_capability?: string;
  requires_add_on?: boolean;
};

const catalog = new Map(Object.entries(z.record(z.string(), Access).parse(
  JSON.parse(readFileSync(new URL("../../catalog/plan-access.json", import.meta.url), "utf8")),
)));

function terms(slug: string, capabilities?: ReadonlySet<string>) {
  const row = catalog.get(slug);
  return row?.scope === "zone" && row.feature && capabilities?.has(row.feature.for_capability) ? row.feature : row;
}

export function planFactIds(slug: string, capabilities?: ReadonlySet<string>): string[] {
  return [...(terms(slug, capabilities)?.fact_ids ?? [])];
}

export function allPlanFactIds(): string[] {
  return [...new Set([...catalog.values()].flatMap(row =>
    row.scope === "zone" && row.feature ? [...row.fact_ids, ...row.feature.fact_ids] : row.fact_ids))];
}

// A matching ID alone cannot replace the reviewed passage that supports this particular plan mapping.
function confirmed(id: string, fact: SourceFact | undefined) {
  if (fact?.freshness !== "current" || fact.needs_review || fact.set_aside || fact.retired ||
    fact.origin !== "seed" || fact.review !== "reviewed" || fact.suspicious_content) return false;
  const seed = loadSeedFacts().find(entry => entry.id === id);
  return seed && fact.id === id && fact.url === seed.url && fact.section === seed.section && fact.quote === seed.quote &&
    fact.context === seed.context && fact.context_digest === seed.context_digest;
}

/** A listing describes documented plan requirements only. No account entitlement or available quota is inferred. */
export function planAccess(slug: string, input: PlanInput, facts: ReadonlyMap<string, SourceFact>, capabilities?: ReadonlySet<string>): PlanAccess {
  const row = terms(slug, capabilities);
  const fact_ids = planFactIds(slug, capabilities);
  if (!row || !fact_ids.every(id => confirmed(id, facts.get(id)))) {
    return { state: "unverified", scope: row?.scope ?? "unknown", condition: null, fact_ids };
  }
  let state: PlanAccess["state"] | undefined;
  if (row.scope === "separate") {
    const applies = !row.for_capability || capabilities?.has(row.for_capability);
    return { state: applies ? row.state : "unverified", scope: row.scope, condition: row.condition, fact_ids,
      ...(applies && row.for_capability ? { for_capability: row.for_capability } : {}) };
  }
  else if (row.scope === "workers") state = input.workers_plan && row[input.workers_plan];
  else state = input.zone_plan && row[input.zone_plan];
  const feature = "for_capability" in row ? { for_capability: row.for_capability, requires_add_on: row.requires_add_on } : {};
  return { state: state ?? "plan_needed", scope: row.scope, condition: row.condition, fact_ids, ...feature };
}
