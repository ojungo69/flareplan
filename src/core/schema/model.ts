import * as z from "zod";
import type { Digest } from "../canonical.ts";
import type { AccountSnapshot } from "./account.ts";
import type { CodeSnapshot } from "./code.ts";
import { Freshness, Key, SfId } from "./common.ts";
import type { InheritanceTable, ProjectConfig } from "./config.ts";
import { CandidateKind, type ProjectSettings } from "./inputs.ts";
import type { Decision, Requirement, SourceFact } from "./records.ts";

const ProductStage = z.enum(["beta", "private-beta", "generally-available", "unknown"]);

const ProjectEvidence = z.object({
  product: z.string(), capability: Key, fact: SfId, reviewed_at: z.iso.datetime(),
  state: z.enum(["current", "fact_missing", "fact_inactive", "source_changed", "packaged_definition"]),
  claim: z.string().optional(), applies_to: z.string().optional(),
});
export type ProjectEvidence = z.infer<typeof ProjectEvidence>;

export const DiscoverResult = z.object({
  capabilities: z.array(z.string()),
  /** "guessed" means the lexicon inferred the capabilities from text; the agent must confirm them. */
  capabilities_source: z.enum(["declared", "guessed"]).optional(),
  candidates: z.array(
    z.object({
      key: Key,
      kind: CandidateKind,
      products: z.array(z.string()),
      satisfies: z.array(z.string()),
      missing: z.array(z.string()),
      unverified: z.array(z.string()),
      facts: z.array(z.object({ capability: z.string(), fact_ids: z.array(SfId) })),
      /** Packaged conditions or a local reviewer's recorded scope. Project conditions are also marked in untrusted. */
      conditions: z.array(z.object({ product: z.string(), capability: z.string(), condition: z.string() })).optional(),
    }),
  ),
  project_evidence: z.array(ProjectEvidence).optional(),
  unclassified_products: z.array(z.object({ slug: z.string(), name: z.string() })),
  product_availability: z.array(z.object({
    product: z.string(),
    recorded_stage: ProductStage,
    facts: z.array(z.object({ id: SfId, freshness: Freshness, active: z.boolean() })),
  })).optional(),
});
export type DiscoverResult = z.infer<typeof DiscoverResult>;

/** Capability claims are conditional and always cite facts (spec §10). */
export const CapabilityClaim = z.object({
  product: z.string(),
  capability: z.string(),
  condition: z.string().nullable(),
  preview_stage: z.enum(["beta", "private-beta"]).optional(),
  fact_ids: z.array(SfId),
});
export type CapabilityClaim = z.infer<typeof CapabilityClaim>;

export const Product = z.object({
  id: z.string(),
  name: z.string(),
  docs_url: z.string(),
  llms_url: z.string().nullable(),
  rss_url: z.string().nullable(),
  status: z.object({
    value: ProductStage,
    fact_ids: z.array(SfId),
  }),
  capabilities: z.array(CapabilityClaim),
  /** Documented limits: a capability this product does not give, with the facts that say so. */
  gaps: z.array(z.object({ capability: z.string(), reason: z.string(), fact_ids: z.array(SfId).min(1) })).optional(),
  checked_at: z.iso.date(),
});
export type Product = z.infer<typeof Product>;

export const Catalog = z.object({
  project_evidence: z.array(ProjectEvidence).optional(),
  products: z.array(Product),
  capabilities: z.array(z.object({ id: z.string(), label_en: z.string(), label_ja: z.string() })),
});
export type Catalog = z.infer<typeof Catalog>;

/** Everything a rule may read. Not a zod schema: `facts` is a Map. */
export interface Model {
  settings: ProjectSettings;
  config: ProjectConfig | null;
  code: CodeSnapshot;
  account: AccountSnapshot | null;
  requirements: Requirement[];
  decisions: Decision[];
  /** Current digests of registered tests, including tests the Worker source scan does not visit. */
  obligationTests?: ReadonlyMap<string, Digest>;
  facts: Map<string, SourceFact>;
  catalog: Catalog;
  inheritance: InheritanceTable;
  now: string;
}
