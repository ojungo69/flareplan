import { absentWatchedPaths } from "../changes/predicates.ts";
import { makeAction } from "../core/actions.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import { localRuns } from "../protocol/attest.ts";
import { allowedCodeGlob, entrypointLimitsWatch, inventoryLimitsWatch } from "../protocol/code-watch.ts";
import { currentDeps, depFiles, explainDecision } from "../protocol/explain.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/** flareplan explain DEC: the decision's reasons, its reconsider-when conditions and its open obligations. */
export const explain: Command = (argv, ctx) =>
  runCommand(ctx, "explain", argv, {}, async ({ flags, positionals }) => {
    if (positionals.length !== 1) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan explain <DEC-…>", got: positionals.join(" ") || "missing" });
    const id = assertId(positionals[0]!, "DEC");
    const root = await stateRootFor(flags, ctx);
    const m = await loadModel(root, { now: ctx.now });
    const d = m.decisions.find((x) => x.id === id);
    if (!d) {
      const known = m.decisions.map((x) => x.id);
      throw new FlareplanError("E_NOT_FOUND", { path: "argv", expected: "a recorded decision ID", got: id, did_you_mean: didYouMean(id, known) });
    }
    const runs = d.obligations.flatMap((o) => (o.last_run ? [o.last_run.run] : []));
    const files = await depFiles(root, d, m);
    const absent = await absentWatchedPaths(root, d, currentDeps(d, m, files), m);
    const ex = explainDecision(d, m, { files, absent, localRuns: await localRuns(root, runs) });
    const n = (s: string) => ex.reconsider_when.filter((r) => r.status === s).length;
    const unknownGlobs = new Map<string, number>();
    for (const [index, { status, predicate }] of ex.reconsider_when.entries()) {
      if (status === "not_evaluated" && "code_changed" in predicate && !unknownGlobs.has(predicate.code_changed)) {
        unknownGlobs.set(predicate.code_changed, index);
      }
    }
    const untrusted: Untrusted[] = [...unknownGlobs].map(([glob, watchIndex]) => ({
      source: `${d.id}#reconsider_when[${watchIndex}]`,
      provenance: "inferred",
      text: glob,
    }));
    const missingFactWatches = new Set(ex.reconsider_when.flatMap(({ status, predicate }) =>
      status === "not_evaluated" && "fact_changed" in predicate && !Object.hasOwn(d.deps.facts, predicate.fact_changed) ? [predicate.fact_changed] : []));
    const missingReqWatches = new Set(ex.reconsider_when.flatMap(({ status, predicate }) =>
      status === "not_evaluated" && "requirement_changed" in predicate && !Object.hasOwn(d.deps.requirements, predicate.requirement_changed) ? [predicate.requirement_changed] : []));
    const actions = [
      ...[...unknownGlobs].map(([glob, watchIndex]) => {
        const allowed = allowedCodeGlob(glob);
        const entrypoint = allowed && entrypointLimitsWatch(m, glob);
        const uninventoried = allowed && !entrypoint && inventoryLimitsWatch(m, glob);
        const partial = allowed && m.code.scope.not_examined.length > 0;
        let template = "code_watch_glob_invalid";
        let doneWhen = "The proposal replaces the invalid code_changed glob and review records the updated watch.";
        if (entrypoint) {
          template = "code_watch_entrypoint_scan";
          const scan = partial ? "Use inspect to identify and resolve skipped inputs until it reports a complete scan. " : "Use inspect to identify the files the Worker scan covers. ";
          doneWhen = `${scan}Replace the glob with exact scanned paths and review to record their baselines. If additions outside that scan matter, record who will compare the matching files and when as a manual reconsideration condition.`;
        } else if (uninventoried) {
          template = "code_watch_uninventoried";
          doneWhen = "The code scan only inventories JS/TS source files and configured D1 migration SQL files. Replace this watch with scanned source/migration paths or exact scanned paths and review to record their baselines, or record a manual reconsideration condition.";
        } else if (partial) {
          template = "code_watch_partial_scan";
          doneWhen = "Inspect reports a complete scan of the watched code. Re-run explain to check the watch.";
        } else if (allowed) {
          template = "code_watch_baseline_missing";
          doneWhen = "Review records a baseline for the watch against the current complete scan.";
        }
        return makeAction(`${d.id}:watch:${glob}`, {
          kind: "resolve_conflict", actor: "agent", blocking: [d.id],
          template,
          params: { decision: d.id, watch_index: watchIndex },
          argv: partial && !uninventoried ? ["inspect"] : ["review", "<proposal.json>", "--rebase"],
          doneWhen,
        });
      }),
      ...[...missingFactWatches].map((fact) =>
        m.facts.has(fact)
          ? makeAction(`${d.id}:watch:fact:${fact}`, {
              kind: "resolve_conflict", actor: "agent", blocking: [d.id],
              template: "fact_watch_baseline_missing",
              params: { decision: d.id, fact },
              argv: ["review", "<proposal.json>", "--rebase"],
              doneWhen: `Review with --rebase records a baseline for ${fact} in ${d.id}.`,
            })
          : makeAction(`${d.id}:watch:fact:${fact}`, {
              kind: "resolve_conflict", actor: "agent", blocking: [d.id],
              template: "fact_watch_target_missing",
              params: { decision: d.id, fact, existing: d.id, expect_revision: d.revision },
              argv: ["review", "<proposal.json>"],
              doneWhen: `Restore ${fact} or replace or remove the fact_changed watch in an update proposal for ${d.id}, then run review.`,
            }),
      ),
      ...[...missingReqWatches].map((requirement) =>
        m.requirements.some((r) => r.id === requirement)
          ? makeAction(`${d.id}:watch:req:${requirement}`, {
              kind: "resolve_conflict", actor: "agent", blocking: [d.id],
              template: "requirement_watch_baseline_missing",
              params: { decision: d.id, requirement },
              argv: ["review", "<proposal.json>", "--rebase"],
              doneWhen: `Review with --rebase records a baseline for ${requirement} in ${d.id}.`,
            })
          : makeAction(`${d.id}:watch:req:${requirement}`, {
              kind: "resolve_conflict", actor: "agent", blocking: [d.id],
              template: "requirement_watch_target_missing",
              params: { decision: d.id, requirement, existing: d.id, expect_revision: d.revision },
              argv: ["review", "<proposal.json>"],
              doneWhen: `Restore ${requirement} or replace or remove the requirement_changed watch in an update proposal for ${d.id}, then run review.`,
            }),
      ),
    ];
    return {
      parts: {
        results: [ex],
        actions,
        errors: [],
        untrusted,
        summary: `${d.id}: ${d.status}, ${d.review}; reconsider-when: ${n("fired")} fired, ${n("not_fired")} not fired, ${n("not_evaluated")} not evaluated; ${ex.open_obligations.length} open obligations`,
      },
    };
  });
