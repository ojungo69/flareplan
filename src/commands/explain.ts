import { absentWatchedPaths } from "../changes/predicates.ts";
import { makeAction } from "../core/actions.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { localRuns } from "../protocol/attest.ts";
import { allowedCodeGlob, entrypointLimitsWatch } from "../protocol/code-watch.ts";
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
    const unknownGlobs = new Set(ex.reconsider_when.flatMap(({ status, predicate }) => status === "not_evaluated" && "code_changed" in predicate ? [predicate.code_changed] : []));
    const actions = [...unknownGlobs].map((glob) => {
      const allowed = allowedCodeGlob(glob);
      const entrypoint = allowed && entrypointLimitsWatch(m, glob);
      const partial = allowed && m.code.scope.not_examined.length > 0;
      let template = "code_watch_glob_invalid";
      let doneWhen = "The proposal replaces the invalid code_changed glob and review records the updated watch.";
      if (entrypoint) {
        template = "code_watch_entrypoint_scan";
        const scan = partial ? "Use inspect to identify and resolve skipped inputs until it reports a complete scan. " : "Use inspect to identify the files the Worker scan covers. ";
        doneWhen = `${scan}Replace the glob with exact scanned paths and review to record their baselines. If additions outside that scan matter, record who will compare the matching files and when as a manual reconsideration condition.`;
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
        params: { decision: d.id },
        argv: partial ? ["inspect"] : ["review", "<proposal.json>", "--rebase"],
        doneWhen,
      });
    });
    return {
      parts: {
        results: [ex],
        actions,
        errors: [],
        summary: `${d.id}: ${d.status}, ${d.review}; reconsider-when: ${n("fired")} fired, ${n("not_fired")} not fired, ${n("not_evaluated")} not evaluated; ${ex.open_obligations.length} open obligations`,
      },
    };
  });
