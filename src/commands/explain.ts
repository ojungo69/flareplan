import { absentWatchedPaths, pathOfCodeDep } from "../changes/predicates.ts";
import { codeSnapshotUntrusted } from "../collect/code/snapshot.ts";
import { makeAction } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import { containsHomePath } from "../core/paths.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import { CodeKey } from "../core/schema/common.ts";
import { localRuns, remoteAllowedUntrusted } from "../protocol/attest.ts";
import { allowedCodeGlob, entrypointLimitsWatch, inventoryLimitsWatch, matchesCodeGlob, normalizeCodeGlob } from "../protocol/code-watch.ts";
import { currentDeps, depFiles, explainDecision } from "../protocol/explain.ts";
import { pushUnlisted } from "../rules/config-untrusted.ts";
import { citeReview, codeScanGaps, obligationCurrent, staleCodeDeps, testChanged } from "../rules/heuristic-support.ts";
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
    const cur = currentDeps(d, m, files);
    const absent = await absentWatchedPaths(root, d, cur, m);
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
    const scannedFiles = new Set(m.code.files.map((f) => f.path));
    const obligationTests = new Set(d.obligations.flatMap((o) => (o.test?.file ? [normalizeCodeGlob(o.test.file) ?? o.test.file] : [])));
    const missingFactWatches = new Set(ex.reconsider_when.flatMap(({ status, predicate }) =>
      status === "not_evaluated" && "fact_changed" in predicate && !Object.hasOwn(d.deps.facts, predicate.fact_changed) ? [predicate.fact_changed] : []));
    const missingReqWatches = new Set(ex.reconsider_when.flatMap(({ status, predicate }) =>
      status === "not_evaluated" && "requirement_changed" in predicate && !Object.hasOwn(d.deps.requirements, predicate.requirement_changed) ? [predicate.requirement_changed] : []));
    const actions = [
      ...[...unknownGlobs].map(([glob, watchIndex]) => {
        const norm = normalizeCodeGlob(glob);
        const allowed = norm !== null && allowedCodeGlob(norm);
        const exactWatch = norm !== null && !/[*?[\\]/.test(norm);
        const matchedDeps = allowed ? Object.keys(d.deps.code).filter((k) => matchesCodeGlob(pathOfCodeDep(k), glob)) : [];
        const unverifiedPaths = [
          ...new Set(
            matchedDeps.flatMap((k) => {
              if (cur.code[k] !== undefined) return [];
              const p = pathOfCodeDep(k);
              if (absent.has(p)) return [];
              if (CodeKey.safeParse(k).success && scannedFiles.has(p)) return [];
              return [p];
            }),
          ),
        ].sort();
        const exactPlainDep = exactWatch && matchedDeps.some((k) => !CodeKey.safeParse(k).success);
        const scannedBaseline =
          d.deps.code_globs !== undefined &&
          Object.hasOwn(d.deps.code_globs, glob) &&
          d.deps.code_globs[glob] !== null &&
          d.deps.code_globs[glob] !== digest({});
        const individuallyTracked = exactPlainDep && (!scannedBaseline || (norm !== null && obligationTests.has(norm)));
        const entrypoint = allowed && !individuallyTracked && entrypointLimitsWatch(m, glob);
        const uninventoried = allowed && !entrypoint && !(exactWatch && matchedDeps.length > 0) && inventoryLimitsWatch(m, glob);
        const partial = allowed && !individuallyTracked && m.code.scope.not_examined.length > 0;
        const unreadable = allowed && !entrypoint && !uninventoried && !partial && unverifiedPaths.length > 0;
        let template = "code_watch_glob_invalid";
        let doneWhen = "The proposal replaces the invalid code_changed glob and review records the updated watch.";
        let argv: string[] = partial && !uninventoried ? ["inspect"] : ["review", "<proposal.json>", "--rebase"];
        let params: Record<string, string | number> = { decision: d.id, watch_index: watchIndex };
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
        } else if (unreadable) {
          template = "code_watch_dep_unreadable";
          argv = ["explain", d.id];
          params = { decision: d.id, watch_index: watchIndex, existing: d.id, expect_revision: d.revision };
          doneWhen = "Restore each unreadable watched file (including any registered test) as a regular readable file in the repository and re-run explain, or replace it in an update proposal for this decision and run review.";
          for (const [i, p] of unverifiedPaths.entries()) {
            untrusted.push({
              source: `${d.id}#reconsider_when[${watchIndex}].unreadable[${i}]`,
              provenance: "observed",
              text: p,
            });
          }
        } else if (allowed) {
          template = "code_watch_baseline_missing";
          doneWhen = "Review records a baseline for the watch against the current complete scan.";
        }
        return makeAction(`${d.id}:watch:${glob}`, {
          kind: "resolve_conflict", actor: "agent", blocking: [d.id],
          template,
          params,
          argv,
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
    const deadDecision = new Set(["rejected", "deprecated", "superseded"]);
    if (!deadDecision.has(d.status)) {
      const liveObls = d.obligations.filter((o) => o.candidate === d.selected && o.status !== "waived");
      const depDrift = staleCodeDeps(m, d);
      const hasStaleDeps = depDrift.missing.length > 0 || depDrift.changed.length > 0;
      const gaps = codeScanGaps(m.code);
      const hasUnexaminedDeps = depDrift.unexamined.length > 0;
      const effectiveGaps = gaps.length > 0 ? gaps : depDrift.unexamined;
      if (liveObls.length > 0 && !hasUnexaminedDeps && hasStaleDeps) {
        actions.push(
          makeAction(`${d.id}:obligations:stale-decision`, {
            kind: "resolve_conflict",
            actor: "agent",
            blocking: [d.id],
            template: "obligation_stale_decision",
            params: { existing: d.id, expect_revision: d.revision },
            argv: ["review", "<proposal.json>"],
            doneWhen: `Update decision.existing ${d.id} with expect_revision against the current code, then attest its open obligations again.`,
          }),
        );
        for (const [i, p] of [...depDrift.missing, ...depDrift.changed].entries()) {
          untrusted.push({ source: `${d.id}#stale_code_deps[${i}]`, provenance: "observed", text: p.slice(0, 300) });
        }
      } else {
        let gapsNoted = false;
        for (const [idx, o] of liveObls.entries()) {
          const hasPassingRun = o.last_run !== null && o.last_run.exit_code === 0 && o.last_run.tests_counted >= 1;
          const fresh = hasPassingRun && o.status === "passed" && o.strength === "strong" ? obligationCurrent(m, d, o, files) : null;
          if (!hasUnexaminedDeps && testChanged(m, o, files)) {
            actions.push(
              makeAction(`${d.id}:${o.id}:stale-test`, {
                kind: "resolve_conflict",
                actor: "agent",
                blocking: [d.id],
                template: "obligation_stale_decision",
                params: { existing: d.id, expect_revision: d.revision },
                argv: ["review", "<proposal.json>"],
                doneWhen: `Update decision.existing ${d.id} with expect_revision to register the current test for ${o.id}, then attest ${o.id} again.`,
              }),
            );
            untrusted.push({ source: `${d.id}#obligations[${idx}].test`, provenance: "observed", text: o.test.file.slice(0, 300) });
          } else if (fresh?.current === false && fresh.reason === "uncited") {
            // In obligationCurrent's order: attest again would change nothing, a review that cites the code does.
            actions.push(citeReview(d, o, fresh.subject));
          } else if (effectiveGaps.length > 0) {
            const uniqueGaps = [...new Set(effectiveGaps)];
            actions.push(
              makeAction(`${d.id}:${o.id}:scan-incomplete`, {
                kind: "ask_user",
                actor: "user",
                blocking: [d.id],
                template: "obligation_code_scan_incomplete",
                params: { gap_count: uniqueGaps.length, reason: "code_scan_incomplete" },
                argv: ["check"],
                doneWhen: `Restore readable, statically discoverable source for the ${uniqueGaps.length} skipped input(s), then attest ${o.id} again.`,
              }),
            );
            if (!gapsNoted) {
              gapsNoted = true;
              for (const [i, g] of uniqueGaps.entries()) {
                // Not clipped here: the envelope redacts the whole text before it clips it.
                if (!containsHomePath(g)) untrusted.push({ source: `${d.id}#scan_gaps[${i}]`, provenance: "observed", text: g });
              }
            }
          } else if (fresh?.current === false) {
            actions.push(
              makeAction(`${d.id}:${o.id}:stale`, {
                kind: "run_obligation",
                actor: "agent",
                blocking: [d.id],
                template: "obligation_stale",
                argv: ["attest", o.id],
                doneWhen: `${o.id} has a current passing run whose negative control fails as expected`,
              }),
            );
          }
        }
      }
    }
    // A run record keeps the binding names it was allowed to reach; the results show them. Each text once (decision 16).
    // One array, never spread into a call: a hand-edited record can hold more names than a call takes arguments.
    pushUnlisted(untrusted, [...ex.obligations.flatMap((o) => remoteAllowedUntrusted(o.id, o.last_run?.remote_allowed)), ...codeSnapshotUntrusted(m.code)]);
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
