import { UNSAFE_CHARS } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision } from "../core/schema/records.ts";
import { runLocation, testLabel } from "../protocol/attest.ts";
import { citedRefs, code, decisionSubjects, md, proofFreshness } from "./madr.ts";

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
    /**
     * Of the selected candidate only. `passed` is strong passes that still prove the current code; `stale` is strong
     * passes that no longer do (the code or the test changed after the run, or the code scan cannot confirm it);
     * `uncited` is strong passes on code no claim of the decision cites (nothing changed, but the run cannot count for
     * it); `weak` is passes whose negative control did not fail. None of `stale`, `uncited` and `weak` is a proof.
     */
    obligations: Record<Decision["obligations"][number]["status"] | "weak" | "stale" | "uncited", number>;
  }[];
  results: CheckResult[];
  /** Only for the HTML view (spec §17): requirement titles, cited facts and proof details. Absent from the md and json reports. */
  detail?: ReportDetail;
}

export interface ReportDetail {
  requirements: { id: string; key: string; title: string }[];
  /** Page text: untrusted, always shown escaped (the quote as a block quote, the section as inline text). */
  facts: { id: string; url: string; section: string; quote: string; freshness: string; needs_review: boolean; suspicious_content: boolean }[];
  /**
   * `subjects`: what a check result can be about for this decision (see decisionSubjects); `proof.candidate` is the
   * option the test belongs to; `proof.freshness` is proofFreshness's, null for an obligation that is not a strong pass.
   */
  by_decision: Record<string, { facts: string[]; code: string[]; subjects: string[]; proof: { id: string; statement: string; status: string; strength: string; freshness: ReturnType<typeof proofFreshness>; test: string; label: string; candidate: string; last_run: { at: string; where: "here" | "elsewhere, not run here" | "unknown" } | null }[] }>;
}

function countObligations(d: Pick<Decision, "obligations" | "selected">, freshness: (o: Decision["obligations"][number]) => ReturnType<typeof proofFreshness>) {
  const own = d.obligations.filter((o) => o.candidate === d.selected);
  const n = (f: (o: (typeof own)[number]) => boolean) => own.filter(f).length;
  return {
    open: n((o) => o.status === "open"),
    passed: n((o) => freshness(o) === "current"),
    weak: n((o) => o.status === "passed" && o.strength !== "strong"),
    stale: n((o) => freshness(o) === "stale"),
    uncited: n((o) => freshness(o) === "uncited"),
    failed: n((o) => o.status === "failed"),
    waived: n((o) => o.status === "waived"),
  };
}

/** `model` may be a stub when the ledger could not be loaded: then only the check results are reported. */
export function buildReport(
  model: Pick<Model, "decisions" | "now"> & { settings: { project: string } } & Partial<Pick<Model, "requirements" | "facts" | "code" | "obligationTests">>,
  results: readonly CheckResult[],
  lang: ReportLang,
  ledgerLoaded = true,
  withDetail = false,
  /** The runs this machine recorded (see protocol/attest localRuns); absent: where a proof last ran is "unknown". */
  localRuns?: ReadonlyMap<string, unknown>,
): ReportDocument {
  // Every loaded model has a code snapshot; obligationCurrent treats a model without one (a stub) as current.
  const fresh = (d: Decision, o: Decision["obligations"][number]) => proofFreshness(model as Model, d, o);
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
      obligations: countObligations(d, (o) => fresh(d, o)),
    })),
    results: [...results],
  };
  if (!withDetail) return doc;
  const facts = model.facts ?? new Map();
  const factsOf = (d: (typeof model.decisions)[number]) => citedRefs(d).facts;
  const cited = [...new Set(model.decisions.flatMap(factsOf))];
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
          facts: factsOf(d),
          code: [...new Set([...Object.keys(d.deps.code), ...citedRefs(d).code])],
          subjects: [...decisionSubjects(d, model.requirements ?? [])],
          proof: d.obligations.map((o) => ({ id: o.id, statement: o.statement, status: o.status, strength: o.strength, freshness: fresh(d, o), label: testLabel(o), candidate: o.candidate, last_run: o.last_run ? { at: o.last_run.at, where: runLocation(localRuns, o.last_run.run) } : null, test: `${o.test.runner} ${o.test.file}${o.test.args.length > 0 ? ` ${o.test.args.join(" ")}` : ""}` })),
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
    badDecisionId: "No decisions could be shown. See the ledger check results below.",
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
    badDecisionId: "表示できる判断がありません。下の台帳の検査結果を見てください。",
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

export function decisionListNotice(doc: ReportDocument): string | null {
  const t = LABELS[doc.lang];
  if (!doc.ledger_loaded) return t.notLoaded;
  if (doc.decisions.length > 0) return null;
  return doc.results.some((r) => r.rule === "ledger.bad_id" && r.subject.startsWith("ledger/decisions/")) ? t.badDecisionId : t.none;
}

const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");

/** Replace hidden characters with spaces so redaction sees token separators. Keep line feeds in quoted text. */
export const normalize = (s: string): string => s.replace(UNSAFE, (c) => c === "\n" ? c : " ");

/**
 * Record text is normalized, redacted, then escaped with md(). This order keeps Markdown escapes out of redaction.
 */
export function renderReportMarkdown(doc: ReportDocument, redact: (s: string) => string = (s) => s): string {
  const line = (s: string) => md(redact(normalize(s)));
  const quote = (s: string) => redact(normalize(s.replace(/\r\n?/g, "\n"))).split("\n").map((l) => `> ${md(l)}`).join("\n");
  const t = LABELS[doc.lang];
  const out = [`# ${t.title}: ${line(doc.project)}`, "", `${t.generated}: ${doc.generated_at}`, "", `## ${t.decisions}`, ""];
  const notice = decisionListNotice(doc);
  if (notice) out.push(notice, "");
  for (const d of doc.decisions) {
    out.push(`### ${line(d.title)} (${d.id})`, "");
    out.push(`- ${t.status}: ${d.status}`, `- ${t.review}: ${d.review}`, `- ${t.selected}: ${line(d.selected)}`, `- ${t.revision}: ${d.revision}`);
    out.push(`- ${t.requirements}: ${d.requirements.map(line).join(", ")}`);
    const o = d.obligations;
    out.push(`- ${t.obligations}: open ${o.open}, passed ${o.passed}, weak ${o.weak}, stale ${o.stale}, uncited ${o.uncited}, failed ${o.failed}, waived ${o.waived}`, "");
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
    // A command is a code span: copyable, and no renderer reads it as HTML or a link.
    const argvs = [...new Set(doc.results.flatMap((r) => r.actions.map((a) => `${line(a.actor)}: ${code(redact(normalize(a.do.argv.join(" "))))}`)))];
    if (argvs.length > 0) out.push(`## ${t.next}`, "", ...argvs.map((a) => `- ${a}`), "");
  }
  return out.join("\n");
}
