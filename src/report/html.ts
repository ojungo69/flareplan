import { checkUrl } from "../collect/sources/fetcher.ts";
import type { FieldRedactor } from "../core/redact.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { resultsAbout } from "./madr.ts";
import { decisionListNotice, LABELS, normalize, type ReportDocument } from "./report.ts";

// The HTML report (spec §17): one static file, no script, no external resource. Every string goes through esc().
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:";

const EXTRA = {
  en: { facts: "Cited facts", graph: "Dependency graph", source: "Source", statement: "Statement", test: "Test", strength: "Strength", code: "Code", general: "Other check results", missing: "not found", optionNote: "not the selected option", option: "Option", label: "Test label", needsReview: "needs review", suspicious: "suspicious content", edited: "hand-edited record", lastRun: "Last run", here: "here", elsewhere: "elsewhere, not run here", unknown: "unknown", never: "never run", seeUntrusted: "external documentation text omitted; see untrusted[]" },
  ja: { facts: "引用した事実", graph: "依存のグラフ", source: "出所", statement: "記述", test: "テスト", strength: "強さ", code: "コード", general: "その他の検査の結果", missing: "見つからない", optionNote: "選ばなかった案", option: "案", label: "テストの区分", needsReview: "要レビュー", suspicious: "疑わしい内容", edited: "手で編集された記録", lastRun: "最後の実行", here: "ここ", elsewhere: "別の場所（ここでは未実行）", unknown: "不明", never: "未実行", seeUntrusted: "外部文書の引用と見出しは省略（untrusted[] を参照）" },
} as const;

/**
 * The text pipeline, made once per render: `clean` redacts and then normalizes (controls and bidi marks become spaces),
 * on the whole string; `esc` escapes a cleaned string. Every value is shown as esc(clean(x)), and a label is shortened
 * between the two (short() on the redacted text), so a secret is never cut before redaction and a marker such as
 * <redacted> comes out as text, not a tag.
 */
const makeEsc = (redact: FieldRedactor) => {
  const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const clean = (s: string): string => normalize(s, redact);
  return { clean, esc: (s: string): string => esc(clean(s)), label: (s: string, n?: number): string => esc(short(clean(s), n)) };
};
type Esc = (s: string) => string;
type Label = (s: string, n?: number) => string;

/** A link only when the URL passes the docs fetcher's gates (https, allowed host, default port, no userinfo) and has no query; else text. */
function link(raw: string, esc: Esc, clean: Esc): string {
  try {
    const u = checkUrl(raw);
    if (u.search !== "" || clean(u.href) !== u.href || clean(raw) !== raw) return esc(raw);
    return `<a href="${esc(u.href)}" rel="noopener noreferrer">${esc(raw)}</a>`;
  } catch {
    return esc(raw);
  }
}

// By code point, so a surrogate pair is never cut in two.
const short = (s: string, n = 36) => {
  const cps = [...s];
  return cps.length > n ? `${cps.slice(0, n - 1).join("")}…` : s;
};

function graph(title: string, cols: { label: string; items: string[] }[], esc: Esc, label: Label): string {
  const rowH = 22;
  const colX = [260, 560, 860];
  const rows = Math.max(1, ...cols.map((c) => c.items.length));
  const h = rows * rowH + 40;
  const out = [`<svg xmlns="http://www.w3.org/2000/svg" width="1160" height="${h}" viewBox="0 0 1160 ${h}" role="img" aria-label="${label(title, 80)}">`];
  out.push(`<rect x="8" y="${h / 2 - 12}" width="230" height="24" fill="#e8eef7" stroke="#345"/><text x="14" y="${h / 2 + 4}" font-size="12">${label(title)}</text>`);
  cols.forEach((c, ci) => {
    out.push(`<text x="${colX[ci]}" y="12" font-size="11" font-weight="bold">${esc(c.label)}</text>`);
    c.items.forEach((item, i) => {
      const y = 28 + i * rowH;
      out.push(`<line x1="238" y1="${h / 2}" x2="${colX[ci]! - 4}" y2="${y + 8}" stroke="#99a"/>`);
      out.push(`<text x="${colX[ci]}" y="${y + 12}" font-size="12" font-family="monospace">${label(item)}</text>`);
    });
  });
  out.push("</svg>");
  return out.join("");
}

/** `redact` is the output redaction of the command (account IDs, tokens); it runs inside esc(), before escaping. */
export function renderReportHtml(doc: ReportDocument, redact: FieldRedactor = (s) => s, opts?: { omitExternalText?: boolean }): string {
  const { esc, label, clean } = makeEsc(redact);
  const t = LABELS[doc.lang];
  const x = EXTRA[doc.lang];
  const resultsTable = (rs: readonly CheckResult[]) =>
    rs.length === 0
      ? `<p>${esc(t.noResults)}</p>`
      : `<table><tr>${t.cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr>${rs
          .map((r) => `<tr>${[r.rule, r.subject, r.status, r.freshness, r.provenance, r.severity, r.message].map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`)
          .join("")}</table>`;
  const detail = doc.detail;
  const reqTitle = new Map((detail?.requirements ?? []).map((r) => [r.id, r]));
  const factById = new Map((detail?.facts ?? []).map((f) => [f.id, f]));
  const owned = new Set<CheckResult>();

  const decisions = doc.decisions.map((d) => {
    const dd = detail?.by_decision[d.id];
    const mine = resultsAbout(d.id, new Set(dd?.subjects ?? [d.id]), doc.results);
    for (const r of mine) owned.add(r);
    // A record changed outside FlarePlan: what is shown from it is not trusted, so say so next to it.
    const edited = (path: string) => mine.some((r) => r.rule === "ledger.out_of_band_edit" && r.subject === path);
    const reqs = d.requirements.map((id) => reqTitle.get(id));
    const o = d.obligations;
    const parts = [
      `<section><h3>${esc(d.title)} <small>(${esc(d.id)})</small>${edited(`ledger/decisions/${d.id}.json`) ? ` <strong>[${esc(x.edited)}]</strong>` : ""}</h3>`,
      `<ul><li>${esc(t.status)}: ${esc(d.status)}</li><li>${esc(t.review)}: ${esc(d.review)}</li><li>${esc(t.selected)}: ${esc(d.selected)}</li><li>${esc(t.revision)}: ${esc(d.revision)}</li></ul>`,
      `<h4>${esc(t.requirements)}</h4><ul>${d.requirements.map((id, i) => `<li>${esc(id)}: ${reqs[i] ? esc(reqs[i]!.title) : esc(x.missing)}</li>`).join("")}</ul>`,
    ];
    if (d.context !== "") parts.push(`<h4>${esc(t.context)}</h4><blockquote>${esc(d.context)}</blockquote>`);
    if (d.drivers.length > 0) parts.push(`<h4>${esc(t.drivers)}</h4><ul>${d.drivers.map((v) => `<li>${esc(v)}</li>`).join("")}</ul>`);
    parts.push(`<h4>${esc(t.candidates)}</h4><ul>${d.candidates.map((c) => `<li>${esc(c.title)} (${esc(c.key)})${c.key === d.selected ? " *" : ""}</li>`).join("")}</ul>`);
    if (d.not_selected.length > 0) parts.push(`<h4>${esc(t.notSelected)}</h4><ul>${d.not_selected.map((n) => `<li>${esc(n.candidate)} (${esc(n.state)}): ${esc(n.reason)}</li>`).join("")}</ul>`);
    parts.push(`<h4>${esc(t.obligations)}</h4><p>open ${o.open}, passed ${o.passed}, weak ${o.weak}, stale ${o.stale}, uncited ${o.uncited}, failed ${o.failed}, waived ${o.waived}</p>`);
    if (dd && dd.proof.length > 0) {
      // t.cols[3] is the Freshness heading of the results table.
      const where = { here: x.here, unknown: x.unknown, "elsewhere, not run here": x.elsewhere } as const;
      const rows = dd.proof.map((p) => {
        const option = p.candidate === d.selected ? p.candidate : `${p.candidate} (${x.optionNote})`;
        const lastRun = p.last_run ? `${where[p.last_run.where]} (${p.last_run.at})` : x.never;
        const cells = [p.id, p.statement, p.status, p.strength, p.freshness ?? "", p.test, p.label, option, lastRun].map((v) => `<td>${esc(v)}</td>`);
        return `<tr>${cells.join("")}</tr>`;
      });
      parts.push(`<table><tr><th>ID</th><th>${esc(x.statement)}</th><th>${esc(t.status)}</th><th>${esc(x.strength)}</th><th>${esc(t.cols[3])}</th><th>${esc(x.test)}</th><th>${esc(x.label)}</th><th>${esc(x.option)}</th><th>${esc(x.lastRun)}</th></tr>${rows.join("")}</table>`);
    }
    if (dd && dd.facts.length > 0) {
      parts.push(`<h4>${esc(x.facts)}</h4><ul>${dd.facts.map((id) => {
        const f = factById.get(id);
        const marks = f ? [f.needs_review ? x.needsReview : "", f.suspicious_content ? x.suspicious : "", edited(`ledger/facts/${id}.json`) ? x.edited : ""].filter((m) => m !== "").map((m) => ` <strong>[${esc(m)}]</strong>`).join("") : "";
        if (f?.source_text) {
          const withheld = doc.lang === "ja" ? "非公開情報を含むため原文を省略" : "private source text withheld";
          return `<li>${esc(id)} (${esc(f.freshness)})${marks} ${withheld}</li>`;
        }
        return f
          ? opts?.omitExternalText
            ? `<li>${esc(id)} (${esc(f.freshness)})${marks} ${esc(x.source)}: ${link(f.url, esc, clean)} <em>(${esc(x.seeUntrusted)})</em></li>`
            : `<li>${esc(id)} (${esc(f.freshness)})${marks} ${esc(x.source)}: ${link(f.url, esc, clean)}, ${esc(f.section)}<blockquote>${esc(f.quote)}</blockquote></li>`
          : `<li>${esc(id)}: ${esc(x.missing)}</li>`;
      }).join("")}</ul>`);
    }
    if (dd && dd.code.length > 0) parts.push(`<h4>${esc(x.code)}</h4><ul>${dd.code.map((k) => `<li>${esc(k)}</li>`).join("")}</ul>`);
    parts.push(`<h4>${esc(t.results)}</h4>${resultsTable(mine)}`);
    if (dd) {
      parts.push(`<h4>${esc(x.graph)}</h4>`, graph(d.title, [
        { label: t.requirements, items: d.requirements.map((id) => reqTitle.get(id)?.key ?? id) },
        { label: x.facts, items: dd.facts },
        { label: x.code, items: dd.code },
      ], esc, label));
    }
    parts.push("</section>");
    return parts.join("");
  });

  const notice = decisionListNotice(doc);
  const body = [
    `<h1>${esc(t.title)}: ${esc(doc.project)}</h1>`,
    `<p>${esc(t.generated)}: ${esc(doc.generated_at)}</p>`,
    `<h2>${esc(t.decisions)}</h2>`,
    notice ? `<p>${esc(notice)}</p>` : "",
    ...decisions,
    `<h2>${esc(doc.decisions.length > 0 ? x.general : t.results)}</h2>`,
    resultsTable(doc.results.filter((r) => !owned.has(r))),
  ];
  const next = [...new Set(doc.results.flatMap((r) => r.actions.map((a) => `${a.actor}: ${a.do.argv.join(" ")}`)))];
  if (next.length > 0) body.push(`<h2>${esc(t.next)}</h2><ul>${next.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>`);

  return [
    "<!doctype html>",
    `<html lang="${esc(doc.lang)}"><head><meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    `<title>${esc(t.title)}: ${esc(doc.project)}</title>`,
    "<style>body{font-family:sans-serif;max-width:1200px;margin:1em auto;padding:0 1em}table{border-collapse:collapse;margin:.5em 0}th,td{border:1px solid #999;padding:2px 6px;text-align:left;vertical-align:top;overflow-wrap:anywhere}blockquote{margin:.3em 0;padding-left:.8em;border-left:3px solid #bbb;white-space:pre-wrap;overflow-wrap:anywhere}section{border-top:2px solid #ccc;margin-top:1em}svg{max-width:100%;height:auto}</style>",
    `</head><body>${body.join("\n")}</body></html>\n`,
  ].join("\n");
}
