import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { buildReport, renderReportMarkdown } from "../report/report.ts";
import { ALL_RULES } from "../rules/index.ts";
import { type Command, langOf, runCommand, stateRootFor } from "./context.ts";
import { ledgerProblems, problemResult } from "./doctor.ts";

const FORMATS = ["md", "json"];

/**
 * flareplan report [--format md|json] [--lang ja|en]. A view of the records and the current check results; it
 * runs no new account or network call, so it exits 0 whatever the results say (use check for exit codes).
 */
export const report: Command = (argv, ctx) =>
  runCommand(ctx, "report", argv, { format: "string" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const format = typeof flags.format === "string" ? flags.format : "md";
    if (!FORMATS.includes(format)) {
      const expected = format === "html" ? "md or json (html arrives in a later phase)" : "md or json";
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: `--format ${expected}`, got: format, allowed: FORMATS });
    }
    const lang = langOf(flags);
    const root = await stateRootFor(flags, ctx);
    // Same order as check: a hand-edited or unreadable ledger is listed, and a broken one stops the model load.
    const problems = await ledgerProblems(root);
    const found = problems.map((p) => problemResult(p.problem, p.path));
    const broken = problems.some((p) => p.problem === "bad_schema" || p.problem === "unreadable");
    const model = broken ? null : await loadModel(root, { now: ctx.now });
    const doc = buildReport(model ?? { settings: { project: "unknown" }, decisions: [], now: ctx.now }, [...found, ...(model ? await runChecks(model, ALL_RULES, fileCheckCache(root)) : [])], lang);
    const markdown = format === "md" ? renderReportMarkdown(doc) : null;
    return {
      parts: { results: [{ report: { format, lang, content: markdown ?? doc } }], actions: [], errors: [], summary: `report (${format}, ${lang}): ${doc.decisions.length} decisions, ${doc.results.length} check results` },
      render: () => markdown ?? JSON.stringify(doc, null, 2),
    };
  });
