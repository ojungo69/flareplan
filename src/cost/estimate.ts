import type { UsageInput } from "../core/schema/inputs.ts";
import { type Allowance, loadPrices, MetricId } from "./prices.ts";

export type Scenario = "low" | "mid" | "high";

export interface CostLine {
  metric: MetricId;
  usage: number;
  /** The allowance in the usage's own period: a daily allowance is shown as 30 days' worth. */
  included: number;
  billable: number;
  /** USD for this line; null when no price applies (hard limit, or no unit price). Never 0 for "unknown". */
  price: number | null;
  scope_basis: "documented" | "inferred";
  fact_ids: string[];
}

export interface CostEstimate {
  base: CostLine[];
  with_candidate: CostLine[] | null;
  incremental: number | null;
  /** What the usage given exceeds on its own. */
  limits_exceeded: { metric: MetricId; period: string }[];
  /** What only the candidate's added usage pushes over a limit; empty without a candidate. */
  candidate_limits_exceeded: { metric: MetricId; period: string }[];
  uncomputed: MetricId[];
  notes: string[];
}

const DAYS = 30;
const ALL = MetricId.options;

export const missingUsageMetrics = (usage: UsageInput, scenario: Scenario) =>
  ALL.filter((metric) => !Object.hasOwn(usage.scenarios[scenario], metric));

const sumUsage = (inputs: readonly UsageInput[], scenario: Scenario): Map<MetricId, number> => {
  const m = new Map<MetricId, number>();
  for (const u of inputs) for (const [k, v] of Object.entries(u.scenarios[scenario] ?? {})) m.set(k as MetricId, (m.get(k as MetricId) ?? 0) + (v as number));
  return m;
};

function lines(plan: "free" | "paid", usage: Map<MetricId, number>): { lines: CostLine[]; exceeded: CostEstimate["limits_exceeded"]; unpriced: MetricId[] } {
  const table = loadPrices().allowances;
  const out: CostLine[] = [];
  const exceeded: CostEstimate["limits_exceeded"] = [];
  const unpriced: MetricId[] = [];
  for (const [metric, used] of usage) {
    const al: Allowance | undefined = table.find((a) => a.metric === metric && a.plan === plan);
    if (!al) {
      unpriced.push(metric);
      continue;
    }
    const included = al.period === "day" ? al.amount * DAYS : al.amount;
    const billable = Math.max(0, used - included);
    if (al.effect === "hard_limit" && billable > 0) exceeded.push({ metric, period: al.period });
    const price = al.effect === "overage" && al.unit_price !== null ? (billable / al.unit) * al.unit_price : null;
    if (al.effect === "overage" && al.unit_price === null) unpriced.push(metric);
    out.push({ metric, usage: used, included, billable, price, scope_basis: al.scope.basis, fact_ids: [...new Set([...al.fact_ids, ...al.scope.fact_ids])] });
  }
  return { lines: out, exceeded, unpriced };
}

const total = (l: CostLine[]) => l.reduce((s, x) => s + (x.price ?? 0), 0);

/**
 * Sums every project first, then applies each allowance once for the account (spec §11).
 * Usage values are monthly totals (stored amounts for *_storage_gb). A metric nobody gave usage for, or one with
 * no allowance or price, is listed as uncomputed, never costed as 0. Daily allowances are compared with a 30-day
 * average, so a peak day above the cap cannot be seen from monthly usage.
 */
export function estimateAccountCost(input: {
  plan: "free" | "paid";
  projects: UsageInput[];
  unregistered: UsageInput | null;
  candidate: UsageInput | null;
  scenario: Scenario;
}): CostEstimate {
  const { plan, scenario } = input;
  const registered = [...input.projects, ...(input.unregistered ? [input.unregistered] : [])];
  const usage = sumUsage(registered, scenario);
  const base = lines(plan, usage);
  const withC = input.candidate ? lines(plan, sumUsage([...registered, input.candidate], scenario)) : null;

  const given = new Set([...usage.keys(), ...(withC ? sumUsage([input.candidate as UsageInput], scenario).keys() : [])]);
  const unpriced = new Set([...base.unpriced, ...(withC?.unpriced ?? [])]);
  const uncomputed = ALL.filter((m) => !given.has(m) || unpriced.has(m));

  const notes: string[] = [];
  if (!input.unregistered) notes.push("usage of Workers not registered under this account is not included, but they use the same allowances");
  if (plan === "free") {
    notes.push("free plan: usage above a daily limit is refused, not billed, so no price is shown for it");
    notes.push("daily limits are compared with monthly usage divided by 30; a peak day may exceed a limit that this does not show");
  }
  if (base.lines.some((l) => l.scope_basis === "inferred")) notes.push("allowances marked inferred are assumed to be shared per account; the docs do not say so");
  for (const m of ALL) {
    const n = input.projects.filter((p) => m in (p.scenarios[scenario] ?? {})).length;
    if (n > 0 && n < input.projects.length) notes.push(`${m} is given by ${n} of ${input.projects.length} projects; the others are not counted as 0`);
  }

  const candidate_limits_exceeded = (withC?.exceeded ?? []).filter((e) => !base.exceeded.some((x) => x.metric === e.metric && x.period === e.period));
  // The increase is only a number when every metric the candidate touches has a price.
  const candidateMetrics = input.candidate ? Object.keys(input.candidate.scenarios[scenario] ?? {}) : [];
  const incremental =
    withC && plan === "paid" && candidateMetrics.every((m) => !unpriced.has(m as MetricId)) ? total(withC.lines) - total(base.lines) : null;
  return { base: base.lines, with_candidate: withC?.lines ?? null, incremental, limits_exceeded: base.exceeded, candidate_limits_exceeded, uncomputed, notes };
}

export { total as totalOf };
