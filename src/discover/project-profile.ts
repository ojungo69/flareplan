import * as z from "zod";
import { shownAsIs } from "../core/output.ts";
import { readOrNull, safePath } from "../core/paths.ts";
import { readYaml } from "../core/schema/parse.ts";
import { isProductId } from "./product-id.ts";
import { buildCodeSnapshot } from "../collect/code/snapshot.ts";
import { loadRequirements, loadSettings } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import type { StateRoot } from "../core/paths.ts";
import { Scenario, type UsageInput } from "../core/schema/inputs.ts";
import { estimateAccountCost } from "../cost/estimate.ts";
import { readUsage } from "../cost/usage.ts";
import { loadCatalog } from "./catalog.ts";
import { capabilitiesSource } from "../protocol/requirements.ts";
import { environmentsDiffer, envProducts, productsInUse, unconfirmedProducts } from "./discover.ts";

export const productIds = z.array(z.string().max(500).refine(id => isProductId(id) && shownAsIs(id))).min(1).max(32)
  .refine(ids => new Set(ids).size === ids.length).optional();
export const profileFields = {
  workers_plan: z.enum(["free", "paid"]).optional(),
  zone_plan: z.enum(["free", "pro", "business", "enterprise"]).optional(),
  ga_only: z.boolean().optional().describe("Flag previews and unverified stages against a general-availability requirement."),
  current_products: productIds.describe("Distinct existing listing IDs such as workers, d1 or r2."),
};
const SavedProfile = z.strictObject({ version: z.literal(1), ...profileFields });

async function readProfile(root: StateRoot) {
  const path = "inputs/profile.yaml";
  const contents = await readOrNull(await safePath(root.root, path), 32 * 1024);
  if (contents === null) return null;
  const parsed = SavedProfile.safeParse(readYaml(contents, path).value);
  if (!parsed.success) throw new FlareplanError("E_VALIDATION", { path, expected: "version 1 with optional workers_plan, zone_plan, current_products and ga_only" });
  return parsed.data;
}

// A single project's monthly scenarios show pressure on a limit, never the remaining account quota.
function usageSummary(usage: UsageInput) {
  const scenarios = Object.fromEntries(Scenario.options.map(scenario => {
    const { limits_exceeded, uncomputed, base } = estimateAccountCost({
      scenario, plan: usage.plan, projects: [usage], unregistered: null, candidate: null,
    });
    return [scenario, {
      limits_exceeded, uncomputed,
      above_allowance: base.filter(line => line.billable > 0).map(({ metric, scope_basis, fact_ids }) => ({ metric, scope_basis, fact_ids })),
    }];
  }));
  return { provenance: usage.provenance, basis: "project_only_monthly_snapshot_daily_average", scenarios };
}

// The general input validator reports invalid values and key names. Advice only needs the file category.
async function privateRead<T>(path: string, input: Promise<T>): Promise<T> {
  try {
    return await input;
  } catch (error) {
    if (!(error instanceof FlareplanError)) throw error;
    throw new FlareplanError(error.code, { path, expected: "a readable, valid project input for this comparison" });
  }
}

function scanSummary(code: Awaited<ReturnType<typeof buildCodeSnapshot>>, catalog: ReturnType<typeof loadCatalog>) {
  const config = code.config;
  const detected = productsInUse({ code, config, catalog });
  const uncertain = unconfirmedProducts({ config }, detected);
  for (const env of config?.environments ?? []) {
    for (const slug of envProducts(env)) if (!detected.includes(slug)) uncertain.add(slug);
  }
  // A cron trigger is project evidence for the scheduler. It does not imply a Worker role in unrelated decisions.
  const environments = config?.environments ?? [];
  const scheduled = environments.filter(env => env.crons.length > 0);
  const unreadEnvironment = environments[0]?.unresolved.some(u => u.key === "env");
  const differentSchedules = scheduled.length > 0 && scheduled.length !== environments.length;
  if (scheduled.length) {
    if (!unreadEnvironment && !differentSchedules) detected.push("workers");
    else uncertain.add("workers");
  }
  const unresolved = config?.environments.reduce((n, env) => n + env.unresolved.length, 0) ?? 0;
  const skipped = code.scope.not_examined.length;
  const differing = environmentsDiffer({ config }) || differentSchedules;
  const partial = !config || config.dynamic.length > 0 || differing || unresolved > 0 || skipped > 0 || uncertain.size > 0;
  return {
  config: config ? "parsed" : "unavailable", files_read: code.files.length, skipped, unresolved, differing_environments: differing,
  partial, detected: detected.filter(id => !uncertain.has(id)), unconfirmed: [...uncertain],
  };
}

export async function projectProfile(root: StateRoot, now: string, id?: string) {
  const catalog = loadCatalog();
  const requirement = id ? (await privateRead("--requirement", loadRequirements(root, catalog, id)))[0] : undefined;
  const source = requirement ? await privateRead("--requirement", capabilitiesSource(root, requirement)) : null;
  if (id && !requirement) throw new FlareplanError("E_NOT_FOUND", { path: "--requirement", expected: "a recorded requirement ID in this project" });
  const settings = await privateRead("flareplan.yaml", loadSettings(root)).catch((error: unknown) => {
    if (error instanceof FlareplanError && error.code === "E_NOT_FOUND") return { project: "local" };
    throw error;
  });
  const saved = await privateRead("inputs/profile.yaml", readProfile(root));
  const usage = await privateRead("inputs/usage.yaml", readUsage(root.root, "inputs/usage.yaml"));
  if (saved?.workers_plan && usage && saved.workers_plan !== usage.plan) {
    throw new FlareplanError("E_VALIDATION", { path: "inputs/profile.yaml", expected: "the same Workers plan as inputs/usage.yaml" });
  }
  const code = await privateRead("--project", buildCodeSnapshot(root.repo, settings, now));
  const semantics = requirement?.input.semantics;
  return {
    requirement: source === "guessed" && requirement ? { ...requirement.input, capabilities: [] } : requirement?.input,
    workers_plan: usage?.plan ?? saved?.workers_plan, saved,
    summary: {
      requirement: id ?? null, capabilities_source: source,
      source_of_truth: semantics?.source_of_truth ?? null,
      external_writers: semantics?.external_writers?.length ?? null,
      slot_model: semantics?.slot_model ?? null,
      no_message_loss: semantics?.no_message_loss ?? null,
      ...scanSummary(code, catalog),
      usage: usage ? usageSummary(usage) : null,
    },
  };
}
