import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { md } from "../../src/report/madr.ts";
import { renderReportHtml } from "../../src/report/html.ts";
import { redactOutput } from "../../src/core/redact.ts";
import { buildReport, renderReportMarkdown, type ReportDocument } from "../../src/report/report.ts";

const redact = (s: string) => redactOutput(s, { accountIds: [] });
const TOKEN = createHash("sha256").update("flareplan fake token report-escape.test.ts 0").digest("base64url").slice(0, 40);

const base = (over: Partial<ReportDocument["decisions"][number]> = {}): ReportDocument => ({
  schema_version: 1, generated_at: "t", lang: "en", project: "p", ledger_loaded: true, results: [],
  decisions: [{
    id: "dec_1", key: "k", title: "T", status: "accepted", review: "reviewed", revision: "sha256:aa", selected: "c1", requirements: ["req_1"],
    context: "ctx", drivers: ["d"], candidates: [{ key: "c1", title: "C" }], not_selected: [], obligations: { open: 0, passed: 0, weak: 0, stale: 0, uncited: 0, failed: 0, waived: 0 }, ...over,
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
    expect(r.decisions[0]!.obligations).toEqual({ open: 0, passed: 1, weak: 1, stale: 0, uncited: 0, failed: 0, waived: 0 });
    expect(renderReportMarkdown(r)).toContain("weak 1");
  });
});

describe("md() and email addresses", () => {
  it.each(["contact a@evil.example", "mailto:a@evil.example", "xmpp:a@evil.example"])("preserves %j as Markdown prose", (s) => {
    expect(md(s)).toBe(s);
  });
});

const result = (over: Record<string, unknown> = {}) =>
  ({ rule: "r", rule_version: 1, rule_kind: "deterministic", subject: "s", status: "fail", freshness: "current", provenance: "observed", severity: "high", message: "m", evidence: [], scope: "project", actions: [], inputs_digest: "sha256:aa", reused: false, ...over }) as unknown as ReportDocument["results"][number];

describe("report.md redacts before it escapes", () => {
  it.each([renderReportMarkdown, renderReportHtml])("protects legacy paths and split tokens before formatting", (render) => {
    const value = "Bearer " + TOKEN.slice(0, 20) + "\t" + TOKEN.slice(20);
    const out = render(base({ title: value, context: "env.use:src/index.ts#$u002fUsers$u002ffixture-user" }), redact);
    expect(out.includes(TOKEN.slice(-10))).toBe(false);
    expect(out).not.toContain("fixture-user");
    expect(out).toContain("Bearer &lt;redacted&gt;");
  });
  it("redacts a Bearer token that md() would otherwise split (www.)", () => {
    const out = renderReportMarkdown(base({ title: "auth Bearer abcwww.def123ghi" }), redact);
    expect(out).not.toContain("def123ghi");
    expect(out).toContain("&lt;redacted&gt;");
  });
  it.each(["\u200b", "\u0001", "\u0085", "\u00ad", "\u180e", "\ufff9", "\u{e0041}"])("redacts a Bearer token separated by %j", (sep) => {
    const out = renderReportMarkdown(base({ title: `auth Bearer${sep}def123ghi456` }), redact);
    expect(out).not.toContain("def123ghi456");
    expect(out).toContain("Bearer &lt;redacted&gt;");
  });
  it("redacts a token in a quoted context across lines", () => {
    expect(renderReportMarkdown(base({ context: `Bearer\n${TOKEN}` }), redact)).not.toContain(TOKEN.slice(0, 12));
  });
});

describe("every escaped field of report.md", () => {
  const H = "<img src=x> [a](https://evil.example) a|b";
  const fields: [string, (h: string) => ReportDocument][] = [
    ["project", (h) => ({ ...base(), project: h })],
    ["title", (h) => base({ title: h })],
    ["selected", (h) => base({ selected: h })],
    ["requirements", (h) => base({ requirements: [h] })],
    ["context", (h) => base({ context: h })],
    ["drivers", (h) => base({ drivers: [h] })],
    ["candidate title", (h) => base({ candidates: [{ key: "c1", title: h }] })],
    ["candidate key", (h) => base({ candidates: [{ key: h, title: "C" }] })],
    ["not_selected.candidate", (h) => base({ not_selected: [{ candidate: h, state: "s", reason: "r" }] })],
    ["not_selected.state", (h) => base({ not_selected: [{ candidate: "c", state: h, reason: "r" }] })],
    ["not_selected.reason", (h) => base({ not_selected: [{ candidate: "c", state: "s", reason: h }] })],
    ...["rule", "subject", "status", "freshness", "provenance", "severity", "message"].map((k): [string, (h: string) => ReportDocument] => [`result ${k}`, (h) => ({ ...base(), results: [result({ [k]: h })] })]),
  ];
  it.each(fields)("%s", (_name, make) => {
    const out = renderReportMarkdown(make(H));
    expect(out).not.toMatch(/<img/);
    expect(out).not.toMatch(/[^\\]\]\(/);
    for (const row of out.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Rule"))) expect(row.match(/(?<!\\)\|/g)).toHaveLength(8);
  });
  it("a Next command is one code span, so it can be copied and run", () => {
    const argv = ["flareplan", "review", "<proposal.json>", "--verdict", "<affected|not_affected>", "https://developers.cloudflare.com/kv/", "a`b"];
    const out = renderReportMarkdown({ ...base(), results: [result({ actions: [{ actor: "agent", do: { argv } }] })] });
    expect(out).toContain("- agent: `flareplan review <proposal.json> --verdict <affected|not_affected> https://developers.cloudflare.com/kv/ a b`");
  });
  it("the table row of a result has a literal pipe-free cell structure", () => {
    expect(renderReportMarkdown({ ...base(), results: [result()] })).toContain("| r | s | fail | current | observed | high | m |");
  });
});
