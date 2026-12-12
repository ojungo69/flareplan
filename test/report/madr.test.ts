import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { digest } from "../../src/core/canonical.ts";
import { GENERATED } from "../../src/core/ledger.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import { CheckResult, Decision, SourceFact } from "../../src/core/schema/records.ts";
import { madrLangOf, renderMadr } from "../../src/report/madr.ts";

const json = (rel: string) => JSON.parse(readFileSync(new URL(`../../fixtures/${rel}`, import.meta.url), "utf8"));
const decision = (): Decision => Decision.parse(json("schema/Decision.json"));
const fact = SourceFact.parse(json("schema/SourceFact.json"));
const requirementInput = json("schema/RequirementInput.json");

function model(d: Decision): Model {
  const req = { id: d.requirements[0]!, digest: digest(requirementInput), input: { ...requirementInput, assumptions: ["slots are 15 minutes"] }, file: "inputs/requirements/x.yaml" };
  const code = CodeSnapshot.parse({ ...json("schema/CodeSnapshot.json"), facts: [] });
  return { requirements: [req], code, facts: new Map([[fact.id, fact]]) } as unknown as Model;
}

/** Splits a rendered ADR into its front matter (parsed) and its Markdown body. */
function split(text: string): { front: Record<string, unknown>; body: string } {
  expect(text.startsWith("---\n")).toBe(true);
  const end = text.indexOf("\n---\n", 4);
  expect(end).toBeGreaterThan(0);
  return { front: parseYaml(text.slice(4, end)), body: text.slice(end + 5) };
}

const headings = (body: string) => body.split("\n").filter((l) => /^#{1,3} /.test(l));

const MADR = [
  "## Context and Problem Statement",
  "## Decision Drivers",
  "## Considered Options",
  "## Decision Outcome",
  "### Consequences",
  "### Confirmation",
  "## Pros and Cons of the Options",
  "## More Information",
];

describe("renderMadr", () => {
  it("preserves historical acceptance and names a code reference absent from the current scan", () => {
    const d = decision();
    const text = renderMadr(d, model(d), "en", []);
    expect(text).toContain("accepted when recorded, now insufficient");
    expect(text).toContain("code_not_verified");
    expect(d.judgments[0]?.accepted).toBe(true);
  });

  it("protects context, assumptions and legacy code keys in the Markdown and YAML (#16)", () => {
    const token = createHash("sha256").update("fixture-madr").digest("base64url").slice(0, 40);
    const divided = token.slice(0, 20) + "\t" + token.slice(20);
    const key = "env.use:src/index.ts#$u002fUsers$u002ffixture-user";
    const d = { ...decision(), context: "Context Bearer " + divided, drivers: ["/Users/fixture-home"] };
    const m = model(d);
    m.requirements[0]!.input.assumptions = ["/home/fixture-assumption"];
    m.requirements[0]!.input.links = { code: [key] };
    const result = CheckResult.parse({ ...json("schema/CheckResult.json"), subject: key });
    const rendered = renderMadr(d, m, "en", [result]);
    const { front, body } = split(rendered);
    expect(rendered.includes(token.slice(-10))).toBe(false);
    expect(rendered).not.toMatch(/fixture-(?:user|home|assumption)/);
    expect(front).toMatchObject({ flareplan: { results: [{ status: result.status }] } });
    expect(body).toContain("Context Bearer &lt;redacted&gt;");
    expect(body).toContain(result.rule);
  });

  it("follows the MADR 4 heading order, with one Pros and Cons subsection per option", () => {
    const d = decision();
    const { body } = split(renderMadr(d, model(d), "en", []));
    const h = headings(body);
    expect(h[0]).toBe(`# ${d.title}`);
    expect(h.filter((x) => MADR.includes(x))).toEqual(MADR);
    const pros = h.indexOf("## Pros and Cons of the Options");
    expect(h.slice(pros + 1, h.indexOf("## More Information"))).toEqual(d.candidates.map((c) => `### ${c.title}`));
  });

  it("has MADR front matter, the GENERATED mark on top and a flareplan block", () => {
    const d = decision();
    const result = CheckResult.parse({ ...json("schema/CheckResult.json"), subject: d.id });
    const text = renderMadr(d, model(d), "en", [result]);
    expect(text.split("\n")[1]).toBe(`# ${GENERATED}`);
    const { front } = split(text);
    expect(front).toMatchObject({
      status: d.status,
      date: d.updated_at.slice(0, 10),
      flareplan: {
        schema_version: 1,
        id: d.id,
        revision: d.revision,
        inputs_digest: d.inputs_digest,
        review: d.review,
        requirements: d.requirements,
        assumptions: ["slots are 15 minutes"],
        results: [{ rule: result.rule, subject: d.id, status: result.status, freshness: result.freshness, provenance: result.provenance, severity: result.severity }],
      },
    });
  });

  it("records its language in the front matter, so a rewrite can keep it", () => {
    const d = decision();
    expect(madrLangOf(renderMadr(d, model(d), "ja", []))).toBe("ja");
    expect(madrLangOf(renderMadr(d, model(d), "en", []))).toBe("en");
    expect(madrLangOf("# notes\n\n  lang: ja\n")).toBeNull();
  });

  it("puts machine-checked results under Confirmation, each axis in its own column", () => {
    const d = decision();
    const result = CheckResult.parse({ ...json("schema/CheckResult.json"), subject: d.id });
    const { body } = split(renderMadr(d, model(d), "en", [result]));
    const confirmation = body.slice(body.indexOf("### Confirmation"), body.indexOf("## Pros and Cons"));
    expect(confirmation).toContain("| Rule | Subject | Status | Freshness | Provenance | Severity |");
    expect(confirmation).toContain(`| ${result.rule} | ${d.id} | ${result.status} | ${result.freshness} | ${result.provenance} | ${result.severity} |`);
  });

  it("says not checked when it has no results, never that nothing failed", () => {
    const d = decision();
    const text = renderMadr(d, model(d), "en");
    expect(split(text).front).toMatchObject({ flareplan: { results: "not_checked" } });
    expect(text).toContain("Not checked when this file was written");
  });

  it("keeps record text from adding headings, raw HTML or links", () => {
    const d = { ...decision(), context: "Intro\n## Decision Drivers\n<script>alert(1)</script> [x](https://evil.example/)", title: "# Title" };
    const text = renderMadr(d, model(d), "en", []);
    const { body } = split(text);
    expect(headings(body).filter((x) => x === "## Decision Drivers")).toHaveLength(1);
    expect(headings(body)[0]).toBe("# \\# Title");
    expect(body).not.toContain("<script>");
    // Escaped brackets: Markdown renders them as text, not as a link.
    expect(body).toContain("\\[x\\](https\\://evil.example/)");
  });

  it.each(["~~~ see the old design", "```js", "___"])("keeps record text %j from opening a code block or a rule", (context) => {
    const d = { ...decision(), context, drivers: [context] };
    const lines = split(renderMadr(d, model(d), "en", [])).body.split("\n");
    expect(lines.filter((l) => /^(- )?(`{3}|~{3}|_{3})/.test(l))).toEqual([]);
    expect(lines).toContain(`\\${context}`);
  });

  it("writes Japanese labels for --lang ja and keeps the MADR headings", () => {
    const d = decision();
    const text = renderMadr(d, model(d), "ja", []);
    const { body } = split(text);
    expect(headings(body).filter((x) => MADR.includes(x))).toEqual(MADR);
    expect(body).toContain("選んだ案");
    expect(body).toContain(d.title);
  });
});

describe("renderMadr: tamper findings and fact links", () => {
  const res = (subject: string) => CheckResult.parse({ ...json("schema/CheckResult.json"), rule: "ledger.out_of_band_edit", subject, status: "fail", actions: [] });

  it("puts a finding about the decision's own record, or a fact it cites, under Confirmation; other records stay out", () => {
    const d = decision();
    const body = split(renderMadr(d, model(d), "en", [res(`ledger/decisions/${d.id}.json`), res(`ledger/facts/${fact.id}.json`), res("ledger/decisions/DEC-other.json"), res(`ledger/decisions/${d.id}.json.bak`)])).body;
    const confirmation = body.slice(body.indexOf("### Confirmation"), body.indexOf("## Pros and Cons"));
    expect(confirmation).toContain(`ledger/decisions/${d.id}.json`);
    expect(confirmation).toContain(`ledger/facts/${fact.id}.json`);
    expect(confirmation).not.toContain("DEC-other");
    expect(confirmation).not.toContain(".json.bak");
  });

  it("links an allowed https fact URL whole, and shows any other URL as code, never as an escaped half-URL", () => {
    const d = decision();
    const ok = split(renderMadr(d, model(d), "en", [])).body;
    expect(ok).toContain(`(<${fact.url}>)`);
    expect(ok).not.toContain("\\://");
    const bad = { ...model(d), facts: new Map([[fact.id, { ...fact, url: "https://evil.example/x" }]]) } as unknown as Model;
    const out = split(renderMadr(d, bad, "en", [])).body;
    expect(out).toContain("(`https://evil.example/x`)");
    expect(out).not.toContain("<https://evil.example");
  });
});
