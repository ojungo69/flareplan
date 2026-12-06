import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision } from "../core/schema/records.ts";
import { testLabel } from "../protocol/attest.ts";
import { decisionSubjects, md } from "./madr.ts";

export type ReportLang = "en" | "ja";

/** The stable JSON report (spec §17): records and check results as they are, nothing merged into a score. */
export interface ReportDocument {
  schema_version: 1;
  generated_at: string;
  lang: ReportLang;
  project: string;
  /** false when the ledger could not be read: decisions is then empty because nothing was loaded, not because none exist. */
  ledger_loaded: boolean;
  decisions: {
    id: string;
    key: string;
    title: string;
    status: Decision["status"];
    review: Decision["review"];
    revision: string;
    selected: string;
    requirements: string[];
    context: string;
    drivers: string[];
    candidates: { key: string; title: string }[];
    not_selected: { candidate: string; state: string; reason: string }[];
    /** Of the selected candidate only. `passed` is strong passes; `weak` is passes whose negative control did not fail (not a proof). */
    obligations: Record<Decision["obligations"][number]["status"] | "weak", number>;
  }[];
  results: CheckResult[];
  /** Only for the HTML view (spec §17): requirement titles, cited facts and proof details. Absent from the md and json reports. */
  detail?: ReportDetail;
}

export interface ReportDetail {
  requirements: { id: string; key: string; title: string }[];
  /** Page text: untrusted, shown escaped and only ever as a quote. */
  facts: { id: string; url: string; section: string; quote: string; freshness: string; needs_review: boolean; suspicious_content: boolean }[];
  /** `subjects`: what a check result can be about for this decision (see decisionSubjects); `proof.candidate` is the option the test belongs to. */
  by_decision: Record<string, { facts: string[]; code: string[]; subjects: string[]; proof: { id: string; statement: string; status: string; strength: string; test: string; label: string; candidate: string }[] }>;
}

function countObligations(d: Pick<Decision, "obligations" | "selected">) {
  const own = d.obligations.filter((o) => o.candidate === d.selected);
  const n = (status: string, weak = false) => own.filter((o) => o.status === status && (o.strength !== "strong") === weak).length;
  return { open: own.filter((o) => o.status === "open").length, passed: n("passed"), weak: n("passed", true), failed: own.filter((o) => o.status === "failed").length, waived: own.filter((o) => o.status === "waived").length };
}

/** `model` may be a stub when the ledger could not be loaded: then only the check results are reported. */
export function buildReport(
  model: Pick<Model, "decisions" | "now"> & { settings: { project: string } } & Partial<Pick<Model, "requirements" | "facts">>,
  results: readonly CheckResult[],
  lang: ReportLang,
  ledgerLoaded = true,
  withDetail = false,
): ReportDocument {
  const doc: ReportDocument = {
    schema_version: 1,
    generated_at: model.now,
    lang,
    project: model.settings.project,
    ledger_loaded: ledgerLoaded,
    decisions: model.decisions.map((d) => ({
      id: d.id,
      key: d.key,
      title: d.title,
      status: d.status,
      review: d.review,
      revision: d.revision,
      selected: d.selected,
      requirements: d.requirements,
      context: d.context,
      drivers: d.drivers,
      candidates: d.candidates.map((c) => ({ key: c.key, title: c.title })),
      not_selected: d.not_selected.map((n) => ({ candidate: n.candidate, state: n.state, reason: n.reason })),
      obligations: countObligations(d),
    })),
    results: [...results],
  };
  if (!withDetail) return doc;
  const facts = model.facts ?? new Map();
  const cited = [...new Set(model.decisions.flatMap((d) => Object.keys(d.deps.facts)))];
  doc.detail = {
    requirements: (model.requirements ?? []).map((r) => ({ id: r.id, key: r.input.key, title: r.input.title })),
    facts: cited.flatMap((id) => {
      const f = facts.get(id);
      return f ? [{ id, url: f.url, section: f.section, quote: f.quote, freshness: f.freshness, needs_review: f.needs_review, suspicious_content: f.suspicious_content }] : [];
    }),
    by_decision: Object.fromEntries(
      model.decisions.map((d) => [
        d.id,
        {
          facts: Object.keys(d.deps.facts),
          code: Object.keys(d.deps.code),
          subjects: [...decisionSubjects(d, model.requirements ?? [])],
          proof: d.obligations.map((o) => ({ id: o.id, statement: o.statement, status: o.status, strength: o.strength, label: testLabel(o), candidate: o.candidate, test: `${o.test.runner} ${o.test.file}${o.test.args.length > 0 ? ` ${o.test.args.join(" ")}` : ""}` })),
        },
      ]),
    ),
  };
  return doc;
}

export const LABELS = {
  en: {
    title: "FlarePlan report",
    generated: "Generated",
    decisions: "Decisions",
    none: "No decisions recorded yet.",
    notLoaded: "The ledger could not be read: decisions and rule results are not shown. See the check results below.",
    status: "Status",
    review: "Review",
    selected: "Selected",
    revision: "Revision",
    requirements: "Requirements",
    context: "Context",
    drivers: "Decision drivers",
    candidates: "Considered options",
    notSelected: "Not selected",
    obligations: "Proof obligations",
    results: "Check results",
    noResults: "No check results.",
    cols: ["Rule", "Subject", "Status", "Freshness", "Provenance", "Severity", "Message"],
    next: "Next",
  },
  ja: {
    title: "FlarePlan レポート",
    generated: "生成日時",
    decisions: "判断",
    none: "記録された判断はまだありません。",
    notLoaded: "台帳を読めませんでした。判断とルールの結果は表示していません。下の検査の結果を見てください。",
    status: "状態",
    review: "レビュー",
    selected: "選んだ案",
    revision: "revision",
    requirements: "要件",
    context: "背景",
    drivers: "判断の要因",
    candidates: "検討した案",
    notSelected: "選ばなかった案",
    obligations: "証明義務",
    results: "検査の結果",
    noResults: "検査の結果はありません。",
    cols: ["ルール", "対象", "status", "鮮度", "出所", "重大度", "メッセージ"],
    next: "次にやること",
  },
} as const;

// Records hold agent-written text: every value goes through md() (no HTML, links, headings or table breaks), as in the ADR.
const line = (s: string) => md(s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, " "));
const quote = (s: string) => s.replace(/\r\n?/g, "\n").split("\n").map((l) => `> ${line(l)}`).join("\n");

export function renderReportMarkdown(doc: ReportDocument): string {
  const t = LABELS[doc.lang];
  const out = [`# ${t.title}: ${line(doc.project)}`, "", `${t.generated}: ${doc.generated_at}`, "", `## ${t.decisions}`, ""];
  if (!doc.ledger_loaded) out.push(t.notLoaded, "");
  else if (doc.decisions.length === 0) out.push(t.none, "");
  for (const d of doc.decisions) {
    out.push(`### ${line(d.title)} (${d.id})`, "");
    out.push(`- ${t.status}: ${d.status}`, `- ${t.review}: ${d.review}`, `- ${t.selected}: ${line(d.selected)}`, `- ${t.revision}: ${d.revision}`);
    out.push(`- ${t.requirements}: ${d.requirements.map(line).join(", ")}`);
    const o = d.obligations;
    out.push(`- ${t.obligations}: open ${o.open}, passed ${o.passed}, weak ${o.weak}, failed ${o.failed}, waived ${o.waived}`, "");
    if (d.context !== "") out.push(`#### ${t.context}`, "", quote(d.context), "");
    if (d.drivers.length > 0) out.push(`#### ${t.drivers}`, "", ...d.drivers.map((x) => `- ${line(x)}`), "");
    out.push(`#### ${t.candidates}`, "", ...d.candidates.map((c) => `- ${line(c.title)} (${line(c.key)})${c.key === d.selected ? " *" : ""}`), "");
    if (d.not_selected.length > 0) out.push(`#### ${t.notSelected}`, "", ...d.not_selected.map((n) => `- ${line(n.candidate)} (${line(n.state)}): ${line(n.reason)}`), "");
  }
  out.push(`## ${t.results}`, "");
  if (doc.results.length === 0) out.push(t.noResults, "");
  else {
    out.push(`| ${t.cols.join(" | ")} |`, `|${t.cols.map(() => "---").join("|")}|`);
    for (const r of doc.results) {
      out.push(`| ${[r.rule, r.subject, r.status, r.freshness, r.provenance, r.severity, r.message].map(line).join(" | ")} |`);
    }
    out.push("");
    const argvs = [...new Set(doc.results.flatMap((r) => r.actions.map((a) => `${a.actor}: ${a.do.argv.join(" ")}`)))];
    if (argvs.length > 0) out.push(`## ${t.next}`, "", ...argvs.map((a) => `- ${line(a)}`), "");
  }
  return out.join("\n");
}
