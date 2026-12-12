import * as z from "zod";
import { mergedIdOf } from "../core/actions.ts";
import { protectCodePaths, redactField } from "../core/redact.ts";
import type { Envelope } from "../core/schema/actions.ts";
import { CheckResult } from "../core/schema/records.ts";

const JudgmentRows = z.object({
  judgments: z.array(
    z.object({ about: z.object({ requirement: z.string(), candidate: z.string() }), verdict: z.string(), effective_verdict: z.string(), reason: z.string().nullable() }),
  ),
});
const Adr = z.object({ adr: z.string() });
const Base = z.object({ proposal_base: z.string() });

// One escaper for every table cell: no line breaks or controls, and a pipe cannot end the cell.
const cell = (s: string) => redactField(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replaceAll("\\", "\\\\").replaceAll("|", "\\|");

/** Human-readable view of a check or review envelope. The status axes stay in separate columns (spec §6.5). */
export function renderSummary(env: Envelope): string {
  const lines = [`# flareplan ${env.command}: ${env.state}`, "", cell(env.summary), ""];
  const checks = env.results.flatMap((r) => {
    const parsed = CheckResult.safeParse(r);
    return parsed.success ? [parsed.data] : [];
  });
  if (checks.length > 0) {
    lines.push("| Rule | Subject | Status | Freshness | Provenance | Severity | Reused | Message | Actions |", "|---|---|---|---|---|---|---|---|---|");
    // Each Action by the ID that Next lists: one that asks for the same work as another is folded into it there.
    const listed = mergedIdOf(env.actions);
    for (const r of checks) {
      const ids = [...new Set(r.actions.map(listed))];
      const row = [r.rule, r.subject, r.status, r.freshness, r.provenance, r.severity, r.reused ? "yes" : "no", r.message, ids.join(", ")];
      lines.push(`| ${row.map(cell).join(" | ")} |`);
    }
    lines.push("");
  }
  // review --judgments: the agent's verdicts and what FlarePlan counted, apart from its own checks (spec §9.4).
  const judged = env.results.flatMap((r) => {
    const parsed = JudgmentRows.safeParse(r);
    return parsed.success ? parsed.data.judgments : [];
  });
  if (judged.length > 0) {
    lines.push("## Judgments (by agent, provenance inferred)", "", "| Requirement | Candidate | Verdict | Counted as | Reason |", "|---|---|---|---|---|");
    for (const j of judged) lines.push(`| ${[j.about.requirement, j.about.candidate, j.verdict, j.effective_verdict, j.reason ?? ""].map(cell).join(" | ")} |`);
    lines.push("");
  }
  for (const r of env.results) {
    const base = Base.safeParse(r);
    if (base.success) lines.push(`Proposal base: ${cell(base.data.proposal_base)}`, "");
    const adr = Adr.safeParse(r);
    if (adr.success) lines.push(`ADR: ${cell(adr.data.adr)}`, "");
  }
  if (env.actions.length > 0) {
    lines.push("## Next", "");
    // The ID tells apart two Actions that read alike, and the table's Actions column ties each to its result: an Action
    // names its config entry by position only (decision 16).
    for (const a of env.actions) lines.push(`- ${a.id} ${a.actor}: ${cell(a.do.argv.join(" "))} (done when ${cell(protectCodePaths(a.done_when))})`);
    lines.push("");
  }
  return lines.join("\n");
}
