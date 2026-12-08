import { actionsOf, makeAction } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { evaluatePredicate } from "../changes/predicates.ts";
import { renderSummary } from "../report/markdown.ts";
import { ALL_RULES, hasCountedFail } from "../rules/index.ts";
import { type Command, runCommand, stateRootFor, summaryOf } from "./context.ts";
import { ledgerProblems, problemResult } from "./doctor.ts";

const base = (): Pick<CheckResult, "rule_version" | "rule_kind" | "evidence" | "inputs_digest" | "reused"> => ({ rule_version: 1, rule_kind: "deterministic", evidence: [], inputs_digest: digest(null), reused: false });

/**
 * check --full (spec §12): every decision, every manual reconsider-when condition and every fact that needs a
 * review. A manual condition is never passed silently: unless evaluatePredicate says it does not hold, it stays
 * unknown with an action for a person.
 * shortcut: nothing records a person's review of a manual condition yet, so this action recurs on every full review
 * and check --full stays blocked_on_human; upgrade once the coordinator defines where that review is stored. The condition's own text is agent-written, so it goes to untrusted[].
 */
function fullReview(m: Model): { overview: object; results: CheckResult[]; untrusted: Untrusted[] } {
  const results: CheckResult[] = [];
  const untrusted: Untrusted[] = [];
  for (const d of m.decisions) {
    for (const n of d.not_selected) {
      for (const p of n.reconsider_when) {
        if (!("manual" in p)) continue;
        const state = evaluatePredicate(p, d.deps, d.deps, m);
        const subject = `${d.id}#${n.candidate}`;
        const review = makeAction(`manual:${subject}`, {
          kind: "review_decision",
          actor: "user",
          blocking: [d.id],
          template: "manual_reconsider_condition",
          argv: ["decision", "review", d.id],
          doneWhen: `decision ${d.id} is reviewed again`,
        });
        results.push({
          ...base(),
          rule: "check.manual-condition",
          subject,
          status: state === "fired" ? "fail" : state === "not_fired" ? "pass" : "unknown",
          freshness: "current",
          provenance: "observed",
          severity: "medium",
          message:
            state === "fired"
              ? "A manual reconsider-when condition is marked as holding."
              : state === "not_fired"
                ? "A manual reconsider-when condition does not hold."
                : "A manual reconsider-when condition needs a person to judge it.",
          scope: { examined: [d.id], not_examined: [] },
          actions: state === "not_fired" ? [] : [review],
        });
        untrusted.push({ source: subject, provenance: "inferred", text: p.manual });
      }
    }
  }
  for (const f of m.facts.values()) {
    if (!f.needs_review || f.set_aside || f.retired) continue;
    const ready = f.freshness !== "unavailable" && f.freshness !== "stale";
    results.push({
      ...base(),
      rule: "sources.needs-review",
      subject: f.id,
      status: "unknown",
      freshness: f.freshness,
      provenance: "documented",
      severity: "low",
      message: ready
        ? "This source fact is flagged for review: its page or quote changed, or it was not reviewed yet."
        : f.freshness === "stale"
          ? "This source fact is flagged for review, but its quote was not found on its page. Retire it or re-verify it."
          : "This source fact is flagged for review, but it is currently unavailable. Refresh sources before reviewing it.",
      evidence: [{ type: "fact", id: f.id }],
      scope: { examined: [f.id], not_examined: [] },
      actions: [
        ready
          ? makeAction(`needs-review:${f.id}`, { kind: "ask_user", actor: "user", template: "fact_needs_review", argv: ["facts", "review", f.id], doneWhen: `fact ${f.id} no longer needs review` })
          : f.freshness === "stale"
            ? makeAction(`needs-review-retire:${f.id}`, { kind: "ask_user", actor: "user", blocking: [f.id], template: "fact_stale_retire", params: { fact: f.id }, argv: ["facts", "retire", f.id, "--reason", "<why>"], doneWhen: `fact ${f.id} is retired or verified current again` })
            : makeAction(`needs-review-sync:${f.id}`, { kind: "ask_user", actor: "agent", template: "source_sync_needed", params: { fact: f.id }, argv: ["sources", "sync"], doneWhen: `fact ${f.id} is current and ready for review` }),
      ],
    });
  }
  const overview = {
    full_review: {
      decisions: m.decisions.map((d) => ({ id: d.id, key: d.key, status: d.status, review: d.review, revision: d.revision })),
      manual_conditions: untrusted.length,
      facts_needing_review: results.filter((r) => r.rule === "sources.needs-review").length,
    },
  };
  return { overview, results, untrusted };
}

function configQueueUntrusted(model: Model | null, results: readonly CheckResult[]): Untrusted[] {
  const cfg = model?.config;
  if (!cfg) return [];
  const seen = new Set<string>();
  const out: Untrusted[] = [];
  const push = (source: string, text: string | null) => {
    if (!text) return;
    const key = `${source}\0${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ source, provenance: "observed", text });
  };
  for (const r of results) {
    if (r.rule !== "queues.consumer-dlq") continue;
    for (const a of r.actions) {
      const ei = a.why.params.env_index;
      const ci = a.why.params.consumer_index;
      const configPath = typeof a.why.params.config_path === "string" ? a.why.params.config_path : "queues.consumers";
      if (typeof ei !== "number" || typeof ci !== "number") continue;
      const env = cfg.environments[ei];
      const consumer = env?.queue_consumers[ci];
      if (!env || !consumer) continue;
      push(`config ${cfg.file}#${configPath}.env`, env.name);
      push(`config ${cfg.file}#${configPath}.queue`, consumer.queue);
      push(`config ${cfg.file}#${configPath}.dead_letter_queue`, consumer.dead_letter_queue);
    }
  }
  return out;
}

/**
 * flareplan check: re-snapshots the code and recomputes only the rules whose inputs changed.
 * --changed lists only the results recomputed in this run; exit code, actions and summary still count every result.
 */
export const check: Command = (argv, ctx) =>
  runCommand(ctx, "check", argv, { strict: "boolean", changed: "boolean", full: "boolean" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const root = await stateRootFor(flags, ctx);
    // A ledger file edited by hand is reported, not trusted. One that cannot be read at all stops the model load.
    const problems = await ledgerProblems(root);
    const found = problems.map((p) => problemResult(p.problem, p.path));
    const model = problems.some((p) => p.problem === "bad_schema" || p.problem === "bad_id" || p.problem === "unreadable" || p.problem === "missing_event") ? null : await loadModel(root, { now: ctx.now });
    const checks = model ? await runChecks(model, ALL_RULES, fileCheckCache(root)) : [];
    const full = flags.full === true && model ? fullReview(model) : null;
    const all = [...found, ...checks, ...(full?.results ?? [])];
    const shown = flags.changed === true ? all.filter((r) => !r.reused) : all;
    const actions = actionsOf(all);
    const untrusted = [...(full?.untrusted ?? []), ...configQueueUntrusted(model, shown)];
    const overview = full ? [full.overview] : [];
    const note = flags.changed === true ? `; showing ${shown.length} changed of ${all.length}` : "";
    const stopped = model ? "" : "ledger unreadable, no rule ran: ";
    return {
      parts: {
        results: [...overview, ...shown],
        actions,
        errors: [],
        untrusted,
        summary: `${stopped}${summaryOf(all, actions)}${note}`,
        // A tampered or unreadable ledger fails the gate whatever --strict says: it is not a rule with a maturity.
        failed: hasCountedFail(all, flags.strict === true) || found.length > 0,
      },
      render: renderSummary,
    };
  });
