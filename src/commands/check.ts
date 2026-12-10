import { codeSnapshotUntrusted } from "../collect/code/snapshot.ts";
import { actionsOf, makeAction } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { openLedger } from "../core/ledger.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import type { Model } from "../core/schema/model.ts";
import type { ChangeImpact, CheckResult, Decision } from "../core/schema/records.ts";
import { evaluateCondition, manualHoldsDigest, type PredicateStatus } from "../changes/predicates.ts";
import { renderSummary } from "../report/markdown.ts";
import { ALL_RULES, hasCountedFail } from "../rules/index.ts";
import { configMainUntrusted } from "../rules/binding-declared-vs-used.ts";
import { doClassUntrusted } from "../rules/do-class-declaration.ts";
import { scanGapUntrusted, staleDepsUntrusted } from "../rules/heuristic-support.ts";
import { configQueueUntrusted } from "../rules/queues-consumer-dlq.ts";
import { type Command, runCommand, stateRootFor, summaryOf } from "./context.ts";
import { ledgerProblems, problemResult } from "./doctor.ts";

const base = (): Pick<CheckResult, "rule_version" | "rule_kind" | "evidence" | "inputs_digest" | "reused"> => ({ rule_version: 1, rule_kind: "deterministic", evidence: [], inputs_digest: digest(null), reused: false });

/** What the state of a manual reconsider-when condition means for its check result. */
const MANUAL_OUTCOME = {
  fired: { status: "fail", message: "A person judged this manual reconsider-when condition to hold." },
  not_fired: { status: "pass", message: "A person judged this manual reconsider-when condition not to hold." },
  not_evaluated: { status: "unknown", message: "A manual reconsider-when condition needs a person to judge it." },
} as const satisfies Record<PredicateStatus, { status: CheckResult["status"]; message: string }>;

/**
 * check --full (spec §12): every decision, every manual reconsider-when condition and every fact that needs a
 * review. A manual condition is never passed silently: only a person's judgment that is valid today (`decision judge`;
 * decision 1 of docs/superpowers/specs/2026-12-10-decisions.md) passes or fails it; without one it stays unknown, with
 * the command that records the judgment. The condition's own text is agent-written, so it goes to untrusted[].
 */
function fullReview(m: Model, impacts: readonly ChangeImpact[]): { overview: object; results: CheckResult[]; untrusted: Untrusted[] } {
  const results: CheckResult[] = [];
  const untrusted: Untrusted[] = [];
  // The impact of a candidate's current holds judgment, once triaged, has done what the reconsider Action asks.
  const triaged = (d: Decision, candidate: string, text: string) => {
    const held = manualHoldsDigest(d, candidate, text, m.now);
    return impacts.some((i) => i.decision === d.id && "manual" in i.trigger && i.trigger.manual === text && i.after === held && i.triage !== "open");
  };
  for (const d of m.decisions) {
    // A superseded or deprecated decision is not reconsidered (changes skips it too), so its conditions are not asked.
    if (d.status === "superseded" || d.status === "deprecated") continue;
    for (const n of d.not_selected) {
      let position = 0;
      for (const p of n.reconsider_when) {
        if (!("manual" in p)) continue;
        position += 1;
        const state = evaluateCondition(d, n.candidate, p, d.deps, d.deps, m);
        // One subject per condition: its 1-based position among the candidate's manual conditions, as `decision judge` takes it.
        const subject = `${d.id}#${n.candidate}#${position}`;
        const review = makeAction(`manual:${subject}`, {
          kind: "review_decision",
          actor: "user",
          blocking: [d.id],
          template: "manual_reconsider_condition",
          argv: ["decision", "judge", d.id, "--candidate", n.candidate, "--condition", String(position), "<--holds or --does-not-hold>"],
          options: ["--does-not-hold", "--holds"],
          doneWhen: `a person has judged condition ${position} of ${n.candidate} in ${d.id}, and the judgment is valid today`,
        });
        // A condition a person judged to hold is a reason to reconsider: `changes` records it as an impact to triage.
        const reconsider = makeAction(`manual-holds:${subject}`, {
          kind: "triage_change",
          actor: "agent",
          blocking: [d.id],
          template: "manual_condition_holds",
          argv: ["changes"],
          doneWhen: `the impact of condition ${position} of ${n.candidate} on ${d.id} is recorded and triaged`,
        });
        // Triage is the agent's verdict, not the person's: a held condition stays a fail until a person judges it again.
        const rejudge = makeAction(`manual-rejudge:${subject}`, {
          kind: "review_decision",
          actor: "user",
          blocking: [d.id],
          template: "manual_reconsider_condition",
          // Both verdicts, as for the first judgment: the person decides, and a condition that still holds keeps the fail.
          argv: ["decision", "judge", d.id, "--candidate", n.candidate, "--condition", String(position), "<--holds or --does-not-hold>"],
          options: ["--does-not-hold", "--holds"],
          doneWhen: `a person has judged condition ${position} of ${n.candidate} in ${d.id} again and it does not hold, or ${d.id} is superseded`,
        });
        // An unjudged condition asks a person to judge it; a held one asks for its impact to be triaged, then to be judged again.
        let actions: CheckResult["actions"] = [];
        if (state === "not_evaluated") actions = [review];
        else if (state === "fired") actions = [triaged(d, n.candidate, p.manual) ? rejudge : reconsider];
        results.push({
          ...base(),
          rule_version: 3,
          rule: "check.manual-condition",
          subject,
          status: MANUAL_OUTCOME[state].status,
          freshness: "current",
          provenance: "observed",
          severity: "medium",
          message: MANUAL_OUTCOME[state].message,
          scope: { examined: [d.id], not_examined: [] },
          actions,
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
          : "This source fact is flagged for review, but it is currently unavailable. Refresh sources before reviewing it, or retire it if the source is permanently gone.",
      evidence: [{ type: "fact", id: f.id }],
      scope: { examined: [f.id], not_examined: [] },
      actions: ready
        ? [makeAction(`needs-review:${f.id}`, { kind: "ask_user", actor: "user", template: "fact_needs_review", argv: ["facts", "review", f.id], doneWhen: `fact ${f.id} no longer needs review` })]
        : f.freshness === "stale"
          ? [makeAction(`needs-review-retire:${f.id}`, { kind: "ask_user", actor: "user", blocking: [f.id], template: "fact_stale_retire", params: { fact: f.id }, argv: ["facts", "retire", f.id, "--reason", "<why>"], doneWhen: `fact ${f.id} is retired or verified current again` })]
          : [
              makeAction(`needs-review-sync:${f.id}`, { kind: "ask_user", actor: "agent", template: "source_sync_needed", params: { fact: f.id }, argv: ["sources", "sync"], doneWhen: `fact ${f.id} is current and ready for review, or retired if permanently unavailable` }),
              makeAction(`needs-review-retire:${f.id}`, { kind: "ask_user", actor: "user", blocking: [f.id], template: "fact_unavailable_retire", params: { fact: f.id }, argv: ["facts", "retire", f.id, "--reason", "<why>"], doneWhen: `fact ${f.id} is retired or verified current again` }),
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
    const full = flags.full === true && model ? fullReview(model, await (await openLedger(root)).list("ChangeImpact")) : null;
    const all = [...found, ...checks, ...(full?.results ?? [])];
    const shown = flags.changed === true ? all.filter((r) => !r.reused) : all;
    const actions = actionsOf(all);
    const untrusted = [
      ...(full?.untrusted ?? []),
      ...configQueueUntrusted(model, actions),
      ...configMainUntrusted(model, actions),
      ...doClassUntrusted(model, actions),
      ...scanGapUntrusted(model, actions),
      ...staleDepsUntrusted(model, actions),
      ...codeSnapshotUntrusted(model?.code),
    ];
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
        // A tampered or unreadable ledger fails the gate whatever --strict says: it is not a rule with a maturity. Neither
        // is a fail a person recorded, a manual condition judged to hold (decision 17 of 2026-12-10-audit-decisions.md).
        failed: hasCountedFail(all, flags.strict === true) || found.length > 0 || all.some((r) => r.rule === "check.manual-condition" && r.status === "fail"),
      },
      render: renderSummary,
    };
  });
