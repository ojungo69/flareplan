import { describe, expect, it, vi } from "vitest";
import { CodeSnapshot } from "../../../src/core/schema/code.ts";
import { checkResults, runAll, TOP } from "../../audit/home-path-coverage.ts";

vi.setConfig({ testTimeout: 120_000 });

const config = { ...TOP, vars: { K: "ok" } };
const caller = (call: string, imports = 'import { get } from "./helper";', params = "r, env") =>
  `${imports}\nexport default { async fetch(${params}) { return new Response(String(${call})); } };`;
const helper = 'export function get(e) { return e["K"]; }';
const unresolved = { item: "src/index.ts:2", reason: "unresolved_binding_read" };

describe("decision 35: following env into a relative import (#20)", () => {
  it.each([true, false])("resolves the parameter on an inventory scan without main (typed %s)", async typed => {
    const out = await runAll({
      config: { ...config, main: undefined }, code: caller("get(env)"),
      files: { "src/helper.ts": typed ? "export function get(e: Env) { return e.K; }" : helper },
    }, ["inspect", "check"]);
    const missing = CodeSnapshot.parse(out.inspect!.env.results[0]).scope.not_examined;
    expect(missing.some(gap => gap.reason === "unresolved_binding_read")).toBe(!typed);
    expect(out.check!.env.actions.some(a => a.why.template === "code_binding_read_unresolved")).toBe(!typed);
  });

  it("keeps check, next and report open at the call site of an untyped helper", async () => {
    const out = await runAll({ config: TOP, code: caller("get(env)"), files: { "src/helper.ts": helper } });
    for (const command of ["check", "next", "report"] as const) {
      const { env } = out[command]!;
      expect(env.errors).toEqual([]);
      expect(["needs_input", "blocked_on_human"]).toContain(env.state);
      expect(env.actions.filter((a) => a.why.template === "code_binding_read_unresolved")).toHaveLength(1);
    }
    expect(checkResults(out.check)).toContainEqual(expect.objectContaining({
      subject: "binding reads", status: "unknown", scope: expect.objectContaining({ not_examined: [unresolved] }),
    }));
  });

  it.each([
    ["an awaited import", "", '(await import("./helper")).get(env)', helper],
    ["a method returned by a factory", 'import { make } from "./helper";', "make().read(env)", "export function make() { return { read(e) { return e.K; } }; }"],
    ["a method on a new instance", 'import { Service } from "./helper";', "new Service().read(env)", "export class Service { read(e) { return e.K; } }"],
    ["a bound callee", undefined, "get.bind(null)(env)", helper],
    ["a sequence as the receiver", 'import * as svc from "./helper";', "(0, svc).get(env)", helper],
    ["an awaited env", undefined, "get(await env)", helper],
    ["an object in a conditional", undefined, "get(r.url ? { ctx: env } : {})", "export const get = o => o.ctx.K;"],
    ["an object in a logical fallback", undefined, "get(r.url || { ctx: env })", "export const get = o => o.ctx.K;"],
    ["a handler with this", undefined, "get(env)", helper, "this: void, r, env"],
    ["a named alias", 'import { get as read } from "./helper";', "read(env)", helper],
    ["an alias of a namespace", 'import * as m from "./helper"; const svc = m;', "svc.get(env)", helper],
    ["a namespace", 'import * as m from "./helper";', "m.get(env)", helper],
    ["a default export", 'import read from "./helper";', "read(env)", helper.replace("export ", "export default ")],
    ["a different parameter", undefined, "get(r, env)", "export function get(r: Env, e) { return e.K; }"],
    ["an erased this parameter", undefined, "get(r, env)", "export function get(this: void, r: Env, e) { return e.K; }"],
    ["a sequence expression", undefined, "(0, get)(env)", helper],
    ["an env at the end of a sequence", undefined, "get((0, env))", helper],
    ["a type instantiation", undefined, "(get<Env>)(env)", helper],
    ["a conditional callee", undefined, "(r.url ? get : String)(env)", helper],
    ["an object", undefined, "get({ env })", "export const get = ({ env: e }) => e.K;"],
    ["a spread", undefined, "get(...[env])", helper],
    ["a reassigned function", undefined, "get(env)", "export let get = (e: Env) => 1; get = e => e.K;"],
    ["an unread target", undefined, "get(env)", "export function get("],
    ["two calls on the same line", undefined, "get(env, r) + get(r, env)", "export function get(first: Env, e) { return e.K; }"],
  ])("leaves an actionable gap for %s and never calls a binding unused", async (_why, imports, call, text, params?: string) => {
    const out = await runAll({ config, code: caller(call, imports, params), files: { "src/helper.ts": text } }, ["inspect", "check"]);
    expect(["needs_input", "blocked_on_human"]).toContain(out.check!.env.state);
    expect(CodeSnapshot.parse(out.inspect!.env.results[0]).scope.not_examined).toContainEqual(unresolved);
    expect(checkResults(out.check).some((r) => r.subject === "default.K" && r.message.includes("not used"))).toBe(false);
    expect(out.check!.env.actions.some((a) => a.why.template === "code_binding_read_unresolved")).toBe(true);
  });

  it.each([
    ["a typed parameter", "get(env)", "export function get(e: Env) { return e.K; }", undefined],
    ["a typed parameter after this", "get(env)", "export function get(this: void, e: Env) { return e.K; }", undefined],
    ["a typed pattern", "get(r, env)", "export const get = (r, { K }: Env) => K;", undefined],
    ["a typed default", "get(env)", "export default function (e: Env) { return e.K; }", 'import get from "./helper";'],
    ["a namespace", "h.get(env)", "export function get(e: Env) { return e.K; }", 'import * as h from "./helper";'],
    ["a typed namespace in a sequence", "(0, h).get(env)", "export function get(e: Env) { return e.K; }", 'import * as h from "./helper";'],
    ["a typed dynamic import", '(await import("./helper")).get(env)', "export function get(e: Env) { return e.K; }", ""],
    ["the binding alone", "get(env.K)", "export function get(value) { return value; }", undefined],
  ])("resolves the question with %s", async (_why, call, text, imports) => {
    const out = await runAll({ config, code: caller(call, imports), files: { "src/helper.ts": text } }, ["inspect", "check"]);
    const snap = CodeSnapshot.parse(out.inspect!.env.results[0]);
    expect(snap.scope.not_examined).not.toContainEqual(unresolved);
    expect(snap.facts.some((f) => f.kind === "env.use" && f.binding === "K")).toBe(true);
    expect(out.check!.env.state).toBe("complete");
  });
});
