import { stringify } from "yaml";
import { checkUrl } from "../collect/sources/fetcher.ts";
import { publicFactCitation } from "../collect/sources/public-text.ts";
import { hidesHomePath } from "../core/home-path.ts";
import { GENERATED } from "../core/ledger.ts";
import { protectCodePaths, protectSplits, redactText } from "../core/redact.ts";
import { UNSAFE_CHARS } from "../core/schema/common.ts";
import type { Predicate } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Claim, Decision, Obligation } from "../core/schema/records.ts";
import { currentAcceptance } from "../protocol/acceptance.ts";
import { obligationCurrent } from "../rules/heuristic-support.ts";

const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
const defaultRedact = (s: string) => redactText(s);

export type MadrLang = "en" | "ja";

// MADR 4 headings stay in English in both languages, so ADR tools find them; the words around them follow --lang.
const LABELS = {
  en: {
    requirements: "Requirements",
    chosen: "Chosen option",
    because: "because",
    agent: "The claims are the agent's inference (by agent, provenance inferred). FlarePlan's own checks are under Confirmation.",
    good: "Good, because",
    bad: "Bad, because",
    neutral: "Neutral, because",
    noClaims: "No claims recorded.",
    checks: "Checks run by FlarePlan",
    head: ["Rule", "Subject", "Status", "Freshness", "Provenance", "Severity"],
    notChecked: "Not checked when this file was written; run flareplan check.",
    noChecks: "No check result is about this decision.",
    obligations: "Proof obligations",
    noObligations: "No proof obligations.",
    judgments: "Semantic review (by agent, provenance inferred; acceptance by FlarePlan)",
    noJudgments: "No semantic review recorded.",
    accepted: "accepted",
    withdrawn: "accepted when recorded, now insufficient",
    notAccepted: "not accepted, counted as insufficient",
    rejected: "Rejected",
    deferred: "Deferred",
    reconsider: "Reconsider when",
    facts: "Facts cited",
    code: "Code cited",
    record: "Record",
    missing: "not found",
    withheld: "private source text withheld",
    none: "none",
  },
  ja: {
    requirements: "要件",
    chosen: "選んだ案",
    because: "理由",
    agent: "主張はエージェントの推論（by agent、出所 inferred）。FlarePlan の検査の結果は Confirmation にある。",
    good: "良い点",
    bad: "悪い点",
    neutral: "どちらでもない点",
    noClaims: "主張の記録は無い。",
    checks: "FlarePlan が実行した検査",
    head: ["ルール", "対象", "結果", "鮮度", "出所", "重大度"],
    notChecked: "このファイルを書いた時点では検査していない。flareplan check を実行する。",
    noChecks: "この判断についての検査結果は無い。",
    obligations: "証明義務",
    noObligations: "証明義務は無い。",
    judgments: "意味上のレビュー（by agent、出所 inferred。受け付けたかは FlarePlan が判定）",
    noJudgments: "意味上のレビューの記録は無い。",
    accepted: "受け付けた",
    withdrawn: "記録時には受け付けたが、現在は根拠不足（insufficient）",
    notAccepted: "受け付けていない（insufficient として扱う）",
    rejected: "不採用",
    deferred: "保留",
    reconsider: "見直す条件",
    facts: "引いた事実",
    code: "引いたコード",
    record: "記録",
    missing: "見つからない",
    withheld: "非公開情報を含むため原文を省略",
    none: "なし",
  },
} as const;

/** Escapes HTML, Markdown link delimiters, bare web URLs and structural punctuation. GFM may still autolink email addresses. */
export function md(s: string): string {
  const flat = s
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replaceAll("\\", "\\\\")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("|", "\\|")
    .replaceAll("[", "\\[")
    .replaceAll("]", "\\]")
    .replaceAll("://", "\\://") // GFM autolinks a bare URL
    .replaceAll("www.", "www\\.")
    .trim();
  // Headings, lists, rules and code fences start a line with these.
  if (/^\d+[.)]/.test(flat)) return flat.replace(/^(\d+)([.)])/, "$1\\$2"); // the delimiter is the escapable character, not the digit
  return /^[#+*=~`_-]/.test(flat) ? `\\${flat}` : flat;
}

const uniq = <T>(xs: T[]) => [...new Set(xs)];
export const code = (s: string) => `\`${s.replace(/[\u0000-\u001f\u007f-\u009f`]+/g, " ")}\``;
const predicate = (p: Predicate) => Object.entries(p).map(([k, v]) => `${k} ${typeof v === "string" ? v : JSON.stringify(v)}`).join("");

function claimLines(claims: readonly Claim[], t: (typeof LABELS)[MadrLang], clean: (s: string) => string): string[] {
  if (claims.length === 0) return [`- ${t.noClaims}`];
  const label = { supports: t.good, contradicts: t.bad, insufficient: t.neutral };
  return claims.map((c) => {
    const refs = c.evidence.map((e) => ("fact" in e ? e.fact : "code" in e ? e.code : e.observation));
    const sources = refs.length > 0 ? `; ${refs.map((r) => code(clean(r))).join(", ")}` : "";
    return `- ${label[c.verdict]}: ${md(clean(c.text))} (${c.about}${sources})`;
  });
}

/**
 * A decision as MADR 4 Markdown (spec §17): front matter with the MADR keys and a namespaced `flareplan:` block,
 * then the MADR headings in order. Machine-checked results go under Confirmation. Without `results` the file says
 * the decision was not checked, never that nothing failed.
 */
/** The language an ADR renderMadr wrote is in, read from its front matter; null for text without one. */
export function madrLangOf(text: string): MadrLang | null {
  const end = text.indexOf("\n---", 3);
  return end < 0 ? null : ((/^ {2}lang: (en|ja)$/m.exec(text.slice(0, end))?.[1] as MadrLang | undefined) ?? null);
}

type Cited = Pick<Decision, "candidates" | "judgments"> & Partial<Pick<Decision, "deps">>;

/** The facts and code keys a decision cites in its claims and judgments (and, for facts, in its review-time deps). */
export function citedRefs(d: Cited): { facts: string[]; code: string[] } {
  const refs = [...d.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence)), ...d.judgments.flatMap((j) => j.evidence)];
  return { facts: uniq([...Object.keys(d.deps?.facts ?? {}), ...refs.flatMap((e) => ("fact" in e ? [e.fact] : []))]), code: uniq(refs.flatMap((e) => ("code" in e ? [e.code] : []))) };
}

/**
 * The names a check result can be about for this decision: its ID, its requirements, the code it cites or its
 * requirements link, and the exact ledger paths of its own record and of the facts it cites (a hand-edited record is
 * reported against its path). Exact strings only: another record's path never matches.
 */
export function decisionSubjects(d: Pick<Decision, "id" | "requirements"> & Cited, requirements: readonly Pick<Model["requirements"][number], "id" | "input">[]): Set<string> {
  const { facts, code: codeKeys } = citedRefs(d);
  return new Set([
    d.id,
    `ledger/decisions/${d.id}.json`,
    ...facts.map((f) => `ledger/facts/${f}.json`),
    ...d.requirements,
    ...codeKeys,
    ...Object.keys(d.deps?.code ?? {}),
    ...d.requirements.flatMap((id) => requirements.find((x) => x.id === id)?.input.links?.code ?? []),
  ]);
}

/** An https link only for a URL the docs fetcher would fetch (allowed host, no query) and redaction leaves unchanged; else redacted code span. */
function mdUrl(raw: string, redact: (s: string) => string): string {
  const clean = (s: string) => redact(s.replace(UNSAFE, ""));
  const safe = clean(raw);
  try {
    const u = checkUrl(raw);
    if (u.search === "" && clean(u.href) === u.href && safe === raw) return `<${u.href}>`;
  } catch {
    // not fetchable: shown as code below
  }
  return code(safe);
}

/**
 * Whether a strong pass still proves the code as it is now (rules/heuristic-support obligationCurrent, as the rules,
 * `next` and `explain` judge it): `stale` once the code or the test changed after the run, or the code scan cannot
 * confirm it; `uncited` while no claim of the decision cites the code its test is about (nothing changed, but the run
 * cannot count for that code). null for any other obligation: only a strong pass is a proof, so only it has a freshness.
 */
export function proofFreshness(m: Model, d: Decision, o: Obligation): "current" | "stale" | "uncited" | null {
  if (o.status !== "passed" || o.strength !== "strong") return null;
  const fresh = obligationCurrent(m, d, o);
  if (fresh.current) return "current";
  return fresh.reason === "uncited" ? "uncited" : "stale";
}

/** Results about a decision (shared by the MADR and HTML views): an exact subject match, or an action that blocks it. */
export const resultsAbout = (id: string, subjects: ReadonlySet<string>, results: readonly CheckResult[]): CheckResult[] =>
  results.filter((r) => subjects.has(r.subject) || r.actions.some((a) => a.blocking.includes(id)));

export function renderMadr(d: Decision, m: Model, lang: MadrLang, results?: readonly CheckResult[], redact: (s: string) => string = defaultRedact): string {
  const t = LABELS[lang];
  const clean = (s: string) => {
    const value = s.includes("$") && hidesHomePath(s) ? protectCodePaths(s, true) : s;
    const first = redact(protectSplits(value));
    const stripped = first.replace(UNSAFE, (c) => (c === "\n" ? "\n" : c === "\r" || c === "\t" ? " " : ""));
    const out = redact(stripped);
    return hidesHomePath(out) ? "<redacted>" : out;
  };
  const prose = (s: string) => md(clean(s));
  const inline = (s: string) => code(clean(s));
  const reqs = d.requirements.map((id) => ({ id, r: m.requirements.find((x) => x.id === id) }));
  const { facts, code: codeKeys } = citedRefs({ candidates: d.candidates, judgments: d.judgments });
  const mine = results && resultsAbout(d.id, decisionSubjects(d, m.requirements), results);
  const front = {
    status: d.status,
    date: d.updated_at.slice(0, 10),
    flareplan: {
      schema_version: 1,
      lang,
      id: d.id,
      revision: d.revision,
      inputs_digest: d.inputs_digest,
      review: d.review,
      requirements: d.requirements,
      facts,
      assumptions: reqs.flatMap(({ r }) => r?.input.assumptions ?? []).map(clean),
      results: mine ? mine.map(({ rule, subject, status, freshness, provenance, severity }) => ({ rule: clean(rule), subject: clean(subject), status, freshness, provenance, severity })) : "not_checked",
    },
  };
  const selected = d.candidates.find((c) => c.key === d.selected);
  const supports = (selected?.claims ?? []).filter((c) => c.verdict === "supports");
  const out = ["---", `# ${GENERATED}`, stringify(front, { lineWidth: 0 }).trimEnd(), "---", "", `# ${prose(d.title)}`, ""];

  out.push("## Context and Problem Statement", "", prose(d.context), "", `${t.requirements}:`, "");
  for (const { id, r } of reqs) out.push(r ? `- ${id} (${r.input.priority}): ${prose(r.input.title)}: ${prose(r.input.statement)}` : `- ${id}: ${t.missing}`);
  const options = d.candidates.map((c) => {
    const products = c.products.length > 0 ? `: ${c.products.map(prose).join(", ")}` : "";
    return `- ${prose(c.title)} (${inline(c.key)}, ${c.kind}${products})`;
  });
  const why = supports.length > 0 ? `, ${t.because}: ${supports.map((c) => prose(c.text)).join(" ")}` : "";
  out.push(
    "", "## Decision Drivers", "", ...(d.drivers.length > 0 ? d.drivers.map((x) => `- ${prose(x)}`) : [`- ${t.none}`]), "",
    "## Considered Options", "", ...options, "",
    "## Decision Outcome", "", `${t.chosen}: "${prose(selected?.title ?? d.selected)}" (${inline(d.selected)})${why}`, "", t.agent, "",
    "### Consequences", "", ...claimLines(selected?.claims ?? [], t, clean), "",
    "### Confirmation", "", `${t.checks}:`, "",
  );
  if (!mine) out.push(t.notChecked);
  else if (mine.length === 0) out.push(t.noChecks);
  else {
    out.push(`| ${t.head.join(" | ")} |`, `|${"---|".repeat(t.head.length)}`);
    for (const r of mine) out.push(`| ${[r.rule, r.subject, r.status, r.freshness, r.provenance, r.severity].map(prose).join(" | ")} |`);
  }
  out.push("", `${t.obligations}:`, "");
  if (d.obligations.length === 0) out.push(`- ${t.noObligations}`);
  for (const o of d.obligations) {
    const fresh = proofFreshness(m, d, o);
    const notProof = fresh === "stale" || fresh === "uncited" ? `, ${fresh}` : "";
    out.push(`- ${o.id} (${inline(o.candidate)}): ${prose(o.statement)}: ${o.status}, ${o.strength}${notProof}, ${inline(o.test.file)} (${prose(o.test.runner)})`);
  }
  out.push("", `${t.judgments}:`, "");
  if (d.judgments.length === 0) out.push(`- ${t.noJudgments}`);
  for (const j of d.judgments) {
    const now = currentAcceptance(j, d, m);
    const held = j.accepted ? t.withdrawn : t.notAccepted;
    const wording = now.accepted ? t.accepted : `${held} (${prose(now.reason ?? "")})`;
    out.push(`- ${j.about.requirement} / ${inline(j.about.candidate)}: ${j.verdict}, ${wording}: ${prose(j.reasoning)}`);
  }
  out.push("");

  out.push("## Pros and Cons of the Options", "");
  for (const c of d.candidates) {
    out.push(`### ${prose(c.title)}`, "", ...claimLines(c.claims, t, clean));
    const n = d.not_selected.find((x) => x.candidate === c.key);
    if (n) {
      out.push(`- ${n.state === "rejected" ? t.rejected : t.deferred}: ${prose(n.reason)}`);
      if (n.reconsider_when.length > 0) out.push(`- ${t.reconsider}: ${n.reconsider_when.map((p) => prose(predicate(p))).join("; ")}`);
    }
    out.push("");
  }

  out.push("## More Information", "", `${t.facts}:`, "");
  if (facts.length === 0) out.push(`- ${t.none}`);
  for (const id of facts) {
    const f = m.facts.get(id);
    const citation = f && publicFactCitation(f, id);
    if (!citation) out.push(`- ${id}: ${t.missing}`);
    else if (citation.source_text) out.push(`- ${id}: ${t.withheld}`);
    else out.push(`- ${id}: ${prose(citation.section)} (${mdUrl(citation.url, clean)}), ${citation.freshness}`);
  }
  out.push("", `${t.code}:`, "", ...(codeKeys.length > 0 ? codeKeys.map((k) => `- ${inline(k)}`) : [`- ${t.none}`]), "");
  out.push(`${t.record}: ${d.id}, ${d.revision}`, "");
  return out.join("\n");
}
