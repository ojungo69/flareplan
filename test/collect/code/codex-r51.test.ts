import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSources } from "../../../src/collect/code/scan.ts";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T18:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r51" });
const FLAG_CONFIG = { kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }] };
const CF_NAMESPACE = 'import * as cf from "cloudflare:workers";';
const DO_CTOR = "{ constructor(ctx, env) { super(ctx, env); env.FEATURE; } }";
const FEATURE_USE = { kind: "env.use", binding: "FEATURE", fn: "Counter.constructor" };

describe("Codex round-51 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr51-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function snapshot(config: object, source: string) {
    await Promise.all([
      writeFile(join(dir, "wrangler.jsonc"), JSON.stringify({ name: "codex-r51", main: "index.ts", ...config })),
      writeFile(join(dir, "index.ts"), source),
    ]);
    return buildCodeSnapshot(dir, SETTINGS, NOW);
  }

  describe("R51-1 follows only reachable cache hit values", () => {
    async function expectCache(body: string, declarations: string, bound: number | undefined) {
      const code = await snapshot(FLAG_CONFIG, `
        const cache = { expires: 0, value: "off" };
        ${declarations}
        export default {
          async fetch(req, env) {
            if (Date.now() < cache.expires) return new Response(${body});
            const value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
            cache.value = value;
            cache.expires = Date.now() + 120_000;
            return new Response(value);
          },
        };
      `);
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(fact).toMatchObject({ cache_ttl_seconds: 30, cache_ms_var: null });
      expect(factReachability(code, fact).usedByEnvs).toEqual([0]);
      const base = heuristicModel("flag-short");
      const requirement = base.requirements[0]!;
      const results = kvFlagPropagation.evaluate({
        ...base,
        config: code.config,
        code,
        requirements: [{
          ...requirement,
          input: { ...requirement.input, semantics: { max_propagation_seconds: 90 }, links: { code: [fact.key] } },
        }],
      });
      expect(results.map((r) => r.status)).toEqual([bound === undefined ? "unknown" : "fail"]);
      expect(fact.cache_ms_max_ms).toBe(bound);
    }

    it.each([
      ["a dead conditional arm", 'serveCache ? cache.value : "disabled"', "const serveCache = false;"],
      ["a dead conditional alternative", 'serveCache ? "disabled" : cache.value', "const serveCache = true;"],
      ["a short-circuited and inside an or", '(serveCache && cache.value) || "disabled"', "const serveCache = false;"],
      ["a truthy or operand", '"disabled" || cache.value', ""],
      ["a non-nullish coalescing operand", '"disabled" ?? cache.value', ""],
      ["a falsy yet non-nullish coalescing operand", "0 ?? cache.value", ""],
      ["a dead helper branch", "pick()", 'function pick() { if (false) return cache.value; return "disabled"; }'],
      ["a helper return after an early return", "pick(true)", 'function pick(disabled) { if (disabled) return "disabled"; return cache.value; }'],
    ])("keeps the rule unknown for %s", async (_label, body, declarations) => {
      await expectCache(body, declarations, undefined);
    });

    it.each([
      ["a reachable conditional arm", 'serveCache ? cache.value : "disabled"', "const serveCache = true;"],
      ["a reachable conditional alternative", 'serveCache ? "disabled" : cache.value', "const serveCache = false;"],
      ["a truthy and operand", "serveCache && cache.value", "const serveCache = true;"],
      ["a falsy or operand", "false || cache.value", ""],
      ["a null coalescing operand", "null ?? cache.value", ""],
      ["an undefined coalescing operand", "undefined ?? cache.value", ""],
      ["a dynamic conditional", 'req.headers.get("x") ? cache.value : "disabled"', ""],
      ["a dynamic and operand", 'req.headers.get("x") && cache.value', ""],
      ["a dynamic or operand", 'req.headers.get("x") || cache.value', ""],
      ["a dynamic coalescing operand", 'req.headers.get("x") ?? cache.value', ""],
      ["a reachable helper return", "pick(false)", 'function pick(disabled) { if (disabled) return "disabled"; return cache.value; }'],
    ])("retains the cache delay failure for %s", async (_label, body, declarations) => {
      await expectCache(body, declarations, 120_000);
    });
  });

  describe("R51-2 requires a Cloudflare namespace for a member base", () => {
    async function evaluate(source: string, classes = ["Counter"]) {
      const code = await snapshot({
        durable_objects: { bindings: classes.map((name) => ({ name: name.toUpperCase(), class_name: name })) },
        exports: Object.fromEntries(classes.map((name) => [name, { type: "durable-object", state: "created", storage: "sqlite" }])),
        vars: { FEATURE: "on" },
      }, source);
      const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: code.config, code });
      return { code, results };
    }

    const opaqueExport = { item: "index.ts: durable_objects.bindings[0] (opaque export)", reason: "other" };
    const unconfirmed = { status: "unknown", actions: [{ why: { template: "do_class_export_unconfirmed" } }] };

    it.each([
      ["a nested member on another package", `import { tooling } from "other-pkg"; class Base extends tooling.extra.DurableObject {} export class Counter extends Base ${DO_CTOR}`],
      ["a nested member on a global", "export class Counter extends unknownPkg.extra.DurableObject {}"],
      ["a direct member on a global", "export class Counter extends unknownGlobal.DurableObject {}"],
      ["a member on a call result", "export class Counter extends getBase().DurableObject {}"],
      ["an optional member on a namespace", `${CF_NAMESPACE} export class Counter extends cf?.DurableObject {}`],
      ["a nested member on a Cloudflare namespace", `${CF_NAMESPACE} export class Counter extends cf.extra.DurableObject {}`],
      ["an alias reassigned before the class", `${CF_NAMESPACE} let w: any = cf; w = other; export class Counter extends w.DurableObject {}`],
      ["an alias reassigned after the class", `${CF_NAMESPACE} let w: any = cf; export class Counter extends w.DurableObject {} w = other;`],
      ["a forward reference to a namespace alias", `${CF_NAMESPACE} export class Counter extends w.DurableObject {} const w = cf;`],
    ])("keeps the export unconfirmed for %s", async (_label, source) => {
      const { code, results } = await evaluate(source);
      expect(results).toMatchObject([unconfirmed]);
      expect(code.facts.some((f) => f.kind === "do.class")).toBe(false);
      expect(code.facts).not.toContainEqual(expect.objectContaining(FEATURE_USE));
      expect(code.scope.not_examined).toContainEqual(opaqueExport);
    });

    it.each([
      ["a namespace alias inherited through a local class", `${CF_NAMESPACE} const w = cf; class Base extends w.DurableObject {} export class Counter extends Base ${DO_CTOR}`],
      ["a literal computed member", `${CF_NAMESPACE} export class Counter extends cf["DurableObject"] ${DO_CTOR}`],
      ["a namespace imported after the class", `export class Counter extends cf.DurableObject ${DO_CTOR} ${CF_NAMESPACE}`],
    ])("recognizes the class and its constructor env for %s", async (_label, source) => {
      const { code, results } = await evaluate(source);
      expect(results).toMatchObject([{ status: "not_applicable" }]);
      expect(code.facts).toContainEqual(expect.objectContaining({ kind: "do.class", class_name: "Counter", exported_names: ["Counter"] }));
      expect(code.facts).toContainEqual(expect.objectContaining(FEATURE_USE));
    });

    it("keeps a forward class reference opaque and recognizes a later reference", async () => {
      const { code, results } = await evaluate(
        "export class Forward extends Later {} class Later extends DurableObject {} export class After extends Later {}",
        ["Forward", "After"],
      );
      expect(results).toMatchObject([unconfirmed, { status: "not_applicable" }]);
      expect(code.scope.not_examined).toContainEqual(opaqueExport);
      expect(code.facts.filter((f) => f.kind === "do.class").map((f) => f.class_name).sort()).toEqual(["After", "Later"]);
      expect(code.facts).toContainEqual(expect.objectContaining({ kind: "do.class", class_name: "After", exported_names: ["After"] }));
    });
  });
});

describe("R51-3 classifies long local inheritance chains within the parser budget", () => {
  const length = 8_000;

  function parseChain(name: string, root: string) {
    const classes = Array.from({ length: length - 1 }, (_, i) => {
      const index = i + 1;
      const exported = index === length - 1 ? "export " : "";
      return `${exported}class ${name}${index} extends ${name}${i} {}`;
    });
    return parseSources([{ path: "index.ts", lang: "ts", text: [root, ...classes].join("\n") }], { timeoutMs: 10_000 });
  }

  it("recognizes the final export of a Durable Object chain", async () => {
    const [file] = await parseChain("C", 'import { DurableObject } from "cloudflare:workers"; class C0 extends DurableObject {}');
    expect(file).toMatchObject({ ok: true });
    expect(file!.facts).toContainEqual(expect.objectContaining({ kind: "do.class", class_name: "C7999" }));
    expect(file!.exports?.classBindings).toContainEqual(expect.objectContaining({ local: "C7999" }));
  });

  it("recognizes a plain class chain without producing Durable Object facts", async () => {
    const [file] = await parseChain("P", "class P0 {}");
    expect(file).toMatchObject({ ok: true, exports: { named: [{ exported: "P7999", local: "P7999" }], classBindings: [] } });
    expect(file!.facts.filter((f) => f.kind === "do.class")).toEqual([]);
  });
});
