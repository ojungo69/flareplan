import { describe, expect, it } from "vitest";
import { md } from "../../src/report/madr.ts";
import { buildReport, renderReportMarkdown, type ReportDocument } from "../../src/report/report.ts";

const base = (over: Partial<ReportDocument["decisions"][number]> = {}): ReportDocument => ({
  schema_version: 1, generated_at: "t", lang: "en", project: "p", ledger_loaded: true, results: [],
  decisions: [{
    id: "dec_1", key: "k", title: "T", status: "accepted", review: "reviewed", revision: "sha256:aa", selected: "c1", requirements: ["req_1"],
    context: "ctx", drivers: ["d"], candidates: [{ key: "c1", title: "C" }], not_selected: [], obligations: { open: 0, passed: 0, weak: 0, failed: 0, waived: 0 }, ...over,
  }],
});

describe("report.md escapes record text with md()", () => {
  it("neutralises links, html, headings and a hostile project name", () => {
    const text = renderReportMarkdown({
      ...base({ title: "[docs](https://evil.example) <img src=x>", drivers: ["# Big", "<b>x</b>"], context: "<img src=x>\n# h", selected: "[a]", not_selected: [{ candidate: "<i>", state: "s", reason: "[r](u)" }] }),
      project: "<script>x</script>",
    });
    expect(text).not.toMatch(/<(img|b|i|script)/);
    expect(text).not.toMatch(/[^\\]\]\(/);
    expect(text).not.toMatch(/^- # Big/m);
    expect(text).not.toMatch(/^> # h/m);
  });
});

describe("md()", () => {
  it("breaks bare URLs so GFM does not autolink them", () => {
    const out = md("see https://evil.example and www.evil.example");
    expect(out).not.toMatch(/[^\\]:\/\//);
    expect(out).not.toMatch(/www[^\\]\./);
  });
  it("escapes the delimiter of an ordered-list start, not the digit", () => {
    expect(md("1. Use D1")).toBe("1\\. Use D1");
    expect(md("2) x")).toBe("2\\) x");
  });
});

describe("obligation counts", () => {
  const ob = (candidate: string, status: string, strength: string) => ({ id: "o", candidate, status, strength });
  it("counts only the selected candidate, and a weak pass is not a plain pass", () => {
    const d = { id: "dec_1", key: "k", title: "T", status: "accepted", review: "reviewed", revision: "r", selected: "c1", requirements: [], context: "", drivers: [], candidates: [], not_selected: [], deps: { facts: {}, code: {} },
      obligations: [ob("c1", "passed", "weak"), ob("c2", "open", "none"), ob("c1", "passed", "strong")] };
    const r = buildReport({ decisions: [d], now: "t", settings: { project: "p" } } as never, [], "en");
    expect(r.decisions[0]!.obligations).toEqual({ open: 0, passed: 1, weak: 1, failed: 0, waived: 0 });
    expect(renderReportMarkdown(r)).toContain("weak 1");
  });
});
