import { parseSync } from "oxc-parser";
import { describe, expect, it, vi } from "vitest";
import { analyzeFile } from "../../../src/collect/code/analyze.ts";
import { indexProgram, type N } from "../../../src/collect/code/ast.ts";
import { analyzeConfig } from "../../../src/collect/code/config-literal.ts";
import { d1Statements } from "../../../src/collect/code/patterns/d1.ts";
import { consumerDrafts } from "../../../src/collect/code/patterns/queue.ts";
import { classifySql, migratedTables, pinnedValues } from "../../../src/collect/code/sql.ts";
import { CodeFact } from "../../../src/core/schema/code.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

function index(text: string) {
  const source = { path: "src/index.ts", text };
  return indexProgram(parseSync(source.path, text).program as unknown as N, source, new Map([["DB", "d1"]]));
}

function scan(text: string) {
  const result = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, { DB: "d1", FLAGS: "kv", OUT: "queue_producer", FLAG_CACHE_MS: "var", OTHER_TTL: "var", PROFILE_TTL: "var" });
  expect(result.ok).toBe(true);
  return result;
}
const facts = <K extends CodeFact["kind"]>(text: string, kind: K) =>
  scan(text).facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("scanner review regressions", () => {
  it("R2 SCAN-2 distinguishes a local process from the build-time process", () => {
    const r = scan(`process.env.FLAGS.get("build");
      export default { fetch(req, env) {
        const process = { env }; return process.env.FLAGS.get("flag");
      } };
      function other(process) { return process.env.FLAGS.get("unknown"); }`);
    expect(r.facts.filter((f) => f.kind === "kv.op").map((f) => f.key_expr)).toEqual(['"flag"']);
    expect(r.notExamined).toEqual([{ item: "src/index.ts:5", reason: "other" }]);
  });

  it("R2 SCAN-7 resolves var redeclarations that retain the same binding", () => {
    const read = (second: string) => facts(`export default { fetch(req, env) {
      var kv = env.FLAGS; ${second} return kv.get("flag");
    } };`, "kv.op");
    expect(read("var kv = env.FLAGS;")).toHaveLength(1);
    expect(read("var kv = mock;")).toHaveLength(0);
    expect(read("var kv = env.FLAGS; kv = mock;")).toHaveLength(0);
  });

  it("R2 SCAN-15 preserves a parameter across a var redeclaration without an initializer", () => {
    const read = (redeclare: string) => facts(`export default { fetch(req, env) {
      ${redeclare} return env.FLAGS.get("flag");
    } };`, "kv.op");
    expect(read("var env;")).toHaveLength(1);
    expect(read("var env = mock;")).toHaveLength(0);
    expect(read("var env; ({ env } = mocks);")).toHaveLength(0);
    expect(read("for (var env of mocks) {}")).toHaveLength(0);
  });

  it("SCAN-1/30 respects a local or parameter named env", () => {
    const text = `function read(env) { return env.FLAGS.get("mock parameter"); }
      export default { fetch(req, bindings) {
        const env = { FLAGS: mock };
        env.FLAGS.put("mock local", "v");
        read(env);
        return bindings.FLAGS.get("real");
      } };`;
    expect(facts(text, "kv.op").map((f) => f.key_expr)).toEqual(['"real"']);
    const imported = `import { env as bindings } from "cloudflare:workers"; import { env } from "./mock";
      export default { fetch() { env.FLAGS.get("mock"); return bindings.FLAGS.get("real"); } };`;
    expect(facts(imported, "kv.op").map((f) => f.key_expr)).toEqual(['"real"']);
    expect(facts('export function load(bindings: { FLAGS: KVNamespace }) { return bindings.FLAGS.get("real"); }', "kv.op")).toHaveLength(1);
  });

  it("SCAN-4 separates default arguments from body declarations", () => {
    const text = `function a(r = fetch(url)) { var fetch; return fetch(url); }
      function b(r = fetch(url)) { function fetch() {} return fetch(url); }
      function c(fetch, r = fetch(url)) { return fetch(url); }`;
    expect(facts(text, "fetch.external").map((f) => f.fn)).toEqual(["a", "b"]);
  });

  it("SCAN-7/33 indexes lexical and hoisted shadows before resolving aliases", () => {
    const text = `export default { fetch(req, bindings) {
      const e = bindings;
      {
        function read() { const e = bindings; return e.FLAGS.get("lexical shadow"); }
        const bindings = { FLAGS: mock }; read();
      }
      function other() { const flags = e.FLAGS; var e = mock; return flags.get("hoisted shadow"); }
      function real() { const alias = e; return alias.FLAGS.get("real"); }
      return real();
    } };`;
    expect(facts(text, "kv.op").map((f) => f.key_expr)).toEqual(['"real"']);
  });

  it("SCAN-18 skips destructuring from the build-time env", () => {
    const result = scan(`const { DB } = process.env;
      const { DB: other } = import.meta.env;
      const { DB: unknown } = source;`);
    expect(result.notExamined).toEqual([{ item: "src/index.ts:3", reason: "other" }]);
  });

  it("SCAN-3 retains the computed __proto__ own property", () => {
    const r = analyzeConfig({ path: "cloudflare.config.ts", text: 'export default { vars: { ["__proto__"]: "label" } }' });
    const vars = (r.value as Record<string, object>).vars!;
    expect(Object.hasOwn(vars, "__proto__")).toBe(true);
    expect(JSON.stringify(vars)).toBe('{"__proto__":"label"}');
    expect(r.dynamic).toEqual([]);
  });

  it("SCAN-11 keeps own keys before a prototype setter, including after a spread", () => {
    const r = analyzeConfig({ path: "cloudflare.config.ts", text: 'export default { overwritten: 1, ...data, name: "worker", __proto__: proto }' });
    expect(r.dynamic.map((d) => d.kept)).toEqual([["name"], ["name"]]);
    const noPrototype = analyzeConfig({ path: "cloudflare.config.ts", text: 'export default { name: "worker", __proto__: null }' });
    expect(noPrototype).toMatchObject({ value: { name: "worker" }, dynamic: [] });
  });
});

const read = 'if (await env.DB.prepare("SELECT id FROM claims WHERE id = ?").bind(id).first()) return false;';
const write = 'const r = await env.DB.prepare("INSERT OR IGNORE INTO claims(id) VALUES (?)").bind(id).run();';
const d1 = (body: string) => `export async function claim(env: Env, id, key) { ${body} }`;

describe("D1 review regressions", () => {
  it("R2 SCAN-3 does not count a returned outcome when evaluating the return also sends a request", () => {
    const body = d1(`${read} ${write} return { posted: await fetch(url), won: r.meta.changes !== 0 };`);
    expect(facts(body, "d1.statement").find((f) => f.op === "insert")?.checks_changes).toBe(false);
  });

  it("R2 SCAN-9 treats writes and escapes through aliases of members as possibly changing a bound value", () => {
    const body = (between: string) => d1(`const row = JSON.parse(key); const alias = row.key;
      if (await env.DB.prepare("SELECT id FROM claims WHERE id = ?").bind(row.key.id).first()) return;
      ${between}
      await env.DB.prepare("INSERT INTO claims(id) VALUES (?)").bind(row.key.id).run();`);
    expect(facts(body('alias.id = "B";'), "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
    expect(facts(body('mutate(alias);'), "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
    expect(facts(body('log(alias.id);'), "d1.check-then-act")[0]?.same_value_columns).toEqual(["id"]);
  });

  it("R2 SCAN-19 reports a prepared statement's escape even when a local run is visible", () => {
    const r = scan(`import { helper } from "./helper";
      export default { async queue(batch, env) {
        const stmt = env.DB.prepare("INSERT INTO claims(id) VALUES (1)");
        await stmt.run();
        await helper(stmt);
      } };`);
    expect(r.notExamined).toContainEqual({ item: "src/index.ts:3", reason: "orm_or_dynamic_sql" });
    expect(r.facts.find((f) => f.kind === "queue.consumer")).toMatchObject({ complete: false, side_effects: ["d1_write"] });
  });

  it("R2 SCAN-19 reports a prepared statement exported after a local run", () => {
    const r = scan(`export const stmt = env.DB.prepare("INSERT INTO claims(id) VALUES (1)");
      await stmt.run();`);
    expect(r.notExamined).toContainEqual({ item: "src/index.ts:1", reason: "orm_or_dynamic_sql" });
  });

  it.each(["export { claim };", "register(claim);"])("R2 SCAN-20 keeps a returned outcome unproven when the helper escapes via %s", (escape) => {
    const helper = `async function claim(env: Env, id) { ${read} ${write} return r.meta.changes > 0; }`;
    const caller = 'export default { async fetch(req, env) { if (!(await claim(env, "a"))) return; await fetch(url); } };';
    const checked = (extra: string) => facts(`${helper} ${extra} ${caller}`, "d1.statement").find((f) => f.op === "insert")?.checks_changes;
    expect(checked("")).toBe(true);
    expect(checked(escape)).toBe(false);
  });

  it("R2 SCAN-23 reads SQL keywords adjacent to quoted identifiers", () => {
    expect(classifySql('UPDATE flags SET used=1 WHERE"used"=0 RETURNING"id"')).toMatchObject({ conditional: true, returning: true });
  });

  it("SCAN-22 avoids repeatedly scanning unrelated references for each result", () => {
    const writes = Array.from({ length: 250 }, (_, i) => `const r${i} = await env.DB.prepare("UPDATE claims SET v = 1").run(); if (!r${i}.meta.changes) return;`).join("\n");
    const ctx = index(d1(writes));
    let inspected = 0;
    for (const n of ctx.nodes.filter((n) => n.type === "Identifier" && /^r\d+$/.test(n.name))) {
      Object.defineProperty(n, "type", { get: () => { inspected++; return "Identifier"; } });
    }
    expect(d1Statements(ctx, []).every((s) => s.checksChanges)).toBe(true);
    expect(inspected).toBeLessThan(15_000);
  });
  it("SCAN-2 treats only executed statements as intervening clears", () => {
    const body = (exec: string) => d1(`${read} env.DB.prepare("DELETE FROM claims")${exec}; ${write} if (!r.meta.changes) return false; return true;`);
    expect(facts(body(""), "d1.check-then-act").at(-1)?.mitigations).toContain("on_conflict");
    expect(facts(body(".run()"), "d1.check-then-act").at(-1)?.mitigations).toEqual([]);
    expect(facts(d1(`${read} env.DB.prepare("INSERT INTO claims(id) VALUES (?)");`), "d1.check-then-act")).toEqual([]);
  });

  it("SCAN-5 follows .run() RETURNING rows without treating all result arrays as checks", () => {
    const returning = (suffix: string, test: string) => d1(`const r = await env.DB.prepare("INSERT OR IGNORE INTO claims(id) VALUES (?)${suffix}").bind(id).run(); if (${test}) return false; return true;`);
    expect(facts(returning(" RETURNING id", "r.results.length === 0"), "d1.statement")[0]?.checks_changes).toBe(true);
    expect(facts(returning("", "r.results.length === 0"), "d1.statement")[0]?.checks_changes).toBe(false);
    expect(facts(returning(" RETURNING id", "!r.results"), "d1.statement")[0]?.checks_changes).toBe(false);
  });

  it("SCAN-19 compares every applicable SELECT execution instead of trusting the first", () => {
    const body = (second: string) => d1(`const stmt = env.DB.prepare("SELECT id FROM claims WHERE id = ?");
      const a = await stmt.bind("A").first(); ${second}
      await env.DB.prepare("INSERT INTO claims(id) VALUES (?)").bind("A").run();`);
    expect(facts(body('const b = await stmt.bind("B").first(); if (b) return;'), "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
    expect(facts(body('if (a) return;'), "d1.check-then-act")[0]?.same_value_columns).toEqual(["id"]);
  });

  it("SCAN-20 doesn't infer an equality from the right operand of BETWEEN", () => {
    const select = "SELECT id FROM claims WHERE active BETWEEN 0 AND id = ?";
    expect(pinnedValues(select).has("id")).toBe(false);
    expect(facts(d1(`if (await env.DB.prepare("${select}").bind(id).first()) return; await env.DB.prepare("INSERT INTO claims(id,active) VALUES (?,0)").bind(id).run();`), "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
  });

  it("SCAN-27 doesn't equate members of objects handed to other code", () => {
    const body = (between: string) => d1(`const parsed = JSON.parse(key);
      if (await env.DB.prepare("SELECT id FROM claims WHERE id = ?").bind(parsed.id).first()) return;
      ${between} await env.DB.prepare("INSERT INTO claims(id) VALUES (?)").bind(parsed.id).run();`);
    expect(facts(body("mutate(parsed);"), "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
    expect(facts(body("const alias = parsed; mutate(alias);"), "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
    expect(facts(body("log(parsed.id);"), "d1.check-then-act")[0]?.same_value_columns).toEqual(["id"]);
  });

  it("SCAN-28 doesn't credit a returned outcome when the same-file caller ignores it", () => {
    const body = d1(`${read} ${write} return r.meta.changes > 0;`);
    const ignored = `${body} export default { async fetch(req, env) { await claim(env, "a"); await fetch(url); } };`;
    expect(facts(ignored, "d1.check-then-act")[0]?.mitigations).toEqual([]);
    const tooLate = d1(`${read} ${write} await fetch(url); return r.meta.changes > 0;`);
    expect(facts(tooLate, "d1.check-then-act")[0]?.mitigations).toEqual([]);
    expect(facts(body, "d1.check-then-act")[0]?.mitigations).toContain("checks_changes");
  });

  it("SCAN-29 ignores constraint keywords in quoted names", () => {
    const tables = migratedTables(['CREATE TABLE claims (a TEXT REFERENCES "UNIQUE"(id), b TEXT REFERENCES [PRIMARY KEY](id), c TEXT CONSTRAINT `UNIQUE` CHECK (c <> 0), d TEXT UNIQUE);']);
    expect(tables.get("claims")?.constraints.map((c) => c.columns)).toEqual([["d"]]);
    expect(classifySql('INSERT INTO claims("RETURNING") VALUES (?)').returning).toBe(false);
  });

  it.each(["id = 'x'", "(id = ?)"])("SCAN-32 detects a clearing UPDATE with WHERE %s", (where) => {
    const body = d1(`if (await env.DB.prepare("SELECT id FROM claims WHERE ${where}").first()) return;
      await env.DB.prepare("UPDATE claims SET id = NULL").run();
      ${write} if (!r.meta.changes) return false; return true;`);
    expect(facts(body, "d1.check-then-act").at(-1)?.mitigations).toEqual([]);
  });
});

const flag = (body: string, top = "") =>
  facts(`let cached; ${top} export async function readSwitch(env: Env) { ${body} }`, "kv.flag-read")[0];
const get = 'const value = await env.FLAGS.get("flag"); cached = { at: Date.now(), value }; return value;';

describe("KV review regressions", () => {
  it("R3-5 recognizes a cache hit that returns the whole cached object", () => {
    const text = `let cached;
      export async function read(env: Env) {
        if (cached && Date.now() < cached.expires) return cached;
        const value = await env.FLAGS.get("flag");
        cached = { value, expires: Date.now() + Number(env.FLAG_CACHE_MS) };
        return cached;
      }`;
    expect(facts(text, "kv.flag-read")[0]?.cache_ms_var).toBe("FLAG_CACHE_MS");
  });

  it("follows expiry stored in a local variable and in a freshness helper", () => {
    const local = `let cached;
      export async function read(env: Env) {
        if (cached && Date.now() < cached.expires) return cached.value;
        const value = await env.FLAGS.get("flag");
        const expires = Date.now() + Number(env.FLAG_CACHE_MS);
        cached = { value, expires };
        return value;
      }`;
    const helper = `let cached;
      function isFresh(c: { expires: number }) { return Date.now() < c.expires; }
      export async function read(env: Env) {
        if (cached && isFresh(cached)) return cached.value;
        const value = await env.FLAGS.get("flag");
        cached = { value, expires: Date.now() + Number(env.FLAG_CACHE_MS) };
        return value;
      }`;
    expect(facts(local, "kv.flag-read")[0]?.cache_ms_var).toBe("FLAG_CACHE_MS");
    expect(facts(helper, "kv.flag-read")[0]?.cache_ms_var).toBe("FLAG_CACHE_MS");
    const mutated = `let cached;
      export async function read(env: Env) {
        if (cached && Date.now() < cached.expires) return cached.value;
        const value = await env.FLAGS.get("flag");
        const next = { value, expires: Date.now() + Number(env.FLAG_CACHE_MS) };
        Object.assign(next, { expires: 0 });
        cached = next;
        return value;
      }`;
    expect(facts(mutated, "kv.flag-read")[0]?.cache_ms_var).toBeNull();
  });

  it.each([
    [
      "a branching helper that returns FLAG_CACHE_MS on one branch and 0 on the other (C3)",
      "function duration(env: Env, enabled: boolean) { if (enabled) return Number(env.FLAG_CACHE_MS); return 0; }",
      "duration(env, false)",
    ],
    [
      "a helper with a conditional early return before returning FLAG_CACHE_MS",
      "function duration(env: Env, enabled: boolean) { if (!enabled) return; return Number(env.FLAG_CACHE_MS); }",
      "duration(env, false) ?? 0",
    ],
    [
      "a ternary that can return 0 instead of FLAG_CACHE_MS",
      "",
      "enabled ? Number(env.FLAG_CACHE_MS) : 0",
    ],
    [
      "a logical AND guarded by a runtime condition",
      "",
      "Number(enabled && env.FLAG_CACHE_MS)",
    ],
    [
      "the fallback branch of nullish coalescing",
      "",
      "Number(override ?? env.FLAG_CACHE_MS)",
    ],
    [
      "subtraction or division that can shrink FLAG_CACHE_MS",
      "",
      "Number(env.FLAG_CACHE_MS) / 2",
    ],
    [
      "addition of a negative offset that can shrink FLAG_CACHE_MS",
      "",
      "Number(env.FLAG_CACHE_MS) + (-30000)",
    ],
    [
      "addition of a branching helper or unknown runtime offset that can shrink FLAG_CACHE_MS",
      "function delta(enabled: boolean) { if (enabled) return 0; return -30000; }",
      "Number(env.FLAG_CACHE_MS) + delta(false)",
    ],
    [
      "a member property read off the env var",
      "",
      "env.FLAG_CACHE_MS.length",
    ],
  ])("C3 leaves propagation unknown with an action when app cache duration comes from %s", (_, helper, expr) => {
    const text = `let cached;
      ${helper}
      export async function read(env: Env, enabled: boolean, override?: string) {
        if (cached && Date.now() < cached.expires) return cached.value;
        const value = await env.FLAGS.get("flag");
        const expires = Date.now() + (${expr});
        cached = { value, expires };
        return value;
      }`;
    const f = CodeFact.parse(facts(text, "kv.flag-read")[0]);
    expect(f).toMatchObject({ cache_ms_var: null });
    const m = heuristicModel("flag-short");
    m.code.facts = [f];
    m.config!.environments[0]!.bindings = [{ type: "var", name: "FLAG_CACHE_MS", kept_value: "30000", value_type: "number", length: 5 }];
    m.requirements[0]!.input.links = { code: [f.key] };
    m.requirements[0]!.input.semantics.max_propagation_seconds = 75;
    expect(kvFlagPropagation.evaluate(m)).toMatchObject([{ status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("still infers app cache duration from an unconditional single-return helper", () => {
    const text = `let cached;
      function duration(env: Env) { return Number(env.FLAG_CACHE_MS); }
      export async function read(env: Env) {
        if (cached && Date.now() < cached.expires) return cached.value;
        const value = await env.FLAGS.get("flag");
        const expires = Date.now() + duration(env);
        cached = { value, expires };
        return value;
      }`;
    expect(facts(text, "kv.flag-read")[0]?.cache_ms_var).toBe("FLAG_CACHE_MS");
  });

  it.each([
    "if (Date.now() - cached.at > env.FLAG_CACHE_MS) return cached.value;",
    "if (Date.now() - cached.at < env.FLAG_CACHE_MS) log(); else return cached.value;",
    "if (force || Date.now() - cached.at < env.FLAG_CACHE_MS) return cached.value;",
    "if (fresh(env)) return cached.value;",
  ])("R3-6/R3-7 rejects a cache return that can bypass freshness: %s", (guard) => {
    const helper = "function fresh(env: Env) { return force || Date.now() - cached.at < env.FLAG_CACHE_MS; }";
    expect(flag(`${guard} ${get}`, helper)?.cache_ms_var).toBeNull();
  });

  it("R3-8 traces the nested entry's clock and value without matching siblings", () => {
    const entryGet = 'const value = await env.FLAGS.get("flag"); cached = { entry: { at: Date.now(), value } }; return value;';
    const cache = (entry: string) => flag(`if (cached && Date.now() - cached.entry.at < env.FLAG_CACHE_MS) return cached.${entry}.value; ${entryGet}`)?.cache_ms_var;
    expect(cache("entry")).toBe("FLAG_CACHE_MS");
    expect(cache("other")).toBeNull();
  });

  it.each([
    ['{ cacheTtl: 30 }', 45, "unknown", 30],
    ['{ cacheTtl: 90 }', 80, "fail", 90],
    ['{ cacheTtl: setting() }', 45, "unknown", null],
    ['options()', 45, "unknown", null],
    ['{ type: "text" }', 45, "fail", undefined],
  ] as const)("R3-27 respects the TTL evidence from %s", (options, limit, status, seconds) => {
    const f = CodeFact.parse(flag(`return env.FLAGS.get("flag", ${options});`));
    const m = heuristicModel("flag-short");
    m.code.facts = [f];
    m.requirements[0]!.input.links = { code: [f.key] };
    m.requirements[0]!.input.semantics.max_propagation_seconds = limit;
    expect(kvFlagPropagation.evaluate(m)[0]?.status).toBe(status);
    expect(f).toMatchObject(seconds === undefined ? { cache_ms_var: null } : { cache_ttl_seconds: seconds });
  });

  it.each([
    "function ttl(prod: boolean) { if (prod) return 90; }",
    "function ttl(prod: boolean) { if (!prod) return; return 90; }",
  ])("does not infer a literal cacheTtl from a conditional return: %s", (helper) => {
    const f = CodeFact.parse(flag('return env.FLAGS.get("flag", { cacheTtl: ttl(false) });', helper));
    expect(f).toMatchObject({ cache_ttl_seconds: null });
    const m = heuristicModel("flag-short");
    m.code.facts = [f];
    m.requirements[0]!.input.links = { code: [f.key] };
    m.requirements[0]!.input.semantics.max_propagation_seconds = 75;
    expect(kvFlagPropagation.evaluate(m)[0]?.status).toBe("unknown");
  });
  it("R2 SCAN-5 drops a cache guard whose dependency expansion exceeds the scan budget", () => {
    const helpers = Array.from({ length: 13 }, (_, i) => `function h${i}() { return h${i + 1}() + h${i + 1}(); }`).join("\n");
    const ttl = (expr: string) => flag(`if (cached && Date.now() - cached.at < env.FLAG_CACHE_MS + ${expr}) return cached.value; ${get}`,
      `${helpers} function h13() { return 1; }`)?.cache_ms_var;
    expect(ttl("h12()")).toBe("FLAG_CACHE_MS");
    expect(ttl("h0()")).toBeNull();
  });

  it.each([
    ["Number(env.FLAG_CACHE_MS)", "ttl", "cache_ttl_var"],
    ["env.FLAG_CACHE_MS", "ttl / 1000", "cache_ttl_ms_var"],
  ] as const)("R2 SCAN-6/13 skips a loop-carried TTL initialized with %s", (init, expr, field) => {
    const read = `await env.FLAGS.get("flag", { cacheTtl: ${expr} });`;
    const loop = flag(`let ttl = ${init}; while (retry()) { ${read} ttl = 60000; }`);
    expect(loop).toMatchObject({ cache_ms_var: null });
    expect(loop).not.toHaveProperty(field);
    expect(flag(`let ttl = ${init}; ${read} ttl = 60000;`)).toMatchObject({ cache_ms_var: null, [field]: "FLAG_CACHE_MS" });
  });

  it("R2 SCAN-8 notices a write in another function between two local writes", () => {
    const read = 'return env.FLAGS.get("flag", { cacheTtl: ttl });';
    expect(flag(`let ttl; ttl = 30; function reset() { ttl = 60; } ttl = Number(env.FLAG_CACHE_MS); reset(); ${read}`)?.cache_ttl_var).toBeUndefined();
    expect(flag(`let ttl; ttl = 30; ttl = Number(env.FLAG_CACHE_MS); ${read}`)?.cache_ttl_var).toBe("FLAG_CACHE_MS");
  });

  it.each(["{ if (debug) return cached.at; }", "return cached.at;"])("R2 SCAN-17 does not infer a flag cache from %s", (branch) => {
    expect(flag(`if (cached && Date.now() - cached.at < env.FLAG_CACHE_MS) ${branch} ${get}`)?.cache_ms_var).toBeNull();
  });

  it("R2 SCAN-18 preserves both millisecond cache variables through the schema and propagation rule", () => {
    const f = CodeFact.parse(flag(`if (cached && Date.now() - cached.at < env.FLAG_CACHE_MS) return cached.value;
      const value = await env.FLAGS.get("flag", { cacheTtl: Number(env.OTHER_TTL) / 1000 });
      cached = { at: Date.now(), value };
      return value;`));
    expect(f).toMatchObject({ cache_ms_var: "FLAG_CACHE_MS", cache_ttl_ms_var: "OTHER_TTL" });
    const model = heuristicModel("flag-short");
    model.code.facts = [f];
    model.config!.environments[0]!.bindings = [
      { type: "var", name: "FLAG_CACHE_MS", kept_value: "1000", value_type: "number", length: 4 },
      { type: "var", name: "OTHER_TTL", kept_value: "120000", value_type: "number", length: 6 },
    ];
    model.requirements[0]!.input.links = { code: [f.key] };
    model.requirements[0]!.input.semantics.max_propagation_seconds = 90;
    expect(kvFlagPropagation.evaluate(model)[0]?.status).toBe("fail");
  });

  it("SCAN-31 evaluates cacheTtl vars in seconds against a linked limit", () => {
    const f = flag('return env.FLAGS.get("flag", { cacheTtl: Number(env.OTHER_TTL) });')!;
    const model = heuristicModel("flag-short");
    model.code.facts = [f];
    model.config!.environments[0]!.bindings = [{ type: "var", name: "OTHER_TTL", kept_value: "120", value_type: "number", length: 3 }];
    model.requirements[0]!.input.links = { code: [f.key] };
    model.requirements[0]!.input.semantics.max_propagation_seconds = 90;
    expect(kvFlagPropagation.evaluate(model)[0]?.status).toBe("fail");
  });
  it("SCAN-8 traces a TTL local to the helper whose comparison controls the read", () => {
    const helper = "function fresh(value, env) { const ttl = Number(env.FLAG_CACHE_MS); return Date.now() - value.at < ttl; }";
    expect(flag(`if (cached && fresh(cached, env)) return cached.value; ${get}`, helper)?.cache_ms_var).toBe("FLAG_CACHE_MS");
  });

  it("SCAN-9 ignores type even when the options are stored in a variable", () => {
    const typeOnly = flag('const options = { type: env.OTHER_TTL }; return env.FLAGS.get("flag", options);');
    expect(typeOnly).toMatchObject({ cache_ms_var: null });
    expect(typeOnly).not.toHaveProperty("cache_ttl_var");
    expect(typeOnly).not.toHaveProperty("cache_ttl_ms_var");
    expect(flag('const options = { type: env.OTHER_TTL, cacheTtl: Number(env.FLAG_CACHE_MS) / 1000 }; return env.FLAGS.get("flag", options);'))
      .toMatchObject({ cache_ms_var: null, cache_ttl_ms_var: "FLAG_CACHE_MS" });
  });

  it("SCAN-10/26 ignores writes after use, overwritten values and shadowed names", () => {
    expect(flag('let ttl = 60; const v = await env.FLAGS.get("flag", { cacheTtl: ttl }); ttl = Number(env.OTHER_TTL); return v;')?.cache_ms_var).toBeNull();
    expect(flag('let ttl = Number(env.OTHER_TTL); ttl = 60; return env.FLAGS.get("flag", { cacheTtl: ttl });')?.cache_ms_var).toBeNull();
    expect(flag(`const ttl = 1000; { const ttl = env.OTHER_TTL; log(ttl); } if (cached && Date.now() - cached.at < ttl) return cached.value; ${get}`)?.cache_ms_var).toBeNull();
  });

  it("SCAN-12 excludes a guard whose path cannot control the flag read", () => {
    expect(flag(`if (profile) { if (cached && Date.now() - cached.at < env.PROFILE_TTL) return cached.value; return null; } ${get}`)?.cache_ms_var).toBeNull();
  });

  it("SCAN-21 follows returned expressions in a cache guard", () => {
    expect(flag(`if (cached && Date.now() - cached.at < env.FLAG_CACHE_MS) return cached.value ?? false; ${get}`)?.cache_ms_var).toBe("FLAG_CACHE_MS");
    expect(flag(`if (cached && Date.now() - cached.at < env.FLAG_CACHE_MS) { if (verbose) return cached.value; } ${get}`)?.cache_ms_var).toBeNull();
  });

  it("SCAN-24 follows the helper's returned value, not its unrelated TTL reads", () => {
    expect(flag(`if (cached && Date.now() - cached.at < cacheMs(env)) return cached.value; ${get}`, "function cacheMs(env: Env) { log(env.OTHER_TTL); return 1000; }")?.cache_ms_var).toBeNull();
  });
});

const queue = (body: string, loop = "const") => `export default { async queue(batch, env) {
  for (${loop} m of batch.messages) { ${body} }
} };`;
const consumer = (body: string, loop?: string) => facts(queue(body, loop), "queue.consumer")[0]!;
const claim = (suffix: string, method = "run") =>
  `const r = await env.DB.prepare("INSERT INTO claims(id) VALUES (?) ON CONFLICT DO NOTHING${suffix}").bind(m.body.id).${method}();`;
const send = 'await fetch("https://example.invalid");';

describe("Queue review regressions", () => {
  it("R3-9 uses the outer body and inherits a Request body only when the override is null or absent", () => {
    const request = 'const first = batch.messages[0]; const req = new Request("https://example.invalid", { method: "POST", body: JSON.stringify(first.body) });';
    const signal = (body: string) => consumer(`${request} await fetch(req, { ${body} headers: { "Idempotency-Key": m.id } });`).dedup_signals;
    expect(signal('body: JSON.stringify(m.body) ?? "null",')).toContain("idempotency_header");
    expect(signal("body: JSON.stringify(m.body),")).not.toContain("idempotency_header");
    expect(signal("body: null,")).not.toContain("idempotency_header");
    expect(signal("")).not.toContain("idempotency_header");
  });

  it("R3-10 matches a direct indexed message with a const alias of the same element", () => {
    const signal = (index: number) => consumer(`const first = batch.messages[${index}];
      await fetch("https://example.invalid", { method: "POST", body: JSON.stringify(batch.messages[0].body), headers: { "Idempotency-Key": first.id } });`).dedup_signals;
    expect(signal(0)).toContain("idempotency_header");
    expect(signal(1)).not.toContain("idempotency_header");
  });

  it("C4 recognizes idempotency_header through an alias of batch.messages", () => {
    const directAlias = `export default { async queue(batch) {
      const messages = batch.messages;
      const first = messages[0];
      await fetch("https://example.invalid", { method: "POST", body: JSON.stringify(first.body), headers: { "Idempotency-Key": first.body.id } });
    } };`;
    const indexedAlias = `export default { async queue(batch) {
      const b = batch;
      const messages = b.messages;
      await fetch("https://example.invalid", { method: "POST", body: JSON.stringify(messages[0].body), headers: { "Idempotency-Key": batch.messages[0].body.id } });
    } };`;
    const wholeAlias = `export default { async queue(batch) {
      const messages = batch.messages;
      for (const m of messages) {
        await fetch("https://example.invalid", { method: "POST", body: JSON.stringify({ current: m.body, all: messages }), headers: { "Idempotency-Key": m.body.id } });
      }
    } };`;
    const aliasLengthUrl = `export default { async queue(batch) {
      const messages = batch.messages;
      for (const m of messages) {
        const url = messages.length > 1 ? "https://a.example.invalid" : "https://b.example.invalid";
        await fetch(url, { method: "POST", body: JSON.stringify(m.body), headers: { "Idempotency-Key": m.body.id } });
      }
    } };`;
    const directLengthUrl = `export default { async queue(batch) {
      for (const m of batch.messages) {
        await fetch(\`https://example.invalid/\${batch.messages.length}\`, { method: "POST", body: JSON.stringify(m.body), headers: { "Idempotency-Key": m.body.id } });
      }
    } };`;
    const batchQueueUrl = `export default { async queue(batch) {
      for (const m of batch.messages) {
        await fetch(\`https://example.invalid/\${batch.queue}\`, { method: "POST", body: JSON.stringify(m.body), headers: { "Idempotency-Key": m.body.id } });
      }
    } };`;
    expect(facts(directAlias, "queue.consumer")[0]?.dedup_signals).toContain("idempotency_header");
    expect(facts(indexedAlias, "queue.consumer")[0]?.dedup_signals).toContain("idempotency_header");
    expect(facts(wholeAlias, "queue.consumer")[0]?.dedup_signals).not.toContain("idempotency_header");
    expect(facts(aliasLengthUrl, "queue.consumer")[0]?.dedup_signals).not.toContain("idempotency_header");
    expect(facts(directLengthUrl, "queue.consumer")[0]?.dedup_signals).not.toContain("idempotency_header");
    expect(facts(batchQueueUrl, "queue.consumer")[0]?.dedup_signals).toContain("idempotency_header");
  });

  it("R3-12 does not use a borrowed header's Request body as the sent message", () => {
    expect(consumer(`const first = batch.messages[0];
      const req = new Request("https://example.invalid", { method: "POST", body: JSON.stringify(first.body), headers: { "Idempotency-Key": first.id } });
      await fetch("https://example.invalid", { method: "POST", body: "fixed", headers: req.headers });`).dedup_signals).not.toContain("idempotency_header");
  });

  it("R3-13 accepts a fixed sent body and the current message's key, but leaves an opaque body unresolved", () => {
    const signal = (body: string) => consumer(`const fixed = "fixed"; await fetch("https://example.invalid", { method: "POST", body: ${body}, headers: { "Idempotency-Key": m.id } });`).dedup_signals;
    expect(signal("fixed")).toContain("idempotency_header");
    expect(signal("makeBody()")).not.toContain("idempotency_header");
  });

  it.each([
    'await fetch(`https://example.invalid/${batch.messages?.[0]?.id}`, { method: "POST", headers: { "Idempotency-Key": m.id } });',
    'await fetch("https://example.invalid", { method: "POST", body: JSON.stringify({ a: m.body, b: batch.messages?.[0]?.body }), headers: { "Idempotency-Key": m.id } });',
    'const last = batch.messages[batch.messages.length - 1]; await fetch(last.body.url, { method: "POST", headers: { "Idempotency-Key": m.id } });',
    'await fetch("https://example.invalid", { method: "POST", body: JSON.stringify({ a: m.body, b: batch.messages[batch.messages.length - 1].body }), headers: { "Idempotency-Key": m.id } });',
    'await fetch("https://example.invalid", { method: "POST", body: JSON.stringify({ current: m.body, batch: batch.messages }), headers: { "Idempotency-Key": m.body.id } });',
    'await fetch("https://example.invalid", { method: "POST", body: JSON.stringify({ current: m.body, batch }), headers: { "Idempotency-Key": m.body.id } });',
  ])("rejects unidentifiable message accesses in url or body: %s", (code) => {
    expect(consumer(code).dedup_signals).not.toContain("idempotency_header");
  });

  it("R3-11 does not treat a destructured batch changes count as a duplicate guard", () => {
    expect(consumer(`const [{ meta: { changes } }] = await env.DB.batch([
      env.DB.prepare("INSERT INTO claims(id) VALUES (?) ON CONFLICT DO NOTHING").bind(m.id),
    ]); if (changes == null) continue; ${send}`).dedup_signals).not.toContain("dedup_key_before_effect");
  });
  it("R2 SCAN-1 propagates only helper returns that determine what its caller sees on a duplicate", () => {
    const key = 'INSERT INTO claims(id) VALUES (?) ON CONFLICT DO NOTHING';
    const run = (outcome: string) => facts(`async function claim(env: Env, id) {
      const r = await env.DB.prepare("${key}").bind(id).run();
      ${outcome}
    }
    ${queue(`if (!(await claim(env, m.id))) continue; ${send}`)}`, "queue.consumer")[0]?.dedup_signals;
    expect(run("if (r.meta.changes) return r.meta.changes; return 1;")).not.toContain("dedup_key_before_effect");
    expect(run("return r.meta.changes;")).toContain("dedup_key_before_effect");
  });

  it.each(["batch.messages[0].id", "other.id", "m.id.length", "m.body.id.length"])("R2 SCAN-4/14 rejects the wrong message or a lossy key: %s", (key) => {
    const request = (value: string) => `await fetch(url, { body: JSON.stringify(m.body), headers: { "Idempotency-Key": ${value} } });`;
    const body = key === "other.id" ? `for (const other of batch.messages) { ${request(key)} }` : request(key);
    expect(consumer(body).dedup_signals).not.toContain("idempotency_header");
    expect(consumer(`const msg = m; const key = msg.id; ${request("key")}`).dedup_signals).toContain("idempotency_header");
  });

  it("R2 SCAN-11 follows a defaulted changes count", () => {
    const run = (fallback: string) => consumer(`${claim("")} const { meta: { changes = ${fallback} } } = r;
      if (!changes) continue; ${send}`).dedup_signals;
    expect(run("0")).toContain("dedup_key_before_effect");
    expect(run("1")).toContain("dedup_key_before_effect");
  });

  it("R2 SCAN-21 uses undefined for the absent first RETURNING row", () => {
    const run = (test: string, row = "row") => consumer(`${claim(" RETURNING id", "all")} const { results: [${row}] } = r;
      if (r.meta.changes > 100) console.log("unexpected");
      if (${test}) { ${send} }`).dedup_signals;
    expect(run("row !== 0")).not.toContain("dedup_key_before_effect");
    expect(run("row != null")).toContain("dedup_key_before_effect");
    expect(run("row", "row = true")).not.toContain("dedup_key_before_effect");
    expect(run("row", "row = false")).toContain("dedup_key_before_effect");
  });

  it("R2 SCAN-22 detects a write in a top-level helper given the Worker environment", () => {
    const text = `async function consume(msg, env) { await env.FLAGS.put("flag", msg.body); }
      ${queue("await consume(m, env);")}`;
    expect(facts(text, "queue.consumer")[0]).toMatchObject({ side_effects: ["kv_write"], complete: true });
  });

  it("SCAN-16 records repeated calls without copying the accumulated positions", () => {
    const calls = "await post();".repeat(250);
    const ctx = index(`async function post() { await fetch("https://example.invalid"); }
      export default { async queue() { ${calls} } };`);
    const starts = new Set(ctx.nodes.filter((n) => n.type === "CallExpression" && n.callee.name === "post").map((n) => n.start));
    const set = Map.prototype.set;
    let recorded = 0;
    const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (Array.isArray(value) && starts.has(value[0])) recorded += value.length;
      return set.call(this, key, value);
    });
    try {
      expect(consumerDrafts(ctx, [], [], [])[0]?.fact).toMatchObject({ side_effects: ["external_fetch"], complete: true });
    } finally {
      spy.mockRestore();
    }
    expect(recorded).toBeLessThan(500);
  });
  it("SCAN-6/25 follows Headers and Request only into the actual fetch", () => {
    const header = 'const headers = new Headers(); headers.set("Idempotency-Key", m.body.id);';
    expect(consumer(`${header} ${send}`).dedup_signals).toEqual([]);
    expect(consumer(`${header} await fetch(url, { headers });`).dedup_signals).toContain("idempotency_header");
    expect(consumer('const req = new Request(url); req.headers.set("Idempotency-Key", m.body.id); await fetch(url);').dedup_signals).toEqual([]);
    expect(consumer('const req = new Request(url); req.headers.set("Idempotency-Key", m.body.id); await fetch(req);').dedup_signals).toContain("idempotency_header");
    expect(consumer('const req = new Request(url); await fetch(req); req.headers.set("Idempotency-Key", m.body.id);').dedup_signals).toEqual([]);
    expect(consumer('const req = new Request(url); req.headers.set("Idempotency-Key", m.body.id); await fetch(req, { headers: {} });').dedup_signals).toEqual([]);
  });

  it("SCAN-13 follows RETURNING row counts for Queue", () => {
    expect(consumer(`${claim(" RETURNING id", "all")} if (!r.results.length) continue; ${send}`).dedup_signals).toEqual(["dedup_key_before_effect", "on_conflict"]);
    expect(consumer(`${claim(" RETURNING id", "all")} if (!r.results) continue; ${send}`).dedup_signals).toEqual([]);
  });

  it("SCAN-14 visits the same local helper with distinct argument roles", () => {
    const helper = 'const write = async (given) => { await given.FLAGS.put("status", "done"); };';
    expect(consumer(`${helper} await write({}); await write(env);`).side_effects).toContain("kv_write");
    expect(consumer(`${helper} await write({});`).side_effects).not.toContain("kv_write");
    expect(consumer(`${helper} await write(env);`)).toMatchObject({ side_effects: ["kv_write"], complete: true });
  });

  it("SCAN-15 recognizes an unmodified let loop variable as the message", () => {
    expect(consumer(`${send} m.ack();`, "let")).toMatchObject({ per_message_ack: true, complete: true });
    expect(consumer(`${send} m = other; m.ack();`, "let")).toMatchObject({ per_message_ack: false, complete: false });
  });

  it("SCAN-17/35 requires the duplicate branch to skip the effects", () => {
    expect(consumer(`${claim("")} if (!r.meta.changes) console.log("duplicate"); ${send}`).dedup_signals).toEqual([]);
    expect(consumer(`${claim("")} if (r.meta.changes) continue; ${send}`).dedup_signals).toEqual([]);
    expect(consumer(`${claim("")} if (!r.meta.changes) continue; ${send}`).dedup_signals).toEqual(["dedup_key_before_effect", "on_conflict"]);
    expect(consumer(`${claim("")} if (r.meta.changes > 0) { ${send} }`).dedup_signals).toEqual(["dedup_key_before_effect", "on_conflict"]);
  });

  it("SCAN-34 keeps an unshadowed platform fetch in a complete scan", () => {
    expect(consumer(send)).toMatchObject({ side_effects: ["external_fetch"], complete: true });
  });

  it("SCAN-36 doesn't credit constant or partial request coverage", () => {
    const header = (key: string) => `await fetch(url, { headers: { "Idempotency-Key": ${key} } });`;
    expect(consumer(header('"constant"')).dedup_signals).toEqual([]);
    expect(consumer(header("m.body")).dedup_signals).toEqual([]);
    expect(consumer(`await env.OUT.send(m.body); ${header('m.body.id')}`).dedup_signals).toEqual([]);
    expect(consumer(`${header('m.body.id')} ${send}`).dedup_signals).toEqual([]);
    expect(consumer(header('m.body.id')).dedup_signals).toContain("idempotency_header");
  });
});
