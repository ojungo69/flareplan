import { describe, expect, it } from "vitest";
import { renderReportHtml } from "../../src/report/html.ts";
import { buildReport, type ReportDocument } from "../../src/report/report.ts";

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
        obligations: { open: 0, passed: 1, weak: 0, failed: 0, waived: 0 },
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
      facts: [{ id: "sf_1", url, section: HOSTILE, quote: HOSTILE, freshness: "fresh", needs_review: false, suspicious_content: false }],
      by_decision: {
        dec_1: {
          facts: ["sf_1"],
          code: [HOSTILE, "src/a.ts"],
          subjects: ["dec_1", "req_1", "src/a.ts"],
          proof: [{ id: "obl_1", statement: HOSTILE, status: "passed", strength: "strong", test: HOSTILE, label: "agent-authored, unreviewed", candidate: "other" }],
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

  const result = (subject: string, rule = "r") =>
    ({ rule, rule_version: 1, rule_kind: "deterministic", subject, status: "fail", freshness: "fresh", provenance: "observed", severity: "high", message: "m", evidence: [], scope: "project", actions: [], inputs_digest: "sha256:aa", reused: false }) as unknown as ReportDocument["results"][number];

  it("shows the test label and the option a proof belongs to, and says when it is not the selected one", () => {
    expect(html).toContain("agent-authored, unreviewed");
    expect(html).toMatch(/other[^<]*<\/td>/);
    expect(html).toContain("not the selected option");
  });

  it("puts a result under the decision when its subject is a requirement or code key of that decision, by exact match only", () => {
    const base = hostileDoc("https://developers.cloudflare.com/kv/");
    const d2 = { ...base.decisions[0]!, id: "dec_1-b", title: "Second" };
    const out = renderReportHtml({ ...base, decisions: [base.decisions[0]!, d2], results: [result("req_1", "by.req"), result("src/a.ts", "by.code"), result("dec_1-b", "by.second"), result("elsewhere", "by.none")], detail: { ...base.detail!, by_decision: { ...base.detail!.by_decision, "dec_1-b": { facts: [], code: [], subjects: ["dec_1-b"], proof: [] } } } });
    const [first, rest] = out.split("<h3>Second");
    const [second, general] = rest!.split("Other check results");
    expect(first).toContain("by.req");
    expect(first).toContain("by.code");
    expect(first).not.toContain("by.second");
    expect(second).toContain("by.second");
    expect(second).not.toContain("by.req");
    expect(general).toContain("by.none");
  });

  it("names a fact or requirement the model does not have instead of a bare ID", () => {
    const base = hostileDoc("https://developers.cloudflare.com/kv/");
    const out = renderReportHtml({ ...base, detail: { ...base.detail!, requirements: [], facts: [], by_decision: { dec_1: { ...base.detail!.by_decision.dec_1!, facts: ["SF-gone"] } } } });
    expect(out).toContain("<li>SF-gone: not found</li>");
    expect(out).toContain("<li>req_1: not found</li>");
  });

  it("marks a fact that needs review or carries instruction-like text", () => {
    const base = hostileDoc("https://developers.cloudflare.com/kv/");
    const f = { ...base.detail!.facts[0]!, needs_review: true, suspicious_content: true };
    const out = renderReportHtml({ ...base, detail: { ...base.detail!, facts: [f] } });
    expect(out).toContain("needs review");
    expect(out).toContain("suspicious content");
  });

  it("drops U+061C, lists code dependencies in full, and never splits a surrogate pair", () => {
    const key = `kv.read-then-write:src/booking.ts#claimSlot-${"😀".repeat(30)}`;
    const base = hostileDoc("https://developers.cloudflare.com/kv/");
    const out = renderReportHtml({ ...base, project: "a\u061cb", detail: { ...base.detail!, by_decision: { dec_1: { ...base.detail!.by_decision.dec_1!, code: [key] } } } });
    expect(out).not.toContain("\u061c");
    expect(out.split(key).length - 1).toBeGreaterThanOrEqual(1);
    expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });

  it("shows a URL with a query as text, not a link", () => {
    const out = renderReportHtml(hostileDoc("https://developers.cloudflare.com/kv/?token=abc"));
    expect(out).not.toContain("<a ");
  });

  it("runs the redaction hook on every string before escaping", () => {
    const out = renderReportHtml(hostileDoc("https://developers.cloudflare.com/kv/"), (s) => s.replaceAll("acct1234", "<account>"));
    const withId = renderReportHtml({ ...hostileDoc("https://developers.cloudflare.com/kv/"), project: "acct1234" }, (s) => s.replaceAll("acct1234", "<account>"));
    expect(out).not.toContain("<account>");
    expect(withId).toContain("&lt;account&gt;");
    expect(withId).not.toContain("<account>");
  });

  it("buildReport carries the test label and option of each obligation into the detail", () => {
    const o = { id: "OBL-a", statement: "s", status: "passed", strength: "strong", candidate: "other", reviewed_by_human: false, test: { runner: "vitest", file: "t.ts", args: [] } };
    const d = { id: "DEC-a", key: "k", title: "T", status: "accepted", review: "draft", revision: "r", selected: "keep", requirements: [], context: "", drivers: [], candidates: [], not_selected: [], judgments: [], obligations: [o], deps: { facts: {}, code: {} } };
    const out = buildReport({ settings: { project: "p" }, now: "2026-12-06T10:00:00.000Z", decisions: [d] } as unknown as Parameters<typeof buildReport>[0], [], "en", true, true);
    expect(out.detail?.by_decision["DEC-a"]?.proof[0]).toMatchObject({ label: "agent-authored, unreviewed", candidate: "other" });
  });
});
