import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { digest, digestText } from "../../src/core/canonical.ts";
import { GENERATED, openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { redactText } from "../../src/core/redact.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import { CheckResult, Decision, SourceFact } from "../../src/core/schema/records.ts";
import { writeAdr } from "../../src/protocol/review.ts";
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

describe("renderMadr: redaction across front matter and body", () => {
  const SK_KEY = ["sk", "inertmarker", "0123456789abcdef0123"].join("-");
  const BEARER_VAL = ["inert", "canary", "token", "12345"].join("-");
  const JWT_TOKEN = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxIn0", "c2lnbmF0dXJl"].join(".");
  const CF_TOKEN = ["cfut_", "Ab3dEfGh1j".repeat(4), "0a1b2c3d"].join("");
  const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
  const EMAIL = ["canary.user", "example.invalid"].join("@");
  const HOME_PATH = ["", "Users", "canarydev", "secret-repo"].join("/");
  const ZW_SK = ["sk-\u200binertmarker", "9876543210fedcba9876"].join("-");

  it("redacts secrets, tokens, account IDs, emails, and home paths in every front matter and body field", () => {
    const base = decision();
    const d: Decision = {
      ...base,
      title: `Decision using ${SK_KEY} and ${EMAIL}`,
      context: `Auth Bearer ${BEARER_VAL} with ${ZW_SK} from ${HOME_PATH} on ${ACCOUNT_ID}`,
      drivers: [`Token ${CF_TOKEN}`, `Contact ${EMAIL}`, `account_id=${ACCOUNT_ID}`],
      candidates: base.candidates.map((c, idx) => ({
        ...c,
        title: `${c.title} (${idx === 0 ? EMAIL : JWT_TOKEN})`,
        products: [...c.products, `prod-${CF_TOKEN}`],
        claims: c.claims.map((cl) => ({
          ...cl,
          text: `${cl.text} ${SK_KEY} Bearer ${BEARER_VAL}`,
        })),
      })),
      not_selected: base.not_selected.map((n) => ({
        ...n,
        reason: `Rejected by ${EMAIL} at ${HOME_PATH}`,
        reconsider_when: [...n.reconsider_when, { manual: `Rotate Bearer ${BEARER_VAL} for ${ACCOUNT_ID}` }],
      })),
      obligations: [
        {
          id: "OBL-secret-check-1a2b3c4d",
          candidate: base.selected,
          statement: `Verify ${JWT_TOKEN} is never logged`,
          level: 2,
          test: {
            runner: `vitest-${EMAIL}`,
            file: `${HOME_PATH}/tests/secret.test.ts`,
            file_digest: `sha256:${"a".repeat(64)}`,
            args: [],
          },
          negative_control: null,
          status: "open",
          last_run: null,
          strength: "none",
          reviewed_by_human: false,
        },
      ],
      judgments: [
        {
          about: { requirement: base.requirements[0]!, candidate: base.selected },
          verdict: "insufficient",
          reasoning: `Saw ${SK_KEY} and ${ACCOUNT_ID}`,
          evidence: [],
          accepted: false,
          reason: `rejected_for:${CF_TOKEN}`,
        },
      ],
    };

    const m: Model = {
      ...model(d),
      requirements: [
        {
          id: d.requirements[0]!,
          digest: digest(requirementInput),
          input: {
            ...requirementInput,
            title: `Req ${JWT_TOKEN}`,
            statement: `Never email ${EMAIL} or leak ${HOME_PATH}`,
            assumptions: [`Assume ${SK_KEY}`, `Owner ${EMAIL}`, `Repo ${HOME_PATH}`, `Account ${ACCOUNT_ID}`],
          },
          file: "inputs/requirements/x.yaml",
        },
      ],
    } as unknown as Model;

    const result = CheckResult.parse({
      ...json("schema/CheckResult.json"),
      subject: `subject-${EMAIL}-Bearer ${BEARER_VAL}`,
      actions: [
        {
          id: "ACT-block-1a2b3c4d",
          kind: "review_decision",
          actor: "user",
          blocking: [d.id],
          why: { template: "review", params: {} },
          do: { argv: ["flareplan", "check"] },
          done_when: "done",
          attempts: 0,
        },
      ],
    });

    const rendered = renderMadr(d, m, "en", [result], (s) => redactText(s, { accountIds: [ACCOUNT_ID] }));

    for (const leak of [SK_KEY, "inertmarker", BEARER_VAL, JWT_TOKEN, CF_TOKEN, ACCOUNT_ID, EMAIL, HOME_PATH, "canarydev"]) {
      expect(rendered, `should not leak ${leak}`).not.toContain(leak);
    }

    expect(madrLangOf(rendered)).toBe("en");
    const { front, body } = split(rendered);
    const fp = front.flareplan as Record<string, unknown>;
    expect(fp.id).toBe(d.id);
    expect(fp.requirements).toEqual(d.requirements);
    expect(fp.assumptions).toEqual(["Assume <redacted>", "Owner <redacted>", "Repo <redacted>", "Account <account>"]);
    expect((fp.results as Array<{ subject: string }>)[0]?.subject).toBe("<redacted>-Bearer <redacted>");

    // MADR 4 headings remain intact.
    expect(headings(body).filter((x) => MADR.includes(x))).toEqual(MADR);
    // Angle brackets in prose are escaped by md() so they render as literal text, not raw HTML tags.
    expect(body).toContain("&lt;redacted&gt;");
    expect(body).toContain("&lt;account&gt;");
    const bodyWithoutCodeSpans = body.replace(/`[^`]*`/g, "");
    expect(bodyWithoutCodeSpans).not.toContain("<redacted>");
    expect(bodyWithoutCodeSpans).not.toContain("<account>");
    // FlarePlan IDs survive redaction.
    expect(body).toContain(d.id);
    expect(body).toContain(d.requirements[0]!);
    expect(body).toContain("OBL-secret-check-1a2b3c4d");
  });

  it("defaultRedact scrubs secrets, emails, home paths, and contextual account IDs without an explicit callback", () => {
    const base = decision();
    const d: Decision = {
      ...base,
      title: `Title ${SK_KEY}`,
      context: `Mail ${EMAIL} at ${HOME_PATH} account_id=${ACCOUNT_ID}`,
    };
    const rendered = renderMadr(d, model(d), "en", []);
    for (const leak of [SK_KEY, EMAIL, HOME_PATH, ACCOUNT_ID]) {
      expect(rendered).not.toContain(leak);
    }
    expect(rendered).toContain("&lt;redacted&gt;");
    expect(rendered).toContain("&lt;account&gt;");
  });

  it("writeAdr redacts known account IDs passed via opts.known and hashed account IDs from model config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flareplan-madr-redact-"));
    try {
      const root = await resolveStateRoot({ repo: dir });
      const ledger = await openLedger(root);
      const base = decision();
      const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = base;
      const written = await ledger.write(
        "Decision",
        {
          ...content,
          title: `Title ${SK_KEY}`,
          context: `Bare account ${ACCOUNT_ID} with ${EMAIL} and ${HOME_PATH}`,
        },
        { expectRevision: null, actor: "agent", now: "2026-12-06T00:00:00.000Z" },
      );

      // 1. Account ID passed via opts.known
      const rel1 = await writeAdr(root, written, model(written), "en", [], { known: { accountIds: [ACCOUNT_ID] } });
      const file1 = readFileSync(join(root.root, rel1), "utf8");
      for (const leak of [SK_KEY, ACCOUNT_ID, EMAIL, HOME_PATH]) {
        expect(file1).not.toContain(leak);
      }
      expect(file1).toContain("Bare account &lt;account&gt;");

      // 2. Bare account ID scrubbed via account_id_hash in model config even when opts.known is omitted
      const mWithConfig = {
        ...model(written),
        config: { environments: [{ name: "default", account_id_hash: digestText(ACCOUNT_ID) }] },
      } as unknown as Model;
      const rel2 = await writeAdr(root, written, mWithConfig, "en", []);
      const file2 = readFileSync(join(root.root, rel2), "utf8");
      expect(file2).not.toContain(ACCOUNT_ID);
      expect(file2).toContain("Bare account &lt;account&gt;");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
