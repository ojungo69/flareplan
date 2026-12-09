import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import type { CodeFact, CodeSnapshot } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { model } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T15:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r48" });
const FLAG_CONFIG = { kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }] };
const DO_CONFIG = {
  durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
  exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
};
const DO_IMPORT = 'import { DurableObject } from "cloudflare:workers";';
const STATIC_REFRESH = "cache.value = value; cache.expires = Date.now() + 120_000;";
const EMPTY_WORKER = 'export default { fetch() { return new Response("ok"); } };';
const TYPE_IMPORT = 'import { type FlagType } from "./flags";';

type FlagRead = Extract<CodeFact, { kind: "kv.flag-read" }>;

function cachedFlagWorker(store: string, helper = "") {
  return `
    ${helper}
    const cache = { expires: 0, value: "off" };
    export default {
      async fetch(req: Request, env: { FLAGS: KVNamespace }) {
        if (Date.now() < cache.expires) return new Response(cache.value);
        const value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
        ${store}
        return new Response(value);
      },
    };
  `;
}

function flagResults(code: CodeSnapshot, fact: FlagRead, max: number) {
  const base = heuristicModel("flag-short");
  const requirement = base.requirements[0]!;
  return kvFlagPropagation.evaluate({
    ...base,
    config: code.config,
    code,
    requirements: [{
      ...requirement,
      input: { ...requirement.input, semantics: { max_propagation_seconds: max }, links: { code: [fact.key] } },
    }],
  }).map((r) => r.status);
}

describe("Codex round-48 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr48-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeProject(config: object, files: Record<string, string>) {
    await Promise.all(Object.entries({
      "wrangler.jsonc": JSON.stringify({ name: "codex-r48", main: "index.ts", ...config }),
      ...files,
    }).map(async ([file, contents]) => {
      const target = join(dir, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents);
    }));
  }

  async function snapshot(config: object, files: Record<string, string>) {
    await writeProject(config, files);
    return buildCodeSnapshot(dir, SETTINGS, NOW);
  }

  describe("R48-1 follows reachable flag values into the cache", () => {
    const pick = 'function pick(v, use) { return use ? v : "off"; }';

    async function expectCache(store: string, bound: number | undefined, helper = "") {
      const source = cachedFlagWorker(`${store} cache.expires = Date.now() + 120_000;`, helper);
      const code = await snapshot(FLAG_CONFIG, { "index.ts": source });
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(fact.cache_ttl_seconds).toBe(30);
      expect(fact.cache_ms_max_ms).toBe(bound);
      expect(flagResults(code, fact, 45)).toEqual([bound === undefined ? "unknown" : "fail"]);
    }

    it.each([
      ["a false conditional arm", 'const enabled = false; cache.value = enabled ? value : "off";'],
      ["an unreachable alternative", 'const enabled = true; cache.value = enabled ? "off" : value;'],
      ["a short-circuited and", "cache.value = false && value;"],
      ["a short-circuited or", "cache.value = true || value;"],
      ["a non-nullish string", 'cache.value = "off" ?? value;'],
      ["a non-nullish zero", "cache.value = 0 ?? value;"],
      ["an intermediate variable", 'const enabled = false; const picked = enabled ? value : "off"; cache.value = picked;'],
      ["a type assertion in the dead arm", 'const enabled = false; cache.value = enabled ? (value as string) : "off";'],
      ["a dead assignment to a local", 'let out = "off"; if (false) { out = value; } cache.value = out;'],
      ["a cache write from a dead local", "if (false) { const picked = value; cache.value = picked; }"],
      ["a dead Object.assign call", "if (false) { Object.assign(cache, { value }); }"],
    ])("leaves the cache bound unknown for %s", async (_label, store) => {
      await expectCache(store, undefined);
    });

    it("leaves the bound unknown when a helper discards the flag", async () => {
      await expectCache("cache.value = pick(value, false);", undefined, pick);
    });

    it.each([
      ["a true conditional arm", 'const enabled = true; cache.value = enabled ? value : "off";'],
      ["a dynamic condition", 'cache.value = req.url.endsWith("/a") ? value : "off";'],
    ])("keeps the app cache bound for %s", async (_label, store) => {
      await expectCache(store, 120_000);
    });

    it("keeps the bound when one of two helper calls returns the flag", async () => {
      await expectCache("pick(value, false); cache.value = pick(value, true);", 120_000, pick);
    });
  });

  describe("R48-2 requires confirmed reachability for a cache delay failure", () => {
    const cached = `export type FlagType = string;\n${cachedFlagWorker(STATIC_REFRESH)}`;
    const uncached = `
      export type FlagType = string;
      export async function readFlag(env: { FLAGS: KVNamespace }) {
        return env.FLAGS.get("kill_switch");
      }
    `;

    it.each([
      { label: "a 45-second limit with an app cache", flags: cached, limit: 45, ttl: 30, app: 120_000 },
      { label: "a 10-second limit with an explicit KV TTL", flags: cached, limit: 10, ttl: 30, app: 120_000 },
      { label: "a 10-second limit with the default KV TTL", flags: uncached, limit: 10, ttl: undefined, app: undefined },
    ])("keeps $label unknown when the only import may be erased", async ({ flags, limit, ttl, app }) => {
      const code = await snapshot({ ...FLAG_CONFIG, main: "src/index.ts" }, {
        "src/index.ts": `${TYPE_IMPORT}\n${EMPTY_WORKER}`,
        "src/flags.ts": flags,
        "tsconfig.json": "{ not valid json",
      });
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(factReachability(code, fact).usedByEnvs).toEqual([]);
      expect(fact.cache_ttl_seconds).toBe(ttl);
      expect(fact.cache_ms_max_ms).toBe(app);
      expect(flagResults(code, fact, limit)).toEqual(["unknown"]);
    });

    it.each([
      { label: "an explicit TTL and app cache", flags: cached, limit: 45 },
      { label: "the default TTL", flags: uncached, limit: 10 },
    ])("reports a cache delay failure for $label when the compiler preserves the import", async ({ flags, limit }) => {
      const code = await snapshot({ ...FLAG_CONFIG, main: "src/index.ts" }, {
        "src/index.ts": `${TYPE_IMPORT}\n${EMPTY_WORKER}`,
        "src/flags.ts": flags,
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
      });
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(factReachability(code, fact).usedByEnvs).toEqual([0]);
      expect(flagResults(code, fact, limit)).toEqual(["fail"]);
    });

    it("uses the static application cache for a legacy fact with no config", async () => {
      const code = await snapshot(FLAG_CONFIG, { "index.ts": cached });
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(fact.used_by_envs).toBeUndefined();
      expect(factReachability(code, fact)).toMatchObject({ usedBy: ["index.ts"], usedByEnvs: [0] });
      expect(fact.cache_ms_max_ms).toBe(120_000);
      expect(flagResults({ ...code, entry_reachability: undefined, config: null, facts: [fact] }, fact, 45)).toEqual(["fail"]);
    });

    it("keeps entry-based reachability unknown when it names no configured main", async () => {
      const code = await snapshot(FLAG_CONFIG, { "index.ts": cached });
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(factReachability(code, fact).usedByEnvs).toEqual([0]);
      for (const used_by of [[], ["other.ts"]]) {
        const read = { ...fact, used_by };
        expect(flagResults({ ...code, entry_reachability: undefined, facts: [read] }, read, 45)).toEqual(["unknown"]);
        expect(flagResults({ ...code, facts: [read] }, read, 45)).toEqual(["unknown"]);
      }
    });
  });

  describe("R48-3 treats reassigned exports as opaque", () => {
    const replacement = "declare const cond: boolean; const CounterV2 = class {};";
    const reassign = "if (cond) Counter = CounterV2;";
    const directClass = `${DO_IMPORT} ${replacement} export class Counter extends DurableObject {} ${reassign}`;

    it.each([
      { label: "a directly exported class", main: directClass },
      { label: "a class exported by name", main: `${DO_IMPORT} ${replacement} class Counter extends DurableObject {} ${reassign} export { Counter };` },
      {
        label: "a named default class re-exported as Counter",
        main: 'export { default as Counter } from "./counter";',
        files: { "counter.ts": `${DO_IMPORT} ${replacement} export default class Counter extends DurableObject {} ${reassign}` },
      },
      { label: "a directly exported function", main: `${replacement} export function Counter() {} if (cond) Counter = CounterV2 as any;` },
      { label: "a function exported by name", main: `${replacement} function Counter() {} if (cond) Counter = CounterV2 as any; export { Counter };` },
      {
        label: "a named re-export from another module",
        main: 'export { Counter } from "./counter";',
        files: { "counter.ts": directClass },
      },
    ])("reports an unconfirmed export for $label", async ({ main, files }) => {
      const code = await snapshot(DO_CONFIG, { "index.ts": main, ...files });
      expect(code.scope.not_examined).toContainEqual({ item: "index.ts: durable_objects.bindings[0] (opaque export)", reason: "other" });
      const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: code.config, code });
      expect(results).toMatchObject([{ status: "unknown", actions: [{ why: { template: "do_class_export_unconfirmed" } }] }]);
    });

    it.each([
      "export class Counter {}",
      "export function Counter() {}",
      "const Alias = Counter; function Counter() {} export { Alias as Counter };",
    ])("recognizes an unchanged non-DO export in %s", async (source) => {
      const code = await snapshot(DO_CONFIG, { "index.ts": source });
      expect(code.scope.not_examined).toEqual([]);
      const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: code.config, code });
      expect(results).toMatchObject([{ status: "unknown", actions: [{ why: { template: "do_class_undeclared" } }] }]);
    });

    it("recognizes an unchanged Durable Object export", async () => {
      const code = await snapshot(DO_CONFIG, { "index.ts": `${DO_IMPORT} export class Counter extends DurableObject {}` });
      const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: code.config, code });
      expect(results).toMatchObject([{ status: "not_applicable" }]);
    });
  });

  describe("R48-4 points binding evidence to the declaring scope", () => {
    const kv = [{ binding: "KV", id: "00000000000000000000000000000002" }];
    const topKv = [{ binding: "TOP_KV", id: "00000000000000000000000000000003" }];
    const runtimeImport = 'import "./flags";';

    function expectEvidence(code: CodeSnapshot, subject: string, path: string) {
      const results = bindingDeclaredVsUsed.evaluate(model({
        config: code.config, code, settings: SETTINGS, account: null, inheritance: loadInheritanceTable(),
      }));
      expect(results.filter((r) => r.subject === subject)).toMatchObject([{
        status: "pass",
        evidence: expect.arrayContaining([{ type: "config", file: "wrangler.jsonc", path }]),
      }]);
    }

    it.each([
      { label: "a possible use", envName: "staging", source: TYPE_IMPORT, path: "env.staging.kv_namespaces", used: [], possible: [1] },
      { label: "a definite use", envName: "staging", source: runtimeImport, path: "env.staging.kv_namespaces", used: [1], possible: undefined },
      { label: "an unused binding", envName: "staging", source: "", path: "env.staging.kv_namespaces", used: undefined, possible: undefined },
      { label: "a use in a hyphenated environment", envName: "eu-west", source: runtimeImport, path: 'env["eu-west"].kv_namespaces', used: [1], possible: undefined },
    ])("points to the named KV declaration for $label", async ({ envName, source, path, used, possible }) => {
      const code = await snapshot({
        kv_namespaces: topKv,
        env: { [envName]: { main: "staging.ts", kv_namespaces: kv } },
      }, {
        "index.ts": EMPTY_WORKER,
        "staging.ts": `${source}\n${EMPTY_WORKER}`,
        "flags.ts": 'export type FlagType = string; export function read(env: { KV: KVNamespace }) { return env.KV.get("flag"); }',
      });
      const use = code.facts.filter((f) => f.kind === "env.use").find((f) => f.binding === "KV");
      if (used === undefined) expect(use).toBeUndefined();
      else {
        expect(factReachability(code, use!).usedByEnvs).toEqual(used);
        expect(factReachability(code, use!).possibleUsedByEnvs).toEqual(possible);
      }
      expectEvidence(code, `${envName}.KV`, path);
    });

    it("points to the named declaration when there are no top-level KV bindings", async () => {
      const code = await snapshot({ env: { staging: { kv_namespaces: kv } } }, { "index.ts": EMPTY_WORKER });
      expectEvidence(code, "staging.KV", "env.staging.kv_namespaces");
    });

    it("distinguishes inherited assets from an environment override", async () => {
      const code = await snapshot({
        assets: { binding: "ASSETS", directory: "./public" },
        env: { staging: {}, prod: { assets: { binding: "ASSETS", directory: "./production" } } },
      }, { "index.ts": EMPTY_WORKER });
      const [, staging, prod] = code.config!.environments;
      expect(staging?.inherited_binding_keys).toEqual(["assets"]);
      expect(prod?.inherited_binding_keys ?? []).not.toContain("assets");
      expectEvidence(code, "staging.ASSETS", "assets");
      expectEvidence(code, "prod.ASSETS", "env.prod.assets");
    });

    it("points a top-level-only binding at the root from a named environment", async () => {
      const code = await snapshot({ wasm_modules: { WASM: "./module.wasm" }, env: { staging: {} } }, { "index.ts": EMPTY_WORKER });
      expect(code.config!.environments[1]?.inherited_binding_keys).toEqual(["wasm_modules"]);
      expectEvidence(code, "staging.WASM", "wasm_modules");
    });
  });

  describe("R48-5 resolves large named export lists", () => {
    it.each([false, true])("scans 4,500 exports in under five seconds with a DO class present: %s", async (withDo) => {
      const exports = Array.from({ length: 4_500 }, (_, i) => `export const v${i} = ${i};`);
      if (withDo) exports.push(DO_IMPORT, "export class Counter extends DurableObject {}");
      await writeProject(withDo ? DO_CONFIG : {}, { "index.ts": exports.join("\n") });
      const start = performance.now();
      const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
      const elapsed = performance.now() - start;
      expect(code.scope.examined).toContain("index.ts");
      expect(code.scope.not_examined.filter((entry) => entry.item === "index.ts")).toEqual([]);
      const classes = code.facts.filter((f) => f.kind === "do.class");
      if (withDo) expect(classes).toMatchObject([{ class_name: "Counter", exported_by: { "index.ts": ["Counter"] } }]);
      else expect(classes).toEqual([]);
      expect(elapsed).toBeLessThan(5_000);
    }, 10_000);
  });
});
