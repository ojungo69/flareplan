import { actionsOf } from "../core/actions.ts";
import { codeSnapshotUntrusted } from "../collect/code/snapshot.ts";
import { fileCheckCache, loadModel, loadSettings, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { stringifyRedactedJson } from "../core/output.ts";
import { redactOutput } from "../core/redact.ts";
import { localRuns } from "../protocol/attest.ts";
import { renderReportHtml } from "../report/html.ts";
import { buildReport, renderReportMarkdown } from "../report/report.ts";
import { ALL_RULES, hasCountedFail } from "../rules/index.ts";
import { configMainUntrusted } from "../rules/binding-declared-vs-used.ts";
import { doClassUntrusted } from "../rules/do-class-declaration.ts";
import { scanGapUntrusted, staleDepsUntrusted } from "../rules/heuristic-support.ts";
import { configQueueUntrusted } from "../rules/queues-consumer-dlq.ts";
import type { Untrusted } from "../core/schema/actions.ts";
import { type Command, langOf, runCommand, stateRootFor } from "./context.ts";
import { ledgerProblems, problemResult } from "./doctor.ts";

const FORMATS = ["md", "json", "html"];

/**
 * flareplan report [--format md|json|html] [--lang ja|en]. A view of the records and the current check results; it
 * runs no new account or network call. Its envelope carries the same Actions as check without --full and exits as it
 * does: 4 while Actions remain (unless --allow-needs), else 1 for a counted fail, else 0. The results --full adds (each
 * decision, the manual conditions, the facts that need a review) are not in it. The report is printed either way
 * (decision 18 of docs/superpowers/specs/2026-12-10-audit-decisions.md).
 */
export const report: Command = (argv, ctx) =>
  runCommand(ctx, "report", argv, { format: "string" }, async ({ flags, positionals, known }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const format = typeof flags.format === "string" ? flags.format : "md";
    if (!FORMATS.includes(format)) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "--format md, json or html", got: format, allowed: FORMATS });
    }
    const lang = langOf(flags);
    const root = await stateRootFor(flags, ctx);
    // Same order as check: a hand-edited or unreadable ledger is listed, and a broken one stops the model load.
    const problems = await ledgerProblems(root);
    const found = problems.map((p) => problemResult(p.problem, p.path));
    const broken = problems.some((p) => p.problem === "bad_schema" || p.problem === "bad_id" || p.problem === "unreadable" || p.problem === "missing_event");
    const model = broken ? null : await loadModel(root, { now: ctx.now });
    // The settings file is separate from the ledger and usually still readable; if not, the name stays unknown.
    const settings = model?.settings ?? (await loadSettings(root).catch(() => null));
    // Where each proof last ran (here / elsewhere), for the HTML proof table only.
    const runs = format === "html" && model ? await localRuns(root, model.decisions.flatMap((d) => d.obligations.flatMap((o) => (o.last_run ? [o.last_run.run] : [])))) : undefined;
    const checkResults = [...found, ...(model ? await runChecks(model, ALL_RULES, fileCheckCache(root)) : [])];
    const doc = buildReport(model ?? { settings: { project: settings?.project ?? "unknown" }, decisions: [], now: ctx.now }, checkResults, lang, model !== null, format === "html", runs);
    const redact = (t: string) => redactOutput(t, known);
    // The HTML carries documentation text (quotes, headings): keep it only in untrusted[] for --json, and display it in standalone HTML.
    const htmlUntrusted: Untrusted[] = format === "html" ? (doc.detail?.facts ?? []).flatMap((f) => [f.quote, f.section].filter((t) => t !== "").map((text) => ({ source: f.id, provenance: "documented" as const, text }))) : [];
    const checkActions = actionsOf(checkResults);
    const untrusted: Untrusted[] = [...htmlUntrusted, ...configQueueUntrusted(model, checkActions), ...configMainUntrusted(model, checkActions), ...doClassUntrusted(model, checkActions), ...scanGapUntrusted(model, checkActions), ...staleDepsUntrusted(model, checkActions), ...codeSnapshotUntrusted(model?.code)];
    const markdown = format === "md" ? renderReportMarkdown(doc, redact) : null;
    const html = format === "html" ? renderReportHtml(doc, redact) : null;
    const htmlJson = format === "html" ? renderReportHtml(doc, redact, { omitExternalText: true }) : null;
    const ledgerPart = doc.ledger_loaded ? `${doc.decisions.length} decisions` : "ledger not loaded";
    return {
      parts: {
        results: [{ report: { format, lang, content: markdown ?? htmlJson ?? doc } }],
        actions: checkActions,
        errors: [],
        untrusted,
        summary: `report (${format}, ${lang}): ${ledgerPart}, ${doc.results.length} check results`,
        // As check without --strict: every fail counts, and so does a ledger problem.
        failed: hasCountedFail(checkResults, false) || found.length > 0,
      },
      render: () => markdown ?? html ?? stringifyRedactedJson(doc, redact),
    };
  });
