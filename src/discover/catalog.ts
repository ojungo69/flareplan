import { readFileSync } from "node:fs";
import { Key } from "../core/schema/common.ts";
import { Catalog, type Model } from "../core/schema/model.ts";
import { SourceFact } from "../core/schema/records.ts";
import * as z from "zod";

// loadCatalog() is the contract that loadModel calls. Packaged catalog files are read once: they do not change
// while the tool runs. Consistency (claims cite seed facts, ids exist) is checked by test/discover/catalog.test.ts.
let cache: Catalog | undefined;
const catalogFile = (name: string) => JSON.parse(readFileSync(new URL(`../../catalog/${name}`, import.meta.url), "utf8"));

export function loadCatalog(): Catalog {
  cache ??= Catalog.parse({ products: catalogFile("products.json"), capabilities: catalogFile("capabilities.json") });
  return cache;
}

let seedFacts: readonly SourceFact[] | undefined;
export function loadSeedFacts(): readonly SourceFact[] {
  seedFacts ??= z.array(SourceFact).parse(catalogFile("facts.seed.json"));
  return seedFacts;
}

/** A claim or release stage needs at least one reference, and every reference must still be usable. */
export const currentEvidence = (claim: { fact_ids: string[] }, facts: Model["facts"]) =>
  claim.fact_ids.length > 0 &&
  claim.fact_ids.every((id) => {
    const fact = facts.get(id);
    return fact?.freshness === "current" && !fact.needs_review && !fact.set_aside && !fact.retired;
  });

/** Project capabilities keep an explicit namespace so misspelled public capability IDs are still rejected. */
export const isProjectCapability = (id: string) => id.startsWith("project-") && Key.safeParse(id).success;

/** Facts the current catalog ties to a capability for at least one of these products. */
export function tiedFacts(m: Pick<Model, "catalog">, products: readonly string[], capability: string): Set<string> {
  return new Set(
    m.catalog.products.filter(p => products.includes(p.id)).flatMap(p => p.capabilities.filter(c => c.capability === capability).flatMap(c => c.fact_ids)),
  );
}
