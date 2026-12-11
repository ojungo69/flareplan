import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EXPLANATIONS } from "../../src/commands/explain-code.ts";
import { renderReportMarkdown } from "../../src/report/report.ts";
import { ERROR_CODES, exitCodeFor } from "../../src/core/errors.ts";
import { BOOKING_KV, PROPOSAL, sandbox, type Sandbox } from "../cli/helpers.ts";

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
});
afterEach(() => sb.cleanup());

type Content = { format: string; lang: string; content: unknown };
const reportOf = (r: { env: { results: unknown[] } | null }) => (r.env?.results[0] as { report: Content }).report;

describe("report", { timeout: 30_000 }, () => {
  beforeEach(async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
  });

  it("json: a stable document with the decision and the results, in either language", async () => {
    const r = await sb.run(["report", "--format", "json", "--json"]);
    expect(r.exit).toBe(4); // Actions remain, as check says (decision 18)
    const { format, lang, content } = reportOf(r);
    expect([format, lang]).toEqual(["json", "en"]);
    const doc = content as { decisions: unknown[]; results: unknown[] };
    expect(doc).toMatchObject({ schema_version: 1, project: "booking-app", generated_at: "2026-12-06T10:00:00.000Z" });
    expect(doc.decisions).toHaveLength(1);
    expect(doc.results.length).toBeGreaterThan(0);
    // The status axes stay separate fields in every result.
    expect(doc.results[0]).toHaveProperty("freshness");
    expect(doc.results[0]).toHaveProperty("provenance");
  });

  it("carries check's Actions, state and exit code, with and without --allow-needs (decision 18)", async () => {
    for (const [extra, exit] of [[[], 4], [["--allow-needs"], 1]] as const) {
      const c = await sb.run(["check", "--json", ...extra]);
      const r = await sb.run(["report", "--format", "json", "--json", ...extra]);
      // Control: check has Actions left, and a counted fail that shows once --allow-needs lifts exit 4.
      expect(c.exit).toBe(exit);
      expect(c.env!.actions.length).toBeGreaterThan(0);
      expect(r.env!.actions).toEqual(c.env!.actions);
      expect([r.env!.state, r.env!.done, r.exit]).toEqual([c.env!.state, c.env!.done, c.exit]);
    }
  });

  it("md: English by default, Japanese with --lang ja, record text unchanged", async () => {
    const en = reportOf(await sb.run(["report", "--json"])).content as string;
    expect(en).toContain("## Decisions");
    expect(en).toContain("| Rule | Subject | Status | Freshness | Provenance | Severity | Message |");
    const ja = reportOf(await sb.run(["report", "--lang", "ja", "--json"])).content as string;
    expect(ja).toContain("## 判断");
    expect(ja).toContain("## 検査の結果");
    // Record text is shown as written, in both languages.
    const doc = reportOf(await sb.run(["report", "--format", "json", "--json"])).content as { decisions: { drivers: string[]; title: string }[] };
    expect(doc.decisions[0]!.drivers.length).toBeGreaterThan(0);
    for (const text of [en, ja]) {
      expect(text).toContain(doc.decisions[0]!.title);
      expect(text).toContain(doc.decisions[0]!.drivers[0]!);
    }
    for (const text of [en, ja]) {
      expect(text).not.toContain("FLAREPLAN_CANARY_TOKEN_0001");
      expect(text).not.toContain("00000000000000000000000000000001");
    }
  });

  it("text mode prints the Markdown itself; html is one inert file; other formats are refused with the allowed ones", async () => {
    const text = await sb.run(["report"]);
    expect(text.out.startsWith("# FlarePlan report: booking-app")).toBe(true);
    const html = await sb.run(["report", "--format", "html"]);
    expect(html.exit).toBe(4); // the file is printed although Actions remain (decision 18)
    expect(html.out.startsWith("<!doctype html>")).toBe(true);
    expect(html.out).toContain("Content-Security-Policy");
    expect(html.out.toLowerCase()).not.toContain("<script");
    expect(html.out).toContain("<svg");
    expect(html.out).toContain("Cited facts");
    const bad = await sb.run(["report", "--format", "pdf", "--json"]);
    expect(bad.exit).toBe(2);
    expect(bad.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "pdf", allowed: ["md", "json", "html"] });
  });

  it("html: a result about the decision's requirement or code sits in its section", async () => {
    const html = (await sb.run(["report", "--format", "html"])).out;
    const section = html.slice(html.indexOf("<section>"), html.indexOf("</section>"));
    expect(section).toContain("kv.atomic-requirement");
    expect(section).toContain("kv.read-then-write:src/booking.ts#claimSlot");
  });

  it("html: redaction markers come out as text, not as tags", async () => {
    const req = join(sb.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace(/^title: .*$/m, "title: double booking Bearer abc123def456"));
    const html = (await sb.run(["report", "--format", "html"])).out;
    expect(html).toContain("Bearer &lt;redacted&gt;");
    expect(html).not.toContain("<redacted>");
  });

  it("html with --json puts cited quotes and headings only in untrusted[], not in results[].report.content", async () => {
    const r = await sb.run(["report", "--format", "html", "--json"]);
    const content = reportOf(r).content as string;
    expect(r.env?.untrusted.length).toBeGreaterThan(0);
    const texts = r.env!.untrusted.map((u) => u.text);
    expect(texts.every((t) => t.length < 20 || !content.includes(t.slice(0, 40)))).toBe(true);
    // The quotes and headings are the facts' documented text; the other entries are the config strings that the check
    // results in the report show (decision 16), listed from the config.
    const documented = r.env!.untrusted.filter((u) => u.provenance === "documented");
    expect(documented.length).toBeGreaterThan(0);
    expect(documented.every((u) => u.source.startsWith("SF-"))).toBe(true);
    expect(r.env!.untrusted.filter((u) => u.provenance !== "documented").every((u) => u.provenance === "observed" && u.source.startsWith("wrangler.jsonc#"))).toBe(true);
  });

  it("lists a hand-edited ledger record as a result, and names an unreadable one instead of failing", async () => {
    const dir = join(sb.repo, ".flareplan/ledger/decisions");
    const [file] = (await readdir(dir)).filter((n) => n.endsWith(".json"));
    const path = join(dir, file!);
    const original = await readFile(path, "utf8");
    await writeFile(path, original.replace('"status": "proposed"', '"status": "accepted"'));
    const edited = reportOf(await sb.run(["report", "--format", "json", "--json"])).content as { results: { rule: string }[] };
    expect(edited.results.map((r) => r.rule)).toContain("ledger.out_of_band_edit");
    await writeFile(path, "{ not json");
    const broken = await sb.run(["report", "--format", "json", "--json"]);
    expect(broken.exit).toBe(4); // the ledger problem's Action remains, as in check (decision 18)
    expect((reportOf(broken).content as { results: { rule: string }[] }).results.map((r) => r.rule)).toContain("ledger.bad_schema");
  });

  it("a broken facts file never turns into 'no decisions': the report says the ledger was not loaded", async () => {
    await mkdir(join(sb.repo, ".flareplan/ledger/facts"), { recursive: true });
    await writeFile(join(sb.repo, ".flareplan/ledger/facts/SF-bogus-fact.json"), "{ not json");
    const json = reportOf(await sb.run(["report", "--format", "json", "--json"])).content as { ledger_loaded: boolean; project: string };
    expect(json).toMatchObject({ ledger_loaded: false, project: "booking-app" });
    for (const lang of ["en", "ja"]) {
      const md = reportOf(await sb.run(["report", "--lang", lang, "--json"])).content as string;
      expect(md).not.toContain("No decisions recorded yet.");
      expect(md).not.toContain("記録された判断はまだありません。");
      expect(md).toContain(lang === "en" ? "The ledger could not be read" : "台帳を読めませんでした");
    }
  });

  it("redacts a Bearer value before JSON escapes the control character that separates it", async () => {
    const dir = join(sb.repo, ".flareplan/ledger/decisions");
    const file = join(dir, (await readdir(dir)).find((name) => name.endsWith(".json"))!);
    const decision = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...decision, context: "auth: Bearer\u0001example123value end" }));
    for (const flags of [[], ["--json"]]) {
      const out = await sb.run(["report", "--format", "json", ...flags]);
      const doc = (out.env ? reportOf(out).content : JSON.parse(out.out)) as { decisions: { context: string }[] };
      expect.soft(out.out.includes("example123value")).toBe(false);
      expect.soft(doc.decisions[0]?.context).toBe("auth: Bearer <redacted> end");
    }
  });

  it("bidi overrides and zero-width characters in record text never reach the Markdown", () => {
    const doc = { schema_version: 1, generated_at: "x", lang: "en", project: "p\u202ex", ledger_loaded: true, decisions: [], results: [] };
    const md = renderReportMarkdown(doc as never);
    expect(md).not.toMatch(/[\u202a-\u202e\u200b-\u200f\u2060-\u2069\ufeff]/);
  });

  it("writes nothing under the repo state root", async () => {
    const list = async () => (await readdir(join(sb.repo, ".flareplan"), { recursive: true })).sort();
    const before = await list();
    await sb.run(["report", "--json"]);
    expect(await list()).toEqual(before);
  });
});

describe("explain-code", { timeout: 30_000 }, () => {
  it("explains that a lock naming a live PID needs manual recovery if the PID has been reused", () => {
    expect(EXPLANATIONS.E_LOCKED.en.meaning).toMatch(/live PID/i);
    expect(EXPLANATIONS.E_LOCKED.en.fix).toMatch(/if no FlarePlan process .*delete/i);
    expect(EXPLANATIONS.E_LOCKED.ja.meaning).toContain("PID");
    expect(EXPLANATIONS.E_LOCKED.ja.fix).toContain("削除");
  });

  it("has an English and a Japanese explanation for every error code", () => {
    expect(Object.keys(EXPLANATIONS).sort()).toEqual([...ERROR_CODES].sort());
    for (const code of ERROR_CODES) {
      for (const t of [EXPLANATIONS[code].en, EXPLANATIONS[code].ja]) {
        expect(t.meaning.length).toBeGreaterThan(10);
        expect(t.fix.length).toBeGreaterThan(5);
      }
      // The Japanese text really is Japanese.
      expect(EXPLANATIONS[code].ja.meaning).toMatch(/[぀-ヿ一-鿿]/);
    }
  });

  it.each([...ERROR_CODES])("%s prints both languages and its exit code", async (code) => {
    const r = await sb.run(["explain-code", code, "--json"]);
    expect(r.exit).toBe(0);
    expect(r.env?.results).toEqual([{ code, exit_code: exitCodeFor(code), en: EXPLANATIONS[code].en, ja: EXPLANATIONS[code].ja }]);
  });

  it("E_REMOTE_BINDING points at --allow-remote, not at shared_resources; E_FETCH_DENIED lists the GitHub host", () => {
    for (const lang of ["en", "ja"] as const) {
      const t = EXPLANATIONS.E_REMOTE_BINDING[lang];
      expect(t.fix).toContain("--allow-remote");
      expect(`${t.meaning}${t.fix}`).not.toContain("shared_resources");
      expect(EXPLANATIONS.E_FETCH_DENIED[lang].fix).toContain("raw.githubusercontent.com/cloudflare/");
    }
  });

  it("--lang ja renders the Japanese text; an unknown code gets did_you_mean", async () => {
    const ja = await sb.run(["explain-code", "E_REVISION_CONFLICT", "--lang", "ja"]);
    expect(ja.out).toContain("直し方");
    expect(ja.out).toContain("終了コード 3");
    const bad = await sb.run(["explain-code", "E_REVISION_CONFLCT", "--json"]);
    expect(bad.exit).toBe(2);
    expect(bad.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", did_you_mean: ["E_REVISION_CONFLICT"] });
    expect((await sb.run(["explain-code", "--json"])).exit).toBe(2);
  });
});
