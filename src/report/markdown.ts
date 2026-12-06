import type { Envelope } from "../core/schema/actions.ts";
import { CheckResult } from "../core/schema/records.ts";

// One escaper for every table cell: no line breaks or controls, and a pipe cannot end the cell.
const cell = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replaceAll("\\", "\\\\").replaceAll("|", "\\|");

/** Human-readable view of a check or review envelope. The status axes stay in separate columns (spec §6.5). */
export function renderSummary(env: Envelope): string {
  const lines = [`# flareplan ${env.command}: ${env.state}`, "", cell(env.summary), ""];
  const checks = env.results.flatMap((r) => {
    const parsed = CheckResult.safeParse(r);
    return parsed.success ? [parsed.data] : [];
  });
  if (checks.length > 0) {
    lines.push("| Rule | Subject | Status | Freshness | Provenance | Severity | Reused | Message |", "|---|---|---|---|---|---|---|---|");
    for (const r of checks) {
      const row = [r.rule, r.subject, r.status, r.freshness, r.provenance, r.severity, r.reused ? "yes" : "no", r.message];
      lines.push(`| ${row.map(cell).join(" | ")} |`);
    }
    lines.push("");
  }
  if (env.actions.length > 0) {
    lines.push("## Next", "");
    for (const a of env.actions) lines.push(`- ${a.actor}: ${cell(a.do.argv.join(" "))} (done when ${cell(a.done_when)})`);
    lines.push("");
  }
  return lines.join("\n");
}
