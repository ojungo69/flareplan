import { openLedger } from "../core/ledger.ts";
import { syncSources } from "./sources.ts";
import { actionsOf, makeAction, reviewSourceAction } from "../core/actions.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { ALL_RULES } from "../rules/index.ts";
import { isMainSubject } from "../rules/binding-declared-vs-used.ts";
import { configSubjectsUntrusted, pushUnlisted } from "../rules/config-untrusted.ts";
import { FlareplanError } from "../core/errors.ts";
import { printEnvelope } from "../core/output.ts";
import { redactField } from "../core/redact.ts";
import type { Action, Envelope, Untrusted } from "../core/schema/actions.ts";
import { UNSAFE_CHARS } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { ChangeImpact } from "../core/schema/records.ts";
import { computeImpacts, notifyingImpacts, statusSubjects } from "../changes/impact.ts";
import { decisionUpdates } from "../changes/decision-updates.ts";
import { productStatusGaps } from "../changes/predicates.ts";
import { suppressionRecovery } from "../changes/suppress.ts";
import { AccountRegistryUnreadableError, loadLatestAccountSnapshot } from "../collect/account/store.ts";
import { DIRECTORY_URL } from "../discover/directory.ts";
import { directoryView, indexHealth, type DirectoryState } from "../discover/listing-changes.ts";
import { readProductIndex } from "../discover/product-index.ts";
import { unclassifiedProducts } from "../discover/discover.ts";
import { type Command, type Flags, runCommand, stateRootFor } from "./context.ts";
import { publicationFlags, publicationOptions, publicationQuery, publicationResults } from "./publications.ts";
import { VERDICTS } from "./change.ts";

function researchOptions(flags: Flags) {
  const query = publicationQuery(flags);
  const options = publicationOptions(flags);
  const offline = flags.offline === true;
  const refresh = flags["refresh-sources"] === true;
  if (offline && query !== undefined) throw new FlareplanError("E_VALIDATION", { path: "--offline", expected: "run changes online to read current announcements" });
  if (offline && refresh) throw new FlareplanError("E_VALIDATION", { path: "--offline", expected: "run changes online to refresh source facts" });
  return { query, options, offline, refresh };
}

function triageActions(open: readonly ChangeImpact[]): Action[] {
  return open.map((i) =>
    makeAction(i.id, {
      kind: "triage_change",
      actor: "agent",
      blocking: [i.id, i.decision],
      template: "changes.triage",
      params: { impact: i.id, decision: i.decision },
      argv: ["change", "triage", i.id, "--verdict", `<${VERDICTS.join("|")}>`],
      options: [...VERDICTS],
      doneWhen: "the impact is triaged",
    }),
  );
}

type SourceSync = Awaited<ReturnType<typeof syncSources>>;

function sourceActions(model: Model, sync: SourceSync | undefined): Action[] {
  const followups = sync?.actions ?? [];
  const coveredFacts = new Set(followups.flatMap(action => action.blocking));
  const actions = [...followups];
  for (const { id } of sync?.results ?? []) {
    const fact = model.facts.get(id);
    if (!fact || fact.retired || fact.set_aside || coveredFacts.has(id)) continue;
    if (fact.freshness === "current" && fact.needs_review) actions.push(reviewSourceAction(id, [id]));
    if (fact.freshness !== "unavailable" && fact.freshness !== "stale") continue;
    actions.push(makeAction(`changes.refresh:${id}`, {
      kind: "fetch_source", actor: "either", blocking: [id], template: "fact_not_current", params: { fact: id },
      argv: ["changes", "--refresh-sources"],
      options: ["Retry after checking the source. If its passage is gone, a person can retire the fact and update the citation."],
      doneWhen: `fact ${id} is current or retired and replaced in the relevant decisions`,
    }));
  }
  for (const action of actionsOf(model.decisions.flatMap(d => productStatusGaps(d, model)))) {
    // A failed refresh can already have a specific recovery step for this reference.
    const covered = actions.find(a => a.blocking.some(id => id.startsWith("SF-") && action.blocking.includes(id)));
    if (covered) covered.blocking = [...new Set([...covered.blocking, ...action.blocking])];
    else actions.push(action);
  }
  return actions;
}

/**
 * flareplan changes (spec §12): records the impact of changed facts, requirements, code and catalog status on
 * decisions, and lists Directory products the catalog does not know. No semantic judgement; it runs unattended.
 */
export const changes: Command = (argv, ctx) =>
  runCommand(ctx, "changes", argv, { ...publicationFlags, "refresh-sources": "boolean", grep: "string", offline: "boolean" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ").slice(0, 80) });
    const { query, options, offline, refresh } = researchOptions(flags);
    const root = await stateRootFor(flags, ctx);
    const { account, repair } = await loadLatestAccountSnapshot(root).then((account) => ({ account, repair: null })).catch((error: unknown) => {
      if (!(error instanceof AccountRegistryUnreadableError)) throw error;
      return { account: null, repair: error.repair };
    });
    const sync = refresh ? await syncSources(await openLedger(root), ctx) : undefined;
    const model = await loadModel(root, { now: ctx.now, account });
    // Missing account evidence here is a registry problem: defer only account-dependent rules while preserving their prior baselines.
    const deferredRules = repair ? new Set(ALL_RULES.filter((r) => r.reads.includes("account")).map((r) => r.id)) : undefined;
    const rulesToRun = deferredRules ? ALL_RULES.filter((r) => !deferredRules.has(r.id)) : ALL_RULES;
    const results = await runChecks(model, rulesToRun, fileCheckCache(root));
    const created = await computeImpacts(root, model, ctx.now, results, deferredRules);
    const { open, suppressionsInvalid } = await notifyingImpacts(root, model, ctx.now);
    const watch = decisionUpdates(model, ctx.now, query);
    const [index, snapshot, publications] = await Promise.all([
      readProductIndex(ctx.fetcher, { offline, now: ctx.now }), readProductIndex(ctx.fetcher, { offline: true, now: ctx.now }),
      publicationResults(ctx, query, ["changes"], options, watch?.visit),
    ]);
    const { state, entries } = directoryView(index);
    const listing_changes = { baseline_at: snapshot.sources[0]!.as_of, ...indexHealth(snapshot, index) };
    const fresh = unclassifiedProducts(entries, model.catalog);

    const actions = triageActions(open);
    actions.push(...sourceActions(model, sync));
    if (repair) actions.push(repair);
    if (suppressionsInvalid) actions.push(suppressionRecovery());
    if (state.status === "unavailable") {
      actions.push(makeAction("directory", { kind: "fetch_source", actor: "agent", template: "changes.directory-unavailable", params: { reason: state.reason }, argv: ["changes"], doneWhen: "directory.status is ok" }));
    }
    if (!offline && state.status !== "unavailable" && !listing_changes.healthy) {
      actions.push(makeAction("indexes", { kind: "fetch_source", actor: "agent", template: "changes.index-coverage", params: {},
        argv: ["products", "list"], options: ["Check the per-source counts and layout before interpreting missing entries."],
        doneWhen: "the affected public index is readable and any change in its listing layout is verified" }));
    }
    // Directory names are third-party text: they stay in the data and in untrusted[], never in an Action.
    const untrusted: Untrusted[] = fresh.map((p) => ({ source: `directory:${DIRECTORY_URL}`, provenance: "documented", text: p.name }));
    // A manual condition's text is the agent's own words, shown in the impact's trigger: mark it as check --full does.
    for (const i of open) if ("manual" in i.trigger) untrusted.push({ source: `${i.id}#trigger`, provenance: "inferred", text: i.trigger.manual.slice(0, 300) });
    // A rule status trigger copies the result's subject, which may be made of config strings (decision 16, issue #14).
    // One the config no longer builds is listed as it is stored, unless its decision follows it (an ID, a code key or a
    // repository path, which results show as identifiers).
    const decisions = new Map(model.decisions.map((d) => [d.id, d]));
    const triggers = open.flatMap((impact) =>
      "rule_status_changed" in impact.trigger && impact.trigger.rule_status_changed.subject !== undefined
        ? [{ impact, rule: impact.trigger.rule_status_changed.rule, subject: impact.trigger.rule_status_changed.subject }]
        : [],
    );
    pushUnlisted(
      untrusted,
      configSubjectsUntrusted(model, triggers, ({ impact, subject }) => {
        // A subject FlarePlan builds by position holds no config string.
        if (isMainSubject(subject)) return [];
        const d = decisions.get(impact.decision);
        return d && statusSubjects(d, model).has(subject) ? [] : [{ source: `${impact.id}#trigger`, provenance: "inferred", text: subject }];
      }),
    );
    const refreshed = sync ? ` ${sync.summary}.` : "";
    const reviews = watch?.report(index, publications.fields.updates?.sources, options.publicationOffset, untrusted, actions);
    return {
      parts: {
        results: [...open, { directory: { ...state, basis: "catalog" }, unclassified_products: fresh.map((p) => p.slug), listing_changes, ...(sync ? { source_refresh: { checked_at: ctx.now, facts: sync.results } } : {}), ...publications.fields, ...reviews }],
        actions: [...actions, ...publications.actions],
        errors: [],
        untrusted: [...untrusted, ...publications.untrusted],
        summary: `new impacts ${created.length}, open ${open.length}, directory ${state.status}, unclassified ${fresh.length}, actions ${actions.length + publications.actions.length}.${repair ? " Account registry unreadable; account-dependent rule status comparison deferred." : ""} Directory diff is against the catalog.${refreshed}${publications.summary}`,
      },
      render: renderChanges,
    };
  });

const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");

function renderChanges(env: Envelope): string {
  const lines = [printEnvelope(env, "text").trimEnd()];
  for (const r of env.results as (ChangeImpact | { directory: DirectoryState })[]) {
    if (!("trigger" in r) || !("rule_status_changed" in r.trigger)) continue;
    const { rule, subject, from, to } = r.trigger.rule_status_changed;
    if (subject !== undefined) lines.push(`${r.id} ${redactField(rule)} on ${redactField(subject)}: ${from} → ${to}`.replace(UNSAFE, ""));
  }
  return lines.join("\n");
}
