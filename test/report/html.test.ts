import { describe, expect, it } from "vitest";
import { renderReportHtml } from "../../src/report/html.ts";
import type { ReportDocument } from "../../src/report/report.ts";

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;
const HOSTILE = [`<script>alert(1)</script>`, `"><img src=x onerror=alert(1)>`, `javascript:alert(1)`, "x".repeat(5000)].join(" ");

function doc(over: Partial<ReportDocument> = {}): ReportDocument {
  return { schema_version: 1, generated_at: "2026-12-06T10:00:00.000Z", lang: "en", project: "p", ledger_loaded: true, decisions: [], results: [], ...over };
}

const hostileDoc = (url: string) =>
  doc({
    project: HOSTILE,
    decisions: [
      {
        id: "dec_1",
        key: "k",
        title: "T",
        status: "accepted",
        review: "reviewed",
        revision: "sha256:aa",
        selected: "c1",
        requirements: ["req_1"],
        context: HOSTILE,
        drivers: [HOSTILE],
        candidates: [{ key: "c1", title: "C" }],
        not_selected: [],
        obligations: { open: 0, passed: 1, failed: 0, waived: 0 },
      },
    ],
    results: [
      {
        rule: "r", rule_version: 1, rule_kind: "deterministic", subject: HOSTILE, status: "pass", freshness: "fresh", provenance: "observed",
        severity: "info", message: HOSTILE, evidence: [], scope: "project", actions: [], inputs_digest: "sha256:aa", reused: false,
      } as unknown as ReportDocument["results"][number],
    ],
    detail: {
      requirements: [{ id: "req_1", key: "r1", title: HOSTILE }],
      facts: [{ id: "sf_1", url, section: HOSTILE, quote: HOSTILE, freshness: "fresh" }],
      by_decision: {
        dec_1: {
          facts: ["sf_1"],
          code: [HOSTILE, "src/a.ts"],
          proof: [{ id: "obl_1", statement: HOSTILE, status: "passed", strength: "strong", test: HOSTILE }],
        },
      },
    },
  });

describe("renderReportHtml", () => {
  const html = renderReportHtml(hostileDoc("https://developers.cloudflare.com/kv/"));

  it("has no script, no on* attribute, no javascript: link, and exactly the CSP meta", () => {
    expect(html.toLowerCase()).not.toContain("<script");
    expect(html).not.toMatch(/<[^>]*\son\w+\s*=/i);
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).toContain(CSP);
    expect(html.match(/Content-Security-Policy/g)).toHaveLength(1);
  });

  it("hostile strings in title, context, quote and code key appear escaped", () => {
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img");
    expect(html).toContain("x".repeat(5000));
  });

  it("links an allowed https docs host and shows anything else as text", () => {
    expect(html).toContain(`<a href="https://developers.cloudflare.com/kv/" rel="noopener noreferrer">`);
    for (const bad of ["http://developers.cloudflare.com/kv/", "https://evil.example/x", "javascript:alert(1)", "https://developers.cloudflare.com@evil.example/", "https://raw.githubusercontent.com/evil/x"]) {
      const out = renderReportHtml(hostileDoc(bad));
      expect(out).not.toContain("<a ");
      expect(out).toContain(bad);
    }
  });

  it("draws the dependency graph as inline svg with escaped labels", () => {
    expect(html).toContain("<svg");
    expect(html).not.toMatch(/<svg[^>]*\shref/);
    expect(html).toContain("src/a.ts");
  });

  it("keeps the four axes in separate columns and labels follow --lang", () => {
    expect(html).toContain("<th>Status</th><th>Freshness</th><th>Provenance</th><th>Severity</th>");
    expect(renderReportHtml({ ...hostileDoc("https://developers.cloudflare.com/"), lang: "ja" })).toContain("<th>鮮度</th>");
  });

  it("the report of an empty project is a complete document", () => {
    const out = renderReportHtml(doc());
    expect(out.startsWith("<!doctype html>")).toBe(true);
    expect(out.trimEnd().endsWith("</html>")).toBe(true);
    expect(out).toContain(CSP);
    expect(out).toContain("No decisions recorded yet.");
    expect(renderReportHtml(doc({ ledger_loaded: false }))).toContain("could not be read");
  });
});
