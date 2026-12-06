import { makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Action, Envelope, Untrusted } from "../core/schema/actions.ts";
import type { UsageInput } from "../core/schema/inputs.ts";
import { estimateAccountCost, missingUsageMetrics, type Scenario, totalOf } from "../cost/estimate.ts";
import { loadPrices } from "../cost/prices.ts";
import { DEFAULT_USAGE_REL, projectsOfAccount, readUsage, UNREGISTERED_USAGE_FILE } from "../cost/usage.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const SCENARIOS: Scenario[] = ["low", "mid", "high"];

/** flareplan cost [--account]: a price-list estimate from usage.yaml; never an invoice (spec §11, §17). */
export const cost: Command = (argv, ctx) =>
  runCommand(ctx, "cost", argv, { account: "boolean" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const root = await stateRootFor(flags, ctx);
    const account = flags.account === true;
    const acct = account ? await projectsOfAccount(root.repo) : null;
    if (account && !acct) {
      throw new FlareplanError("E_NOT_FOUND", { path: "registry.json", expected: "this repository registered under an account label", got: "unregistered" });
    }

    const members = acct ? acct.projects : [{ project: "this repository", repo: root.repo }];
    const supplied: { index: number; usage: UsageInput }[] = [];
    const missing: number[] = [];
    for (const [i, m] of members.entries()) {
      // This repository may keep its state elsewhere (--state-dir); the others are looked up in their default place.
      // Another project's whole path is checked from its repository, so a symlinked .flareplan or inputs there is refused.
      const u = m.repo === root.repo ? await readUsage(root.inputs) : await readUsage(m.repo, DEFAULT_USAGE_REL);
      if (u) supplied.push({ index: i + 1, usage: u });
      else missing.push(i + 1);
    }
    const usages = supplied.map((x) => x.usage);
    const unregistered = account ? await readUsage(root.inputs, UNREGISTERED_USAGE_FILE) : null;
    const inputs = unregistered === null ? usages : [...usages, unregistered];
    const plans = [...new Set(inputs.map((u) => u.plan))];
    if (plans.length > 1) throw new FlareplanError("E_VALIDATION", { path: "usage.yaml", expected: "one plan per account", got: "plans_differ" });
    const plan = plans[0] ?? "paid";
    // Without a usage.yaml nothing states the plan; paid is a default, and the result says so.
    const planAssumed = plans.length === 0;

    const scope = ["repo", "state-dir"].flatMap((flag) => typeof flags[flag] === "string" ? [`--${flag}=${flags[flag]}`] : []);
    const retry = ["cost", ...(account ? ["--account"] : []), ...scope];
    const actions: Action[] = missing.map((index) =>
      makeAction(`cost.usage-missing:${index}`, {
        kind: "ask_user",
        actor: "agent",
        template: "cost.usage_missing",
        params: { project_index: index },
        options: [`Supply low, mid and high usage for project ${index} in .flareplan/inputs/usage.yaml, or in the selected state directory's inputs/usage.yaml for this project.`],
        argv: retry,
        doneWhen: "the project's usage.yaml exists and gives its usage",
      }),
    );
    if (account && unregistered === null) {
      actions.push(makeAction("cost.unregistered-usage", {
        kind: "ask_user", actor: "user", template: "cost.unregistered_usage_missing", argv: retry,
        options: [`Add ${UNREGISTERED_USAGE_FILE} beside this project's usage.yaml, with low, mid and high usage for all unregistered Workers. Use 0 only for known zero usage.`],
        doneWhen: "the usage of unregistered Workers is supplied",
      }));
    }
    const untrusted: Untrusted[] = acct ? [
      { source: "cost account label", provenance: "observed", text: acct.label },
      ...members.map((m, i) => ({ source: `cost project ${i + 1}`, provenance: "observed" as const, text: m.project })),
    ] : [];
    const prices = loadPrices();
    const results = SCENARIOS.map((scenario) => {
      const est = estimateAccountCost({ plan, projects: usages, unregistered, candidate: null, scenario });
      const omitted = supplied.map(({ index, usage }) => ({ project_index: index, metrics: missingUsageMetrics(usage, scenario) }))
        .filter(({ metrics }) => metrics.length > 0);
      const unregisteredOmissions = unregistered === null ? [] : missingUsageMetrics(unregistered, scenario);
      for (const { project_index, metrics } of omitted) {
        actions.push(makeAction(`cost.usage-metrics:${project_index}:${scenario}`, {
          kind: "ask_user", actor: "user", template: "cost.usage_metrics_missing", argv: retry,
          params: { project_index, scenario, metrics: metrics.join(",") },
          options: [`Fill project ${project_index}'s ${scenario} scenario in usage.yaml for ${metrics.join(", ")}. Use 0 only for known zero usage.`],
          doneWhen: "the listed metrics have explicit usage values for the project and scenario",
        }));
      }
      if (unregisteredOmissions.length > 0) {
        actions.push(makeAction(`cost.unregistered-usage:${scenario}`, {
          kind: "ask_user", actor: "user", template: "cost.unregistered_usage_metrics_missing", argv: retry,
          params: { scenario, metrics: unregisteredOmissions.join(",") },
          options: [`Fill the ${scenario} scenario in ${UNREGISTERED_USAGE_FILE} for ${unregisteredOmissions.join(", ")}. Use 0 only for known zero usage.`],
          doneWhen: "the listed metrics have explicit usage values for unregistered Workers",
        }));
      }
      const notes = [...est.notes];
      if (!account) notes.push("allowances are applied as if this project were alone on its account; use --account for the shared view");
      if (planAssumed) notes.push("plan assumed to be paid: no usage.yaml states the plan");
      if (missing.length > 0) notes.push(`${missing.length} project(s) have no usage.yaml and are not counted`);
      return {
        kind: "cost",
        scope: account ? "account" : "project",
        scenario,
        plan,
        plan_basis: planAssumed ? "assumed_paid" : "usage.yaml",
        projects: members.length,
        // Public price list applied to usage the user gave: an estimate or a projection, never a bill.
        estimate_kind: inputs.length > 0 && inputs.every((u) => u.provenance === "observed") ? "projection_from_observed_usage" : "list_price_estimate",
        base: est.base,
        subscription_usd: plan === "paid" ? prices.subscription.paid_usd_per_month : null,
        total_usd: totalOf(est.base),
        total_scope: "priced_metrics_only",
        total_complete: est.uncomputed.length === 0 && missing.length === 0 && omitted.length === 0 &&
          (!account || (unregistered !== null && unregisteredOmissions.length === 0)),
        limits_exceeded: est.limits_exceeded,
        uncomputed: est.uncomputed,
        notes,
        price_table_as_of: prices.as_of,
      };
    });
    const mid = results.find((r) => r.scenario === "mid");
    return {
      parts: {
        results,
        actions,
        errors: [],
        untrusted,
        summary: `${account ? "account" : "project"}, ${plan}, ${usages.length} of ${members.length} usage files; mid: ${mid?.limits_exceeded.length ?? 0} limits exceeded, ${mid?.uncomputed.length ?? 0} metrics not computed`,
      },
      render: renderCost,
    };
  });

function renderCost(env: Envelope): string {
  const out = [`${env.command}: ${env.state} - ${env.summary}`];
  for (const r of env.results as { scenario: string; base: { metric: string; usage: number; included: number; billable: number; price: number | null; scope_basis: string }[]; total_usd: number; limits_exceeded: { metric: string; period: string }[]; uncomputed: string[]; notes: string[] }[]) {
    out.push(`[${r.scenario}] total (listed metrics only): $${r.total_usd.toFixed(2)}`);
    for (const l of r.base) out.push(`  ${l.metric}: usage ${l.usage}, included ${l.included}, billable ${l.billable}, ${l.price === null ? "no price" : `$${l.price.toFixed(2)}`} (scope ${l.scope_basis})`);
    for (const e of r.limits_exceeded) out.push(`  over the ${e.period} limit: ${e.metric}`);
    if (r.uncomputed.length > 0) out.push(`  not computed: ${r.uncomputed.join(", ")}`);
  }
  const notes = new Set((env.results as { notes: string[] }[]).flatMap((r) => r.notes));
  for (const n of notes) out.push(`note: ${n}`);
  for (const a of env.actions) {
    out.push(`next (${a.actor}): ${a.do.argv.join(" ")}`);
    out.push(...(a.options ?? []));
  }
  for (const u of env.untrusted) out.push(`untrusted [${u.source}] ${u.text}`);
  return out.join("\n");
}
