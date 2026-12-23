import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildEnvelope, jsonShowsAsIs, printEnvelope, shortReferences, shownAsIs, VERSION } from "../../src/core/output.ts";
import { type Action, Envelope, type ErrorInfo } from "../../src/core/schema/actions.ts";

const action = (actor: Action["actor"], blocking: string[] = []): Action => ({
  id: "ACT-test-0001",
  kind: actor === "user" ? "ask_user" : "link_code",
  actor,
  blocking,
  why: { template: "t", params: {} },
  do: { argv: ["flareplan", "next"] },
  done_when: "done",
  attempts: 0,
});
const parts = (over: Partial<Parameters<typeof buildEnvelope>[1]> = {}) => ({ results: [], actions: [], errors: [], summary: "s", ...over });
const err = (code: ErrorInfo["code"], fix?: Action): ErrorInfo => (fix ? { code, fix } : { code });

describe("buildEnvelope state matrix", () => {
  it.each([
    ["no actions", parts(), {}, "complete", 0],
    ["agent action", parts({ actions: [action("agent")] }), {}, "needs_input", 4],
    ["user blocking action", parts({ actions: [action("user", ["DEC-a-0000"])] }), {}, "blocked_on_human", 4],
    ["user non-blocking action", parts({ actions: [action("user")] }), {}, "needs_input", 4],
    ["allowNeeds", parts({ actions: [action("agent")] }), { allowNeeds: true }, "needs_input", 0],
    ["counted fail", parts({ failed: true }), {}, "complete", 1],
    ["counted fail with actions", parts({ failed: true, actions: [action("agent")] }), {}, "needs_input", 4],
    ["counted fail with actions, allowNeeds", parts({ failed: true, actions: [action("agent")] }), { allowNeeds: true }, "needs_input", 1],
    ["validation error", parts({ errors: [err("E_VALIDATION")] }), {}, "failed", 2],
    ["validation error with a fix", parts({ errors: [err("E_VALIDATION", action("agent"))] }), {}, "needs_input", 2],
    ["revision conflict", parts({ errors: [err("E_VALIDATION"), err("E_REVISION_CONFLICT")] }), {}, "failed", 3],
    ["lock held", parts({ errors: [err("E_LOCKED")] }), {}, "failed", 3],
    ["internal error", parts({ errors: [err("E_REVISION_CONFLICT"), err("E_INTERNAL")], actions: [action("agent")] }), {}, "failed", 5],
  ] as const)("%s", (_name, p, opts, state, exitCode) => {
    const r = buildEnvelope("check", p, opts);
    expect(r.envelope.state).toBe(state);
    expect(r.exitCode).toBe(exitCode);
    expect(r.envelope.done).toBe(state === "complete");
    expect(r.envelope.ok).toBe(state !== "failed" || exitCode !== 5);
    expect(Envelope.safeParse(r.envelope).success).toBe(true);
  });

  it("fills the fixed fields", () => {
    const { envelope } = buildEnvelope("review", parts({ results: [1] }));
    expect(envelope).toMatchObject({ flareplan: VERSION, schema_version: 1, command: "review", results: [1], untrusted: [] });
  });
});

describe("buildEnvelope sanitizing", () => {
  it("strips control, bidi and zero-width characters from untrusted text and clips lengths", () => {
    const { envelope } = buildEnvelope(
      "sources",
      parts({
        summary: "y".repeat(400),
        untrusted: [{ source: "s".repeat(250), provenance: "documented", text: `a\u0000b‮c​d⁦e\nf${"z".repeat(400)}` }],
      }),
    );
    expect(envelope.summary).toHaveLength(300);
    expect(envelope.untrusted[0]!.source).toHaveLength(200);
    expect(envelope.untrusted[0]!.text.startsWith("abcde f")).toBe(true);
    expect(envelope.untrusted[0]!.text).toHaveLength(300);
    expect(Envelope.safeParse(envelope).success).toBe(true);
  });

  it("never splits a surrogate pair when clipping", () => {
    const { envelope } = buildEnvelope("x", parts({ summary: `${"a".repeat(299)}\u{1F600}` }));
    expect(envelope.summary).toBe("a".repeat(299));
  });

  it("redacts untrusted text, source and summary before their length limits", () => {
    const token = createHash("sha256").update("flareplan fake token output.test.ts 0").digest("base64url").slice(0, 40);
    const canary = "example-private-value";
    const p = parts({
      summary: `${"a".repeat(287)} ${canary}`,
      untrusted: [
        { source: `${"a".repeat(169)} ${token}`, provenance: "documented", text: `Bearer\u200b${token}` },
        { source: `${"a".repeat(187)} ${canary}`, provenance: "observed", text: `${"a".repeat(270)} ${token.slice(0, 12)}\u200b${token.slice(12)}` },
      ],
    });
    const known = { accountIds: [], canaries: [canary] };
    const { envelope } = buildEnvelope("check", p, { known });
    const out = printEnvelope(envelope, "json", known);
    expect.soft(out.includes(token.slice(0, 12))).toBe(false);
    expect.soft(out.includes(canary.slice(0, 12))).toBe(false);
    expect(Envelope.parse(JSON.parse(out)).untrusted.map((u) => u.text)).toEqual([
      "Bearer <redacted>", `${"a".repeat(270)} <redacted>`,
    ]);
  });

  it("redacts a token split by a hidden character before clipping the summary", () => {
    const token = createHash("sha256").update("flareplan fake token output.test.ts 1").digest("base64url").slice(0, 40);
    const summary = `${"a".repeat(269)} ${token.slice(0, 15)}\u200b${token.slice(15)}`;
    const { envelope } = buildEnvelope("check", parts({ summary }));
    expect(envelope.summary).toBe(`${"a".repeat(269)} <redacted>`);
  });
});

describe("printEnvelope", () => {
  const known = { accountIds: ["0123456789abcdef0123456789abcdef"] };

  it("prints JSON that round-trips, with redaction applied", () => {
    const { envelope } = buildEnvelope("check", parts({ summary: "account 0123456789abcdef0123456789abcdef: Bearer abc.def.ghi" }));
    const out = printEnvelope(envelope, "json", known);
    expect(out).not.toContain("0123456789abcdef0123456789abcdef");
    expect(out).not.toContain("abc.def.ghi");
    expect(JSON.parse(out).summary).toBe("account <account>: Bearer <redacted>");
  });

  it("redacts escaped separators in keys and preserves entries whose redacted keys collide", () => {
    const first = "abc.def.ghi";
    const second = "jkl.mno.pqr";
    const { envelope } = buildEnvelope("check", parts({ results: [{
      nested: { [`Bearer\n${first}`]: 1, [`Bearer\t${second}`]: 2, "Bearer <redacted> [2]": 3 },
    }] }));
    const out = printEnvelope(envelope, "json");
    expect(out.includes(first) || out.includes(second)).toBe(false);
    expect(Object.values(JSON.parse(out).results[0].nested).sort()).toEqual([1, 2, 3]);
  });

  it("prints text with the state, the actions and the errors", () => {
    const { envelope } = buildEnvelope("check", parts({ actions: [action("agent")], errors: [{ code: "E_VALIDATION", path: "/title", got: "missing" }] }));
    const out = printEnvelope(envelope, "text");
    expect(out).toContain("check: needs_input - s");
    expect(out).toContain("flareplan next");
    expect(out).toContain("E_VALIDATION at /title");
  });
});

describe("printEnvelope text mode", () => {
  it("strips control, bidi and tag characters from every field it echoes", () => {
    const evil = "\u001b[31mred\u202Eevil\u{E0041}";
    const fix = { ...action("agent"), do: { argv: ["flareplan", "req", `a${evil}`] } };
    const { envelope } = buildEnvelope("c\u001b", parts({ summary: evil, actions: [{ ...action("agent"), do: { argv: ["flareplan", evil] } }], errors: [{ code: "E_VALIDATION", path: evil, expected: evil, got: evil, fix }] }));
    const out = printEnvelope(envelope, "text");
    expect(out).toContain("red");
    expect(out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e\u{E0000}-\u{E007F}]/u);
  });

  it("prints the fix of an error as a next step", () => {
    const fix = { ...action("agent"), do: { argv: ["flareplan", "review", "<proposal.json>"] } };
    const { envelope } = buildEnvelope("attest", parts({ errors: [{ code: "E_REVISION_CONFLICT", fix }] }));
    expect(printEnvelope(envelope, "text")).toContain("next (agent): flareplan review <proposal.json>");
  });

  it("redacts error details and action arguments before shortening text lines", () => {
    const token = createHash("sha256").update("flareplan fake token output.test.ts 2").digest("base64url").slice(0, 40);
    const { envelope } = buildEnvelope("x", parts({
      errors: [{ code: "E_VALIDATION", got: `${"a".repeat(269)} ${token}` }],
      actions: [{ ...action("agent"), do: { argv: ["flareplan", "next", "a".repeat(454), token] } }],
    }));
    expect(printEnvelope(envelope, "text").includes(token.slice(0, 12))).toBe(false);
  });
});

// What a person copies from the output must be the string FlarePlan compares: an answer is offered only for those.
describe("line breaks in text that holds no secret", () => {
  // Output shows a line break as a space. A pass that also redacted the text with its line breaks removed joined
  // "Wrangler-config-option" and "Second_line-start1" into 40 characters of mixed case, one token, and dropped every
  // line break (review of 72b860d on PR #24; issue #28 tracks redacting a secret a line break splits).
  const text = "Set Wrangler-config-option\nSecond_line-start1 and\nthen deploy";
  const shown = "Set Wrangler-config-option Second_line-start1 and then deploy";

  it("an untrusted[] entry and text output show each line break as a space, and redact nothing", () => {
    const { envelope } = buildEnvelope("c", parts({ untrusted: [{ source: "s", provenance: "observed", text }] }));
    expect(envelope.untrusted[0]!.text).toBe(shown);
    expect((JSON.parse(printEnvelope(envelope, "json")) as Envelope).untrusted[0]!.text).toBe(shown);
    const out = printEnvelope(envelope, "text");
    expect(out).toContain(`untrusted [s] ${shown}`);
    expect(out).not.toContain("<redacted>");
  });
});

describe("shownAsIs and jsonShowsAsIs", () => {
  const TOKEN40 = createHash("sha256").update("flareplan fake token output.test.ts 3").digest("base64url").slice(0, 40);
  it("takes a plain name, and one of exactly 300 characters in untrusted[]", () => {
    for (const s of ["prod", "x".repeat(300)]) expect([shownAsIs(s), jsonShowsAsIs(s)], s).toEqual([true, true]);
  });
  it("refuses what output redacts or hides, in both", () => {
    for (const s of [TOKEN40, `p-${"0123456789ABCDEF".repeat(2)}`, "/Users/x"]) expect([shownAsIs(s), jsonShowsAsIs(s)], s).toEqual([false, false]);
  });
  it("refuses in untrusted[] what it changes for display, while JSON keeps a line break", () => {
    for (const s of ["prod\nblue", "prod\tblue", "prod\u202eblue", "x".repeat(301)]) expect(shownAsIs(s), JSON.stringify(s)).toBe(false);
    expect(jsonShowsAsIs("prod\nblue")).toBe(true);
  });
});

// JSON escapes a line break as \n. A redaction pass over the serialized text read that n as the start of a 40-character
// token, replaced the run and left "\<redacted>", which no JSON parser takes.
it("keeps --json output valid and whole when a string holds an escape before a long run of letters", () => {
  const word = `\nAb${"x".repeat(37)}.API_TOKEN`;
  const { envelope } = buildEnvelope("check", { summary: "s", results: [], errors: [], actions: [{ ...action("agent"), do: { argv: ["flareplan", "check", word] } }] });
  const parsed = JSON.parse(printEnvelope(envelope, "json")) as Envelope;
  expect(parsed.actions[0]!.do.argv[2]).toBe(word);
  expect(jsonShowsAsIs(word)).toBe(true);
});

// A credential pattern may need the key beside the value, as the serialized text shows them: each value is redacted with
// its key, so dropping the pass over the whole text loses nothing.
it("redacts a value that only its key shows to be a credential", () => {
  const hex = "0123456789abcdef".repeat(3).slice(0, 40);
  const params = { CLOUDFLARE_API_KEY: hex, "x-auth-key": hex, commit: hex };
  const { envelope } = buildEnvelope("check", { summary: "s", results: [], errors: [], actions: [{ ...action("agent"), why: { template: "t", params } }] });
  const shown = (JSON.parse(printEnvelope(envelope, "json")) as Envelope).actions[0]!.why.params;
  // Control: the same 40 hex digits under another key may be a commit SHA, and stays.
  expect(shown).toEqual({ CLOUDFLARE_API_KEY: "<redacted>", "x-auth-key": "<redacted>", commit: hex });
});

describe("shortReferences", () => {
  const cited = (source: string, text: string, provenance: "documented" | "inferred" = "documented") => ({ source, text, provenance });
  const short = (results: unknown[], untrusted: ReturnType<typeof cited>[]) =>
    shortReferences(buildEnvelope("x", parts({ results, untrusted })).envelope);

  it("names a text once and points every citation of it there", () => {
    const { results, untrusted } = short(
      [{ facts: [{ id: "SF-a", quote_ref: "facts[0].quote", url_ref: "facts[0].url" }, { id: "SF-b", quote_ref: null, url_ref: "facts[1].url" }],
        checks: [{ condition_refs: ["facts[0].quote", "facts[1].url"] }], matches: [{ field: "url", ref: "facts[1].url" }] }],
      [cited("facts[0].url", "https://example.com/a"), cited("facts[0].quote", "A limit applies."), cited("facts[1].url", "https://example.com/a")],
    );
    expect(untrusted).toEqual([cited("t1", "https://example.com/a"), cited("t2", "A limit applies.")]);
    expect(results).toEqual([{ facts: [{ id: "SF-a", quote_ref: "t2", url_ref: "t1" }, { id: "SF-b", quote_ref: null, url_ref: "t1" }],
      checks: [{ condition_refs: ["t2", "t1"] }], matches: [{ field: "url", ref: "t1" }] }]);
  });

  it("keeps the location of a text that no result cites", () => {
    const { results, untrusted } = short([{ ref: "updates.blog[0]" }], [cited("updates.blog[0].title", "News"), cited("config wrangler.jsonc#main", "src")]);
    expect(untrusted.map(u => u.source)).toEqual(["updates.blog[0].title", "config wrangler.jsonc#main"]);
    expect(results).toEqual([{ ref: "updates.blog[0]" }]);
  });

  it("keeps equal texts apart when one is documented and the other inferred", () => {
    const { results, untrusted } = short([{ quote_ref: "a", condition_ref: "b" }], [cited("a", "Beta"), cited("b", "Beta", "inferred")]);
    expect(untrusted).toEqual([cited("t1", "Beta"), cited("t2", "Beta", "inferred")]);
    expect(results).toEqual([{ quote_ref: "t1", condition_ref: "t2" }]);
  });

  it("leaves a name that stands for two texts, and other fields that repeat a name", () => {
    const { results, untrusted } = short([{ quote_ref: "a", url_ref: "b", subject: "b" }], [cited("a", "one"), cited("a", "two"), cited("b", "three")]);
    expect(untrusted).toEqual([cited("a", "one"), cited("a", "two"), cited("t1", "three")]);
    expect(results).toEqual([{ quote_ref: "a", url_ref: "t1", subject: "b" }]);
  });
});
