import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { digest } from "../../src/core/canonical.ts";
import { redactOutput } from "../../src/core/redact.ts";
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
        obligations: { open: 0, passed: 1, weak: 0, stale: 0, uncited: 0, failed: 0, waived: 0 },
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
          proof: [{ id: "obl_1", statement: HOSTILE, status: "passed", strength: "strong", freshness: "current", test: HOSTILE, label: "agent-authored, unreviewed", candidate: "other", last_run: null }],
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

  it("shows a URL whose destination is redacted as text", () => {
    const marker = "test-account-marker";
    const url = `https://developers.cloudflare.com/kv/${marker}/`;
    const out = renderReportHtml(hostileDoc(url), (s) => s.replaceAll(marker, "<account>"));
    expect(out).toContain("/kv/&lt;account&gt;/");
    expect(out).not.toContain("<a ");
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

  describe("redaction runs on the whole string, before shortening and escaping", () => {
    const TOKEN = createHash("sha256").update("flareplan fake token html.test.ts 0").digest("base64url").slice(0, 40);
    const redact = (t: string) => redactOutput(t, { accountIds: [] });
    const tokDoc = () => {
      const base = hostileDoc("https://developers.cloudflare.com/kv/");
      const d = { ...base.decisions[0]!, title: TOKEN };
      return { ...base, project: "p", decisions: [d], results: [], detail: { ...base.detail!, requirements: [{ id: "req_1", key: TOKEN, title: "t" }], by_decision: { dec_1: { ...base.detail!.by_decision.dec_1!, code: [`src/x.ts#${TOKEN}`] } } } };
    };
    it("leaves no 12-character prefix of a token in a label, a heading, a code key or the aria-label", () => {
      const out = redact(renderReportHtml(tokDoc(), redact));
      expect(out).toContain("<svg");
      expect(out).not.toContain(TOKEN.slice(0, 12));
    });
    it.each(["\u200b", "\u0001", "\u0085", "\u00ad", "\u180e", "\ufff9", "\u{e0041}"])("redacts a Bearer token separated by %j without writing a raw tag", (sep) => {
      const base = hostileDoc("https://developers.cloudflare.com/kv/");
      const out = redact(renderReportHtml({ ...base, decisions: [{ ...base.decisions[0]!, context: `auth: Bearer${sep}abc123def456 end` }] }, redact));
      expect(out).not.toContain("abc123def456");
      expect(out).not.toContain("<redacted>");
      expect(out).toContain("Bearer &lt;redacted&gt; end");
    });
  });

  describe("cited facts, tamper findings and local runs", () => {
    const ev = (e: object) => ({ evidence: [e] });
    const claim = (e: object) => ({ about: "REQ-1", verdict: "supports", text: "t", by: "agent", provenance: "inferred", ...ev(e) });
    const dec = (over: object = {}) => ({ id: "DEC-a", key: "k", title: "T", status: "accepted", review: "draft", revision: "r", selected: "keep", requirements: ["REQ-1"], context: "", drivers: [], not_selected: [], judgments: [{ about: { requirement: "REQ-1", candidate: "keep" }, verdict: "supports", reasoning: "r", evidence: [{ fact: "SF-judged" }], accepted: true }],
      candidates: [{ key: "keep", title: "K", kind: "x", products: [], claims: [claim({ fact: "SF-claimed" })] }],
      obligations: [{ id: "OBL-a", statement: "s", status: "passed", strength: "strong", candidate: "keep", reviewed_by_human: false, test: { runner: "vitest", file: "t.ts", args: [] }, last_run: { run: "sha256:r1", at: "2026-12-05T00:00:00.000Z" } }, { id: "OBL-b", statement: "s", status: "passed", strength: "strong", candidate: "keep", reviewed_by_human: false, test: { runner: "vitest", file: "t.ts", args: [] }, last_run: { run: "sha256:r2", at: "2026-12-05T00:00:00.000Z" } }, { id: "OBL-c", statement: "s", status: "open", strength: "none", candidate: "keep", reviewed_by_human: false, test: { runner: "vitest", file: "t.ts", args: [] }, last_run: null }],
      deps: { facts: { "SF-dep": "sha256:x" }, code: {} }, ...over });
    const model = (d: object) => ({ settings: { project: "p" }, now: "2026-12-06T10:00:00.000Z", decisions: [d], requirements: [{ id: "REQ-1", input: { key: "r1", title: "R" } }], facts: new Map(["SF-dep", "SF-claimed", "SF-judged"].map((id) => [id, { url: "https://developers.cloudflare.com/kv/", section: "s", quote: `q-${id}`, freshness: "fresh", needs_review: false, suspicious_content: false }])) }) as unknown as Parameters<typeof buildReport>[0];
    const fail = (subject: string) => ({ rule: "ledger.out_of_band_edit", rule_version: 1, rule_kind: "deterministic", subject, status: "fail", freshness: "current", provenance: "observed", severity: "high", message: "m", evidence: [], scope: "project", actions: [], inputs_digest: "sha256:aa", reused: false }) as unknown as ReportDocument["results"][number];

    it("lists the facts cited by claims and judgments as well as by deps", () => {
      const out = renderReportHtml(buildReport(model(dec()), [], "en", true, true));
      for (const id of ["SF-dep", "SF-claimed", "SF-judged"]) expect(out).toContain(`q-${id}`);
      const gone = renderReportHtml(buildReport({ ...model(dec()), facts: new Map() } as never, [], "en", true, true));
      expect(gone).toContain("SF-claimed: not found");
    });
    it("lists code cited only by claims and judgments alongside the dependency snapshot", () => {
      const old = "kv.read:src/previous.ts#previous";
      const claimed = "kv.read:src/claim.ts#claim";
      const judged = "kv.read:src/judgment.ts#judge";
      const d = dec({
        deps: { facts: {}, code: { [old]: "sha256:x" } },
        candidates: [{ key: "keep", title: "K", claims: [claim({ code: claimed }), claim({ code: old })] }],
        judgments: [ev({ code: judged })],
      });
      const report = buildReport(model(d), [], "en", true, true);
      expect(report.detail?.by_decision["DEC-a"]?.code).toEqual([old, claimed, judged]);
      const html = renderReportHtml(report);
      for (const key of [claimed, judged]) expect(html).toContain(key);
    });

    it("shows an unrecognized local run record as unknown", () => {
      const report = buildReport(model(dec()), [], "en", true, true, new Map([["sha256:r1", "not recorded here"]]));
      expect(report.detail?.by_decision["DEC-a"]?.proof[0]?.last_run?.where).toBe("unknown");
    });

    it("puts a finding about the decision record or a cited fact record in that decision's section, with a mark", () => {
      const out = renderReportHtml(buildReport(model(dec()), [fail("ledger/decisions/DEC-a.json"), fail("ledger/facts/SF-judged.json"), fail("ledger/decisions/DEC-b.json"), fail("ledger/decisions/DEC-a.json.bak")], "en", true, true));
      const [sec, rest] = out.split("</section>");
      expect(sec).toContain("ledger/decisions/DEC-a.json");
      expect(sec).toContain("ledger/facts/SF-judged.json");
      expect(sec).toContain("[hand-edited record]");
      expect(sec).not.toContain("DEC-b");
      expect(rest).toContain("DEC-b.json");
      expect(rest).toContain("DEC-a.json.bak");
    });
    it("says where each proof last ran, and Statement heads the statement column", () => {
      const local = new Map([["sha256:r1", null]]);
      const out = renderReportHtml(buildReport(model(dec()), [], "en", true, true, local));
      expect(out).toMatch(/OBL-a<\/td>[\s\S]*?here \(2026-12-05/);
      expect(out).toMatch(/OBL-b<\/td>[\s\S]*?elsewhere, not run here/);
      expect(out).toMatch(/OBL-c<\/td>[\s\S]*?never run/);
      expect(out).toContain("<th>Statement</th>");
      expect(renderReportHtml(buildReport(model(dec()), [], "en", true, true))).toContain("unknown (2026-12-05");
    });
    it("counts and marks a strong pass as stale once the code it ran on changed, and as passed while it is current", () => {
      const files = [["src/a.ts", "sha256:new"]] as const;
      const code = { id: "c", files: files.map(([path, d]) => ({ path, digest: d })), facts: [], scope: { examined: ["src/a.ts"], not_examined: [] } };
      const obligation = { id: "OBL-a", statement: "s", status: "passed", strength: "strong", candidate: "keep", reviewed_by_human: false, test: { runner: "vitest", file: "t.ts", args: [], file_digest: "sha256:t" }, last_run: { run: "sha256:r1", at: "2026-12-05T00:00:00.000Z", code_digest: digest({ files }) } };
      // The decision recorded src/a.ts with `recorded`; the code snapshot now has sha256:new.
      const html = (recorded: string) => renderReportHtml(buildReport({ ...model(dec({ obligations: [obligation], deps: { facts: {}, code: { "kv.read:src/a.ts#f": recorded } } })), code, obligationTests: new Map([["t.ts", "sha256:t"]]) } as never, [], "en", true, true));
      const current = html("sha256:new");
      expect(current).toContain("open 0, passed 1, weak 0, stale 0, uncited 0, failed 0, waived 0");
      expect(current).toMatch(/OBL-a<\/td>[\s\S]*?<td>strong<\/td><td>current<\/td>/);
      const stale = html("sha256:old");
      expect(stale).toContain("open 0, passed 0, weak 0, stale 1, uncited 0, failed 0, waived 0");
      expect(stale).toMatch(/OBL-a<\/td>[\s\S]*?<td>strong<\/td><td>stale<\/td>/);
    });
  });
});
