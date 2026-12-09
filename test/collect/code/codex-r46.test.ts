import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T13:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r46" });

describe("Codex round-46 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr46-code-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function snapshot(config: object, main: string, files: Record<string, string> = {}) {
    await Promise.all(Object.entries({
      "wrangler.jsonc": JSON.stringify({ name: "codex-r46", main: "index.ts", ...config }),
      "index.ts": main,
      ...files,
    }).map(([file, contents]) => writeFile(join(dir, file), contents)));
    return buildCodeSnapshot(dir, SETTINGS, NOW);
  }

  const cacheWithAge = 'let cache = { at: 0, value: "off" };';
  const cacheWithExpiry = 'const cache = { expires: 0, value: "off", hits: 0 };';

  async function expectBound(
    declarations: string,
    guard: string,
    refresh: string,
    bound: number | undefined,
    status: "fail" | "unknown",
    files?: Record<string, string>,
  ) {
    const code = await snapshot(
      { kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }] },
      `
        ${declarations}
        export default {
          async fetch(_req: Request, env: { FLAGS: KVNamespace }) {
            if (${guard}) return new Response(cache.value);
            const value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
            ${refresh}
            return new Response(value);
          },
        };
      `,
      files,
    );
    const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
    expect(fact.cache_ttl_seconds).toBe(30);
    expect(fact.cache_ms_max_ms).toBe(bound);
    const base = heuristicModel("flag-short");
    const req = base.requirements[0]!;
    const results = kvFlagPropagation.evaluate({
      ...base,
      config: code.config,
      code,
      requirements: [{
        ...req,
        input: { ...req.input, semantics: { max_propagation_seconds: 45 }, links: { code: [fact.key] } },
      }],
    });
    expect(results.map((r) => r.status)).toEqual([status]);
  }

  describe("R46-1 requires the age field to hold the same clock", () => {
    const guard = "cache && Date.now() - cache.at < 120_000";

    it.each([
      ["an unwritten timestamp", ""],
      ["rounded seconds", "cache.at = Math.floor(Date.now() / 1000);"],
      ["fractional seconds", "cache.at = Date.now() / 1000;"],
      ["a constant", "cache.at = 12345;"],
      ["a different clock", "cache.at = performance.now();"],
      ["a shifted clock", "cache.at = Date.now() + 1000;"],
    ])("leaves the bound unknown for %s", async (_label, write) => {
      await expectBound(cacheWithAge, guard, `cache.value = value; ${write}`, undefined, "unknown");
    });

    it("leaves the age bound unknown after a whole-cache reset", async () => {
      await expectBound(cacheWithAge, guard, "cache = { at: Date.now(), value }; cache = null;", undefined, "unknown");
    });

    it.each(["Date.now()", "+new Date()", "new Date().getTime()"])("accepts %s as a millisecond timestamp", async (clock) => {
      await expectBound(cacheWithAge, guard, `cache.value = value; cache.at = ${clock};`, 120_000, "fail");
    });

    it("resolves the timestamp passed to a same-file helper", async () => {
      await expectBound(
        `${cacheWithAge} function storeAt(entry, ts) { entry.at = ts; }`,
        guard,
        "cache.value = value; storeAt(cache, Date.now());",
        120_000,
        "fail",
      );
    });

    it("resolves the timestamp set through a method receiver", async () => {
      await expectBound(
        'const cache = { at: 0, value: "off", update(v) { this.value = v; this.at = Date.now(); } };',
        guard,
        "cache.update(value);",
        120_000,
        "fail",
      );
    });
  });

  describe("R46-2 accounts for writes and escapes on the refresh path", () => {
    const expiryGuard = "Date.now() < cache.expires";
    const ageGuard = "Date.now() - cache.at < 120_000";
    const refreshExpiry = "cache.value = value; cache.expires = Date.now() + 120_000;";
    const refreshAge = "cache.value = value; cache.at = Date.now();";

    it.each([
      ["a direct helper write", "function invalidate(entry) { entry.expires = 0; }", "invalidate(cache);"],
      ["an async helper write", "async function invalidate(entry) { entry.expires = 0; }", "await invalidate(cache);"],
      ["a helper alias write", "function invalidate(entry) { const alias = entry; alias.expires = 0; }", "invalidate(cache);"],
      ["a destructured parameter", "function invalidate({ entry }) { entry.expires = 0; }", "invalidate({ entry: cache });"],
      ["a later rest argument", "function invalidate(...args) { args[1].expires = 0; }", "invalidate(null, cache);"],
      ["a destructuring assignment", "function invalidate(entry) { [entry.expires] = [0]; }", "invalidate(cache);"],
      ["a helper builtin write", "function invalidate(entry) { Object.assign(entry, { expires: 0 }); }", "invalidate(cache);"],
    ])("leaves the expiry unknown after %s", async (_label, helper, call) => {
      await expectBound(`${cacheWithExpiry} ${helper}`, expiryGuard, `${refreshExpiry} ${call}`, undefined, "unknown");
    });

    it("accounts for a method clearing its receiver's expiry", async () => {
      await expectBound(
        'const cache = { expires: 0, value: "off", clear() { this.expires = 0; } };',
        expiryGuard,
        `${refreshExpiry} cache.clear();`,
        undefined,
        "unknown",
      );
    });

    it("leaves the expiry unknown when an imported call receives the cache", async () => {
      await expectBound(
        `import { externalInvalidate } from "./external"; ${cacheWithExpiry}`,
        expiryGuard,
        `${refreshExpiry} externalInvalidate(cache);`,
        undefined,
        "unknown",
        { "external.ts": "export function externalInvalidate(entry) { entry.expires = 0; }" },
      );
    });

    it("leaves the age bound unknown after a helper overwrites a valid timestamp", async () => {
      await expectBound(
        `${cacheWithAge} function invalidateAt(entry) { entry.at = 0; }`,
        ageGuard,
        `${refreshAge} invalidateAt(cache);`,
        undefined,
        "unknown",
      );
    });

    it.each([
      ["a self-spread that overwrites the timestamp", "cache = { ...cache, at: 0 };"],
      ["a spread from a different object", 'const other = { at: 0, value: "off" }; cache = { ...other, value };'],
    ])("leaves the age bound unknown after %s", async (_label, replacement) => {
      await expectBound(cacheWithAge, ageGuard, `cache = { at: Date.now(), value }; ${replacement}`, undefined, "unknown");
    });

    it("retains the expiry bound when a self-spread updates a sibling", async () => {
      await expectBound(
        'let cache = { expires: 0, value: "off", hits: 0 };',
        expiryGuard,
        "cache = { value, expires: Date.now() + 120_000, hits: 0 }; cache = { ...cache, hits: 1 };",
        120_000,
        "fail",
      );
    });

    it.each([
      ["a read-only helper", "function read(entry) { return entry.value; }", "read(cache);"],
      ["a helper that updates a sibling", "function bump(entry) { entry.hits += 1; }", "bump(cache);"],
      ["an external call with the expiry value", "", "externalLog(cache.expires);"],
    ])("retains the expiry bound after %s", async (_label, helper, call) => {
      await expectBound(`${cacheWithExpiry} ${helper}`, expiryGuard, `${refreshExpiry} ${call}`, 120_000, "fail");
    });

    it("retains the age bound when an external call receives only the timestamp", async () => {
      await expectBound(cacheWithAge, ageGuard, `${refreshAge} externalLog(cache.at);`, 120_000, "fail");
    });

    it("resolves a whole-cache replacement and its clock argument in a helper", async () => {
      await expectBound(
        'let cache = { expires: 0, value: "off" }; function store(v, now) { cache = { value: v, expires: now + 120_000 }; }',
        expiryGuard,
        "store(value, Date.now());",
        120_000,
        "fail",
      );
    });

    it("does not infer an expiry bound from a write in another function", async () => {
      await expectBound(
        `${cacheWithExpiry} export function resetExpiry() { cache.expires = Date.now() + 120_000; }`,
        expiryGuard,
        "cache.value = value;",
        undefined,
        "unknown",
      );
    });
  });

  describe("R46-4 gives Durable Object export actions a resolvable completion condition", () => {
    const dynamic = "function makeCounter() { return class {}; } export const Counter = makeCounter();";

    async function evaluate(main: string, classes = ["Counter"], files?: Record<string, string>) {
      const code = await snapshot({
        durable_objects: { bindings: classes.map((name) => ({ name: name.toUpperCase(), class_name: name })) },
        exports: Object.fromEntries(classes.map((name) => [name, { type: "durable-object", state: "created", storage: "sqlite" }])),
      }, main, files);
      return doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: code.config, code });
    }

    it("asks for a static declaration or explicit re-export when the export is dynamic", async () => {
      const [result] = await evaluate(dynamic);
      expect(result).toMatchObject({
        status: "unknown",
        message: expect.stringMatching(/dynamic or non-static expression/),
        actions: [{
          why: { template: "do_class_export_unconfirmed" },
          do: { argv: ["flareplan", "check"] },
          done_when: expect.stringMatching(/static class declaration or explicit re-export/),
        }],
      });
      expect(result!.message).not.toMatch(/skipped|not examined/);
      expect(result!.actions[0]!.done_when).not.toMatch(/skipped|inspect/);
    });

    it("asks for a single unambiguous export when star exports conflict", async () => {
      const counter = 'import { DurableObject } from "cloudflare:workers"; export class Counter extends DurableObject {}';
      const [result] = await evaluate('export * from "./a"; export * from "./b";', ["Counter"], {
        "a.ts": counter,
        "b.ts": counter,
      });
      expect(result).toMatchObject({
        status: "unknown",
        message: expect.stringMatching(/ambiguously/),
        actions: [{
          why: { template: "do_class_export_unconfirmed" },
          do: { argv: ["flareplan", "check"] },
          done_when: expect.stringMatching(/unambiguous Durable Object class declaration or explicit re-export/),
        }],
      });
    });

    it("asks to inspect skipped imports when a re-export could not be resolved", async () => {
      const [result] = await evaluate('export { Counter } from "unscanned-do-pkg";');
      expect(result).toMatchObject({
        status: "unknown",
        actions: [{
          why: { template: "do_class_export_unconfirmed" },
          do: { argv: ["flareplan", "inspect"] },
          done_when: expect.stringMatching(/skipped files or imports/),
        }],
      });
    });

    it("reports a missing class separately from a dynamic export in the same file", async () => {
      const results = await evaluate(dynamic, ["Counter", "Missing"]);
      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({
        status: "unknown",
        subject: "durable_objects.bindings[0]",
        actions: [{ why: { template: "do_class_export_unconfirmed" }, do: { argv: ["flareplan", "check"] } }],
      });
      expect(results[1]).toMatchObject({
        status: "unknown",
        message: expect.stringMatching(/Missing .*does not export a Durable Object class with that name/),
        actions: [{ why: { template: "do_class_undeclared" }, do: { argv: ["flareplan", "check"] } }],
      });
    });
  });
});
