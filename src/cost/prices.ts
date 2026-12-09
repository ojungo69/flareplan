import { readFileSync } from "node:fs";
import * as z from "zod";
import { MetricId } from "../core/schema/inputs.ts";

export { MetricId };

// catalog/prices.json (spec §11). Only values whose quote is in the seed facts; every entry cites fact ids.
export const Allowance = z
  .strictObject({
    metric: MetricId,
    plan: z.enum(["free", "paid"]),
    period: z.enum(["day", "month", "billing_cycle", "total"]),
    amount: z.number().nonnegative(),
    // Where the docs do not say the allowance is shared per account the basis is "inferred" (spec §11).
    scope: z.strictObject({ level: z.literal("account"), basis: z.enum(["documented", "inferred"]), fact_ids: z.array(z.string()) }),
    effect: z.enum(["hard_limit", "overage"]),
    unit_price: z.number().nonnegative().nullable(),
    unit: z.number().positive(),
    fact_ids: z.array(z.string()).min(1),
  })
  .refine((a) => a.scope.basis === "inferred" || a.scope.fact_ids.length > 0, { message: "a documented scope cites a fact", path: ["scope"] })
  .refine((a) => a.effect === "overage" || a.unit_price === null, { message: "a hard limit has no price", path: ["unit_price"] });
export type Allowance = z.infer<typeof Allowance>;

export const PriceTable = z.strictObject({
  as_of: z.string(),
  subscription: z.strictObject({ paid_usd_per_month: z.number(), fact_ids: z.array(z.string()).min(1) }),
  allowances: z.array(Allowance),
});
export type PriceTable = z.infer<typeof PriceTable>;

let cache: PriceTable | undefined;
/** Read once: the packaged table does not change while the tool runs. */
export function loadPrices(): PriceTable {
  cache ??= PriceTable.parse(JSON.parse(readFileSync(new URL("../../catalog/prices.json", import.meta.url), "utf8")));
  return cache;
}
