import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { bracketDepth, parseConfig, parseSources, runConfigParser, runParser, type SourceFile, workerPath } from "../../../src/collect/code/scan.ts";

const FAKE = fileURLToPath(new URL("../../../fixtures/code/fake-worker.mjs", import.meta.url));
const file = (path: string, text: string): SourceFile => ({ path, text, lang: "ts" });
const opts = { timeoutMs: 20_000 };

describe("parser child protocol", () => {
  it("gives the child PATH and the napi version check only", async () => {
    process.env.FLAREPLAN_TEST_CANARY = "must-not-leak";
    try {
      const [r] = await parseSources([file("a.ts", "ENV")], { ...opts, worker: FAKE });
      // macOS adds __CF_USER_TEXT_ENCODING to every process; it does not come from FlarePlan's env.
      expect(r?.imports.filter((k) => !k.startsWith("__CF_"))).toEqual(["NAPI_RS_ENFORCE_VERSION_CHECK", "PATH"]);
    } finally {
      delete process.env.FLAREPLAN_TEST_CANARY;
    }
  });

  it("a crash costs only the file that caused it: the rest of the batch is retried one per process", async () => {
    const r = await parseSources([file("a.ts", "x"), file("b.ts", "CRASH"), file("c.ts", "y")], { ...opts, worker: FAKE });
    expect(r.map((f) => [f.path, f.ok, f.reason])).toEqual([
      ["a.ts", true, undefined],
      ["b.ts", false, "parser_crash"],
      ["c.ts", true, undefined],
    ]);
  });

  it("a file that never answers times out alone", async () => {
    const r = await parseSources([file("a.ts", "x"), file("h.ts", "HANG")], { timeoutMs: 1500, worker: FAKE });
    expect(r.map((f) => [f.path, f.ok, f.reason])).toEqual([
      ["a.ts", true, undefined],
      ["h.ts", false, "timeout"],
    ]);
  });

  it("turns away nesting deeper than 1,000 before parsing", async () => {
    const deep = `const x = ${"(".repeat(5000)}1${")".repeat(5000)};\n`;
    expect(bracketDepth(deep)).toBe(5000);
    expect(bracketDepth('const s = "((((" // ((((\n/* [[[[ */ f(a[0]);')).toBe(2);
    const [r] = await runParser([file("deep.ts", deep)], opts);
    expect(r).toMatchObject({ ok: false, reason: "too_deep", facts: [] });
  });

  it("a real parser crash (a 200,000-term expression) leaves the other files' facts intact", async () => {
    // oxc 0.161 overflows its native stack on this (exit 139); the plan accepts too_deep as well.
    const hostile = `export const x = ${Array.from({ length: 200_000 }, () => "a").join(" + ")};\n`;
    const r = await parseSources([file("hostile.ts", hostile), file("ok.ts", "export async function f(env: Env) { return env.KV.get('k'); }\n")], {
      ...opts,
      bindings: { KV: "kv" },
    });
    expect(r[0]).toMatchObject({ path: "hostile.ts", ok: false });
    expect(["parser_crash", "too_deep"]).toContain(r[0]?.reason);
    expect(r[1]?.facts.map((f) => f.key)).toEqual(["env.use:ok.ts#KV", "kv.op:ok.ts#f"]);
  });

  it("reports a syntax error as not ok, with no reason and no parser text", async () => {
    const [r] = await runParser([file("bad.ts", "export const = ;\n")], opts);
    expect(r).toEqual({ path: "bad.ts", ok: false, imports: [], facts: [] });
  });

  it("finds the worker next to the module, as .ts under src and .js in dist", () => {
    expect(workerPath("file:///x/src/collect/code/scan.ts")).toBe("/x/src/collect/code/parse-worker.ts");
    expect(workerPath("file:///x/dist/collect/code/scan.js")).toBe("/x/dist/collect/code/parse-worker.js");
  });
});

describe("runConfigParser", () => {
  const read = (text: string) => runConfigParser({ path: "cloudflare.config.ts", text }, opts);

  it("reads the literal object of export default f(<object>) through satisfies, with 1-based lines", async () => {
    const r = await read(
      [
        'import { defineConfig } from "cf/config";',
        "export default defineConfig({",
        '  name: "example-worker",',
        "  compatibility_date: `2026-11-01`,",
        "  kv_namespaces: [",
        '    { binding: "CACHE", id: "0000000000000000000000000000a001" },',
        "  ],",
        '  vars: { RETRIES: -1, "MY-KEY": true, NOTHING: null },',
        "} satisfies Config);",
      ].join("\n"),
    );
    expect(r).toEqual({
      ok: true,
      value: {
        name: "example-worker",
        compatibility_date: "2026-11-01",
        kv_namespaces: [{ binding: "CACHE", id: "0000000000000000000000000000a001" }],
        vars: { RETRIES: -1, "MY-KEY": true, NOTHING: null },
      },
      dynamic: [],
      lines: {
        name: 3,
        compatibility_date: 4,
        "kv_namespaces[0].binding": 6,
        "kv_namespaces[0].id": 6,
        "kv_namespaces[0]": 6,
        kv_namespaces: 5,
        "vars.RETRIES": 8,
        'vars["MY-KEY"]': 8,
        "vars.NOTHING": 8,
        vars: 8,
      },
    });
  });

  it("lists non-literal parts in dynamic and leaves them out, without running anything", async () => {
    const r = await read(
      [
        "const base = { a: 1 };",
        "export default {",
        "  ...base,",
        "  name: process.env.NAME,",
        "  main: `src/${entry}.ts`,",
        "  kv_namespaces: [{ binding: 'KV', id: makeId() }, other],",
        "  r2_buckets: [...buckets],",
        "  [computed]: 1,",
        "  get route() { return 'x'; },",
        "  dup: 1,",
        "  dup: 2,",
        "  compatibility_date: '2026-11-01' as const,",
        "};",
      ].join("\n"),
    );
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ kv_namespaces: [{ binding: "KV" }, null], r2_buckets: [null], compatibility_date: "2026-11-01" });
    // Only a single literal key written after the last spread or computed key is certain: here compatibility_date.
    const kept = ["compatibility_date"];
    expect(r.dynamic).toEqual([
      { path: "", line: 3, kept },
      { path: "name", line: 4 },
      { path: "main", line: 5 },
      { path: "kv_namespaces[0].id", line: 6 },
      { path: "kv_namespaces[1]", line: 6 },
      { path: "r2_buckets", line: 7 },
      { path: "", line: 8, kept },
      { path: "route", line: 9 },
      { path: "dup", line: 10 },
      { path: "dup", line: 11 },
    ]);
  });

  // Later properties win in JavaScript: a spread cannot change a key written after it.
  it("lists the keys written after the last spread of each object as kept", async () => {
    const r = await read(
      [
        'import { defineConfig as define } from "cf/config";',
        "export default define({",
        '  name: "early",',
        "  ...base,",
        '  main: "src/index.ts",',
        '  kv_namespaces: [{ ...shared, binding: "KV" }],',
        "});",
      ].join("\n"),
    );
    expect(r.value).toEqual({ name: "early", main: "src/index.ts", kv_namespaces: [{ binding: "KV" }] });
    expect(r.dynamic).toEqual([
      { path: "", line: 4, kept: ["main", "kv_namespaces"] },
      { path: "kv_namespaces[0]", line: 6, kept: ["binding"] },
    ]);
  });

  // Spec §8.1 strips only the defineConfig call of the cf config package: any other call can change every key of the
  // object it is given, a same-named helper included.
  it.each([
    'merge({ name: "x" }, overrides)',
    'withSecrets({ name: "x" })',
    'defineConfig({ name: "x" }, extra)',
    'cf.defineConfig({ name: "x" })',
    'defineConfig({ name: "x" })',
  ])("keeps the literal object of export default %s but marks all its keys unknown", async (call) => {
    expect(await read(`export default ${call};\n`)).toEqual({ ok: true, value: { name: "x" }, dynamic: [{ path: "", line: 1 }], lines: { name: 1 } });
  });

  it.each([
    ["a local helper of that name", "const defineConfig = (c) => ({ ...c, name: 'other' });"],
    ["an import from another package", 'import { defineConfig } from "@acme/config";'],
    ["a type-only import", 'import type { defineConfig } from "cf/config";'],
  ])("strips no defineConfig that is %s", async (_, decl) => {
    const r = await read(`${decl}\nexport default defineConfig({ name: "x" });\n`);
    expect(r.dynamic).toEqual([{ path: "", line: 2 }]);
  });

  // A stand-in child that would answer `ok` shows the guard turns the file away before any child starts.
  it("turns away a config nested deeper than 1,000 brackets before starting the child", async () => {
    const config = { path: "cloudflare.config.ts", text: `export default { a: ${"[".repeat(1001)}${"]".repeat(1001)} };\n` };
    expect(await parseConfig({ ...config, text: "export default {};\n" }, { ...opts, worker: FAKE })).toEqual({ ok: true, value: {}, dynamic: [], lines: {} });
    expect(await parseConfig(config, { ...opts, worker: FAKE })).toEqual({ ok: false, reason: "too_deep", value: null, dynamic: [], lines: {} });
    expect(await runConfigParser(config, opts)).toMatchObject({ ok: false, reason: "too_deep" });
  });

  it("reports a child that crashes as parser_crash and one that never answers as timeout, with no value", async () => {
    const config = (text: string) => ({ path: "cloudflare.config.ts", text });
    expect(await parseConfig(config("CRASH"), { ...opts, worker: FAKE })).toEqual({ ok: false, reason: "parser_crash", value: null, dynamic: [], lines: {} });
    expect(await parseConfig(config("HANG"), { timeoutMs: 1500, worker: FAKE })).toEqual({ ok: false, reason: "timeout", value: null, dynamic: [], lines: {} });
  });

  it("says when there is no default-exported object", async () => {
    expect(await read("const config = {};\nexport default config;\n")).toMatchObject({ ok: false, reason: "no_default_export" });
    expect(await read("export const x = 1;\n")).toMatchObject({ ok: false, reason: "no_default_export" });
    expect(await read("export default {\n")).toEqual({ ok: false, value: null, dynamic: [], lines: {} });
  });
});
