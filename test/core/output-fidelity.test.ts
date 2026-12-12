import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { containsHomePath, holdsHomePath, setHome } from "../../src/core/home-path.ts";
import { buildEnvelope, jsonShowsAsIs, printEnvelope, shownAsIs } from "../../src/core/output.ts";
import { cleanStoredReason, redactField, redactOutput } from "../../src/core/redact.ts";
import type { Envelope, Untrusted } from "../../src/core/schema/actions.ts";

const key = createHash("sha256").update("output fidelity fixture").digest("base64url").slice(0, 40);
const entry = (text: string, source = "a"): Untrusted => ({ source, provenance: "observed", text });
const show = (text: string, untrusted = [entry(text)], known = { accountIds: [] as string[], canaries: [] as string[] }) => {
  const { envelope } = buildEnvelope("check", {
    results: [{ value: text, [text]: 1 }], summary: text, untrusted, actions: [], errors: [{ code: "E_VALIDATION", path: text }],
  }, { known });
  const json: Envelope = JSON.parse(printEnvelope(envelope, "json", known));
  return { json, textOut: printEnvelope(envelope, "text", known), result: json.results[0] as Record<string, string | number> };
};

describe("secrets separated by control characters (#28)", () => {
  it.each(["check", "build", "done"])("keeps %s separate from a split, labelled hexadecimal key", (line) => {
    const hex = createHash("sha256").update("fixture contextual hex").digest("hex").slice(0, 40);
    const input = "CF_API_KEY=" + hex.slice(0, 20) + "\n" + hex.slice(20) + "\n" + line;
    const { json, result } = show(input);
    expect(result.value).toBe("CF_API_KEY=<redacted>\n" + line);
    expect(json.untrusted[0]!.text).toBe("CF_API_KEY=<redacted> " + line);
  });

  it.each(["GET /item", "README.md", "NEXT_STEP"])("keeps a line starting with %s after a split prefixed key", (line) => {
    for (const prefix of ["Bearer ", "sk-"]) {
      const input = prefix + key.slice(0, 20) + "\t" + key.slice(20) + "\n" + line;
      const expected = (prefix === "sk-" ? "" : prefix) + "<redacted>\n" + line;
      const { json, result } = show(input);
      expect(result.value).toBe(expected);
      expect(json.untrusted[0]!.text).toBe(expected.replace("\n", " "));
    }
  });
  const jwt = [Buffer.from('{"alg":"test"}').toString("base64url"), "data", key].join(".");
  it.each(["\n", "\r\n", "\t"])("keeps neighbouring labels after short credentials (%j)", (separator) => {
    const hex = createHash("sha256").update("adjacent header fixture").digest("hex").slice(0, 40);
    const lines = [
      "old Bearer " + "Ax9F".repeat(5), "Bearer " + "qP5b".repeat(5), "sk-" + key.slice(0, 20),
      "X-Auth-Key: " + hex, "Bearer " + key.slice(0, 15), "CF_API_KEY=" + hex,
      "Bearer " + key.slice(0, 15), "CLOUDFLARE_API_TOKEN=" + hex, "Bearer " + key.slice(0, 15),
      jwt.slice(0, -20), "cfut_" + "Xy".repeat(20), "Next instruction",
    ];
    const expected = [
      "old Bearer <redacted>", "Bearer <redacted>", "<redacted>", "X-Auth-Key: <redacted>",
      "Bearer <redacted>", "CF_API_KEY=<redacted>", "Bearer <redacted>", "CLOUDFLARE_API_TOKEN=<redacted>",
      "Bearer <redacted>", "<redacted>", "<redacted>", "Next instruction",
    ];
    const input = lines.join(separator);
    const { result, json, textOut } = show(input);
    expect(result.value).toBe(expected.join(separator));
    expect(result[expected.join(separator)]).toBe(1);
    expect(json.untrusted[0]!.text).toBe(expected.join(" "));
    expect(textOut).toContain(expected.join(" "));
    expect(cleanStoredReason(input)).toBe(expected.join(" "));
  });

  it.each(["Next instruction", "GET /item", "README.md", "NEXT_STEP"])("preserves %s after a short bearer", (line) => {
    const input = "Bearer short-secret\n" + line;
    expect(show(input).result.value).toBe("Bearer <redacted>\n" + line);
    expect(cleanStoredReason(input)).toBe("Bearer <redacted> " + line);
  });

  it.each(["\n", "\r\n", "\t", "\u200b"])("masks a known credential through a word-like suffix (%#)", separator => {
    const body = "aB1".repeat(11) + "aB";
    for (const [label, prefix] of [["", "sk-"], ["Bearer ", "sk-"], ["Bearer ", ""]] as const) {
      const canary = prefix + body + "Abcdef";
      const input = label + prefix + body + separator + "Abcdef\nNext instruction";
      const expected = label + "<redacted>\nNext instruction";
      const { json, result, textOut } = show(input, [entry(input, input)], { accountIds: [], canaries: [canary] });
      expect(result.value).toBe(expected);
      expect(result[expected]).toBe(1);
      expect(json.errors[0]!.path).toBe(expected);
      expect(json.untrusted[0]!.text).toBe(expected.replace("\n", " "));
      expect(json.untrusted[0]!.source).toBe(expected.replace("\n", " "));
      expect(textOut).not.toContain("Abcdef");
    }
  });

  it("keeps the full extent of overlapping known and inferred credentials", () => {
    const start = "sk-" + key.slice(0, 35);
    const known = { accountIds: [], canaries: [start, start + "Abcdef", key.slice(5, 20)] };
    const nested = start + "\nAbcdef";
    const embedded = "Bearer " + key.slice(0, 24) + "\n" + key.slice(24);
    expect(redactOutput(nested, known)).toBe("<redacted>");
    expect(show(nested + "\n" + embedded + "\nNext instruction", [], known).result.value)
      .toBe("<redacted>\nBearer <redacted>\nNext instruction");
  });

  it.each(["", "Bearer "])("masks a complete one-line credential containing a known fragment (%#)", label => {
    const known = { accountIds: [], canaries: [key.slice(5, 20)] };
    const value = label + key;
    const expected = label + "<redacted>";
    const { result, json } = show(value, [entry(value)], known);
    expect(result.value).toBe(expected);
    expect(result[expected]).toBe(1);
    expect(json.untrusted[0]!.text).toBe(expected);
    expect(redactOutput(value, known)).toBe(expected);
  });

  it("keeps the key header when a known fragment is inside an unsplit API key", () => {
    const hex = createHash("sha256").update("known fragment fixture").digest("hex").slice(0, 40);
    const known = { accountIds: [], canaries: [hex.slice(5, 20)] };
    const { envelope } = buildEnvelope("check", { results: [{ CF_API_KEY: hex }], summary: "", actions: [], errors: [] }, { known });
    expect(JSON.parse(printEnvelope(envelope, "json", known)).results).toEqual([{ CF_API_KEY: "<redacted>" }]);
    expect(redactOutput("CF_API_KEY=" + hex, known)).toBe("CF_API_KEY=<redacted>");
  });

  it("does not treat the end of an embedded match as the end of a bearer", () => {
    const start = "aB1".repeat(11) + "aB";
    const known = { accountIds: [], canaries: [start.slice(5)] };
    const input = "Bearer " + start + "\nAbcde";
    expect(show(input, [], known).result.value).toBe("Bearer <redacted>");
    expect(redactOutput(input, known)).toBe("Bearer <redacted>");
  });

  it("covers self-overlapping occurrences of the same known value", () => {
    const known = { accountIds: [], canaries: ["ab".repeat(3)] };
    for (const value of ["ab".repeat(4), "ab".repeat(2) + "\n" + "ab".repeat(2)]) {
      expect(redactOutput(value, known)).toBe("<redacted>");
    }
  });

  it("keeps an unrelated split value for the field scanner when filtering raw output", () => {
    const split = key.slice(0, 20) + "\n" + key.slice(20);
    const known = { accountIds: [], canaries: ["fixture-marker"] };
    expect(redactOutput("fixture-marker " + split, known)).toBe("<redacted> " + split);
    expect(redactField("fixture-marker " + split, known)).toBe("<redacted> <redacted>");
  });

  it.each([key.slice(0, 36), "sk-" + key.slice(0, 16), "cfut_" + key.slice(0, 36)])(
    "keeps prose after a known short bearer even if the first word would complete its body (%#)", canary => {
      const known = { accountIds: [], canaries: [canary] };
      expect(show("Bearer " + canary + "\nNext instruction", [], known).result.value)
        .toBe("Bearer <redacted>\nNext instruction");
    },
  );

  it("matches a known account across a line break before saving a reason", () => {
    const start = createHash("sha256").update("account fixture").digest("hex").slice(0, 26);
    const accountIds = [start + "abcdef"];
    const value = "Bearer " + start + "\nAbcdef\nNext instruction";
    expect(cleanStoredReason(value, { accountIds })).toBe("Bearer <redacted> Next instruction");
    expect(show(value, [], { accountIds, canaries: [] }).result.value).toBe("Bearer <redacted>\nNext instruction");
  });

  it.each(["\n", "\r\n", "\t", "\u200b"])("does not split a known token before its shortest complete body (%#)", separator => {
    const short = "sk-" + "Ax9".repeat(5) + "QZ123";
    const token = "cfut_" + "Xy".repeat(15) + "ABCDE12345";
    const cases = [
      ["", short], ["Bearer ", short], ["Bearer ", token], ["Bearer ", token + "A1B2C3D4"],
      ["Bearer ", "cfk_" + "A9".repeat(20)], ["Bearer ", "cfat_" + "A9".repeat(20) + "1A2B3C4D"],
    ] as const;
    for (const [label, value] of cases) {
      const left = [];
      for (let pos = 1; pos < value.length; pos++) {
        const input = label + value.slice(0, pos) + separator + value.slice(pos) + "\nNext instruction";
        if (redactField(input) !== label + "<redacted>\nNext instruction") left.push(pos);
      }
      expect(left, value.slice(0, 3)).toEqual([]);
    }
  });

  it.each(["Bearer cfut_" + "Xy".repeat(17), "Bearer sk-" + "Xy".repeat(7), "sk-" + "Xy".repeat(7)])(
    "does not borrow a following credential label to complete a short value (%#)", value => {
      const input = value + "\nBearer " + "aQx9".repeat(5);
      expect(redactField(input)).toBe((value.startsWith("Bearer") ? "Bearer " : "") + "<redacted>\nBearer <redacted>");
    },
  );

  it("keeps a short word inside a credential when the pieces make its 40-character body", () => {
    for (const tail of ["next", "ABC", "Token", "eyJfragment", "sk-fragment", "cfut_fragment", "BearerFragment"]) {
      const input = "Bearer " + key.slice(0, 40 - tail.length) + "\n" + tail + "\nNext instruction";
      expect(show(input).result.value).toBe("Bearer <redacted>\nNext instruction");
    }
  });

  it("separates complete credential labels even across invisible controls", () => {
    const input = "Bearer " + key.slice(0, 15) + "\u200bBearer " + key.slice(-20);
    expect(show(input).result.value).toBe("Bearer <redacted>\u200bBearer <redacted>");
    expect(cleanStoredReason(input)).not.toContain(key.slice(-10));
  });

  it("keeps the authorization header even when its name would complete a 40-character body", () => {
    const input = "Bearer " + key.slice(0, 27) + "\nAuthorization: Bearer " + key.slice(0, 20);
    expect(show(input).result.value).toBe("Bearer <redacted>\nAuthorization: Bearer <redacted>");
  });

  it("does not expose a final fragment that merely spells Bearer", () => {
    const input = "Bearer " + key.slice(0, 34) + "\nBearer";
    expect(show(input).result.value).toBe("Bearer <redacted>");
  });

  it.each([
    ["bare, between words", "", key, 15],
    ["Bearer", "Authorization: Bearer ", key, 20],
    ["sk", "", "sk-" + key, 26],
    ["JWT", "", jwt, jwt.length - 18],
    ["token with a checksum", "", "cfat_" + "aB".repeat(20) + "1234abcd", 45],
  ] as const)("redacts a complete %s, leaving its surroundings in place", (_, prefix, credential, at) => {
    for (const separator of ["\t", "\n", "\r\n", "\u200b"]) {
      const split = credential.slice(0, at) + separator + credential.slice(at);
      const value = "word\n" + prefix + split + "\nnext\titem";
      const expected = "word\n" + prefix + "<redacted>\nnext\titem";
      const { json, textOut, result } = show(value);
      expect(result.value).toBe(expected);
      expect(result[expected]).toBe(1);
      expect(json.errors[0]!.path).toBe(expected);
      expect(json.untrusted[0]!.text).toBe(expected.replace(/[\t\n]/g, " "));
      expect(textOut.includes(expected.replace(/[\t\n]/g, " "))).toBe(true);
      expect(jsonShowsAsIs(value)).toBe(false);
    }
  });

  it("keeps unrelated newlines, tabs and a pair of ordinary words that add up to 40 letters", () => {
    const plain = "Set Wrangler-config-option\nSecond_line-start1 and\nthen deploy";
    expect(show(plain).result.value).toBe(plain);
    expect(jsonShowsAsIs(plain)).toBe(true);
    const marker = "fixture-known";
    const split = key.slice(0, 20) + "\t" + key.slice(20);
    const input = [plain, split, "fixture-\nknown", "end"].join("\n");
    const { result } = show(input, [], { accountIds: [], canaries: [marker] });
    expect(result.value).toBe([plain, "<redacted>", "<redacted>", "end"].join("\n"));
  });

  it.each([key, "sk-" + key, jwt, "cfut_" + "Ab".repeat(20) + "1234abcd"])("redacts more than two fragments independently", (value) => {
    const split = value.slice(0, 12) + "\t" + value.slice(12, 25) + "\n" + value.slice(25);
    const another = key.slice(0, 15) + "\u200b" + key.slice(15, 25) + "\u{e0041}" + key.slice(25);
    const input = "prior\n" + split + "\nnext\nBearer " + another + "\nend";
    const expected = "prior\n<redacted>\nnext\nBearer <redacted>\nend";
    const { json, result } = show(input);
    expect(result.value).toBe(expected);
    expect(json.untrusted[0]!.text).toBe(expected.replaceAll("\n", " "));
  });

  it("keeps a following line when the previous one already holds a complete secret", () => {
    const input = "Bearer " + key + "\nnext\n" + jwt + "\nend";
    expect(show(input).result.value).toBe("Bearer <redacted>\nnext\n<redacted>\nend");
  });

  it("keeps each adjacent credential and its own label independent", () => {
    const split = key.slice(0, 20) + "\t" + key.slice(20);
    const input = ["eyJincomplete", "sk-" + split, "Bearer " + key, jwt, "Bearer " + split].join("\n");
    const expected = ["eyJincomplete", "<redacted>", "Bearer <redacted>", "<redacted>", "Bearer <redacted>"].join("\n");
    expect(show(input).result.value).toBe(expected);
  });

  it("masks the complete credential before storing a reason", () => {
    const split = key.slice(0, 20) + "\t" + key.slice(20);
    expect(cleanStoredReason("because Bearer " + split)).toBe("because Bearer <redacted>");
  });

  it("handles runs of adjacent prefixed tokens in one pass", () => {
    const input = ("sk-" + key + "\n").repeat(8000);
    const start = performance.now();
    const rendered = redactField(input, (s) => redactOutput(s, { accountIds: [] }));
    expect(rendered).toBe("<redacted>\n".repeat(8000));
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("does not mistake adjacent words for part of a split credential at any offset", () => {
    const hex = createHash("sha256").update("fixture run").digest("hex").slice(0, 40);
    for (const [credential, label] of [
      [key, ""], ["Bearer\t" + key, "Bearer "], ["Bearer " + "y".repeat(40), "Bearer "],
      ["sk-" + key, ""], [jwt, ""], ["cfut_" + "aB".repeat(20) + "1234abcd", ""], ["CF_API_KEY=" + hex, "CF_API_KEY="],
    ] as const) {
      const mismatched = [];
      for (let i = 1; i < credential.length; i++) {
        const input = "word\n" + credential.slice(0, i) + "\n" + credential.slice(i) + "\nnext\titem";
        const header = label === "CF_API_KEY=" && i <= label.length ? label.slice(0, i) + "\n" + label.slice(i) : label;
        if (show(input).result.value !== "word\n" + header + "<redacted>\nnext\titem") mismatched.push(i);
      }
      expect(mismatched).toEqual([]);
    }
  });

  it.each(["\n", "\t", "\u200b"])("conceals every split of a JSON key value and keeps the adjacent commit (%j)", (separator) => {
    const sha = createHash("sha256").update("fixture-sha").digest("hex").slice(0, 40);
    const results = Array.from({ length: sha.length - 1 }, (_, index) => {
      const split = sha.slice(0, index + 1) + separator + sha.slice(index + 1);
      return { CF_API_KEY: split, "x-auth-key": split + "\ncheck", CLOUDFLARE_API_TOKEN: split, commit: sha };
    });
    const { envelope } = buildEnvelope("check", { results, summary: "", actions: [], errors: [] });
    const shown: typeof results = JSON.parse(printEnvelope(envelope, "json")).results;
    expect(shown).toHaveLength(results.length);
    const leaked: number[] = [];
    for (const [index, result] of shown.entries()) {
      if (result.CF_API_KEY !== "<redacted>" || result.CLOUDFLARE_API_TOKEN !== "<redacted>" || result["x-auth-key"] !== "<redacted>\ncheck") leaked.push(index + 1);
      expect(result.commit).toBe(sha);
    }
    expect(leaked).toEqual([]);
  });

  it("does not examine every possible substring of a long field", () => {
    const value = "small\n".repeat(15_000);
    const start = performance.now();
    expect(jsonShowsAsIs(value)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("home paths in old records and clipped fields (#16)", () => {
  afterEach(() => setHome(null));

  it("leaves distinct entries for encoded keys with the same safe spelling", () => {
    const keys = ["fixture-one", "fixture-two"].map((who) => "env.use:src/a.ts#$u002fUsers$u002f" + who);
    const { envelope } = buildEnvelope("check", {
      results: [Object.fromEntries(keys.map((k, i) => [k, i])), ...keys], actions: [], errors: [], summary: keys[0]!,
      untrusted: keys.map((k, i) => entry(k, "source-" + i)),
    });
    const printed = printEnvelope(envelope, "json");
    const parsed = JSON.parse(printed);
    for (const output of [printed, printEnvelope(envelope, "text")]) {
      expect(output).not.toMatch(/fixture-(?:one|two)|\$u002fUsers/);
      expect(output).toContain("<redacted>");
    }
    expect(Object.values(parsed.results[0])).toEqual([0, 1]);
    expect(parsed.untrusted.map((u: Untrusted) => u.source)).toEqual(["source-0", "source-1"]);
    expect(shownAsIs(keys[0]!)).toBe(false);
    const ordinary = "env.use:src/a.ts#$u65e5$u672c";
    expect(show(ordinary).result.value).toBe(ordinary);
    expect(show("Update " + keys[0] + " before review").result.value).toBe("Update <redacted> before review");
    expect(show(keys[0] + " needs review").result.value).toBe("<redacted> needs review");
    expect(show("Update " + keys[0]).result.value).toBe("Update <redacted>");
    const hidden = keys[0]!.replace("$u002f", "$u00\u200b2f");
    expect(show(hidden).textOut).not.toContain("fixture-one");
  });

  it("redacts custom paths with separator runs or simultaneous hidden and control characters", () => {
    setHome("/srv/profiles/fixture");
    const path = "host//srv//profiles/fixture/file";
    expect(containsHomePath(path)).toBe(true);
    expect(show(path).textOut).not.toContain("fixture");
    setHome("/srv/pro\tfiles/fixture");
    const hidden = "/srv/pro\tfiles/fi\u200bxture";
    expect(containsHomePath(hidden)).toBe(true);
    expect(JSON.stringify(show(hidden).json)).not.toContain("xture");
    expect(holdsHomePath("x//Users/fixture")).toBe(true);
    expect(holdsHomePath("x/Users/fixture")).toBe(false);
  });

  it("does not treat navigation segments as user names", () => {
    for (const segment of [".", ".."]) {
      expect(holdsHomePath("./home/" + segment + "/project", ".")).toBe(false);
      expect(containsHomePath("/Users/" + segment + "/project")).toBe(false);
    }
    expect(containsHomePath("/home/.fixture/project")).toBe(true);
  });

  it("does not manufacture a home path when clipping the summary, text or source", () => {
    const raw = "a".repeat(294) + " /rooted";
    const { json, textOut } = show(raw, [entry(raw, raw.slice(100))]);
    for (const output of [json.summary, json.untrusted[0]!.text, json.untrusted[0]!.source, textOut]) {
      expect(containsHomePath(output)).toBe(false);
      expect(output).toContain("a".repeat(190));
    }
  });

  it("checks a second boundary when a custom home ends one character after /root", () => {
    setHome("/rootx");
    const raw = "a".repeat(293) + " /rootxy";
    expect(containsHomePath(show(raw).textOut)).toBe(false);
  });
});

it("deduplicates after cleaning and clipping without merging different sources or provenance (#23)", () => {
  const prefix = "a".repeat(300);
  const { json } = show("check", [
    entry(prefix + "1", "same\nsource"), entry(prefix + "2", "same source"),
    entry(prefix, "other"), { ...entry(prefix, "other"), provenance: "documented" },
  ]);
  expect(json.untrusted).toEqual([
    entry(prefix, "same source"), entry(prefix, "other"), { ...entry(prefix, "other"), provenance: "documented" },
  ]);
});
