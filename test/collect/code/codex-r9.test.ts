import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r9" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-9 findings: DO alias init order, D1 disjoint clears, KV container escapes", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr9-code-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFiles(base: string, files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(base, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }
  }

  describe("R9-1 DO alias initialization order", () => {
    const scanDo = async (name: string, files: Record<string, string>) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        ...files,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    it("does not treat var Alias = Actual initialized before Actual is defined as an exported DO class", async () => {
      const outOfOrder = await scanDo("var-before-class", {
        "src/index.ts": [
          'import { DurableObject } from "cloudflare:workers";',
          "var Alias = Actual;",
          "var Actual = class extends DurableObject {};",
          "export { Alias as Counter };",
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });
      const cls1 = ofKind(outOfOrder.facts, "do.class")[0];
      expect(cls1?.exported_names).toBeUndefined();
      expect(cls1?.exported_by).toBeUndefined();
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: outOfOrder.config, code: outOfOrder })).toMatchObject([
        { subject: "durable_objects.bindings[0]", status: "unknown" },
      ]);

      const sameDeclOutOfOrder = await scanDo("same-var-out-of-order", {
        "src/index.ts": [
          'import { DurableObject } from "cloudflare:workers";',
          "var Alias = Actual, Actual = class extends DurableObject {};",
          "export { Alias as Counter };",
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });
      const cls2 = ofKind(sameDeclOutOfOrder.facts, "do.class")[0];
      expect(cls2?.exported_names).toBeUndefined();
      expect(cls2?.exported_by).toBeUndefined();
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: sameDeclOutOfOrder.config, code: sameDeclOutOfOrder })).toMatchObject([
        { subject: "durable_objects.bindings[0]", status: "unknown" },
      ]);

      const importedOutOfOrder = await scanDo("imported-var-out-of-order", {
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/index.ts": [
          'import { Counter as Imported } from "./counter";',
          "var Alias = Mid;",
          "var Mid = Imported;",
          "export { Alias as Counter };",
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });
      const cls3 = ofKind(importedOutOfOrder.facts, "do.class")[0];
      expect(cls3?.exported_names).toBeUndefined();
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: importedOutOfOrder.config, code: importedOutOfOrder })).toMatchObject([
        { subject: "durable_objects.bindings[0]", status: "unknown" },
      ]);
    });

    it("positive controls: in-order var/const DO aliases still resolve Counter as exported", async () => {
      const inOrderLocal = await scanDo("var-in-order", {
        "src/index.ts": [
          'import { DurableObject } from "cloudflare:workers";',
          "var Actual = class extends DurableObject {};",
          "var Alias = Actual;",
          "export { Alias as Counter };",
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });
      expect(ofKind(inOrderLocal.facts, "do.class")[0]?.exported_names).toEqual(["Counter"]);
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: inOrderLocal.config, code: inOrderLocal })).toMatchObject([
        { subject: "default.COUNTER", status: "not_applicable" },
      ]);

      const inOrderImported = await scanDo("imported-const-in-order", {
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/index.ts": [
          'import { Counter as Imported } from "./counter";',
          "const Mid = Imported;",
          "export const Counter = Mid;",
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });
      expect(ofKind(inOrderImported.facts, "do.class")[0]?.exported_names).toEqual(["Counter"]);
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: inOrderImported.config, code: inOrderImported })).toMatchObject([
        { subject: "default.COUNTER", status: "not_applicable" },
      ]);
    });
  });

  describe("R9-2 D1 disjoint-row clears and uncertain clear overlap", () => {
    const scanD1 = async (name: string, code: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, expires_at INTEGER, user TEXT);\n",
        "src/index.ts": code,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    it("keeps mitigations when an intervening helper DELETE provably targets a disjoint key", async () => {
      const disjointLiteral = await scanD1(
        "disjoint-literal",
        [
          "async function evictZero(env: { DB: D1Database }) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = 0").run();',
          "}",
          "export async function claim(env: { DB: D1Database }, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1").first()) return false;',
          "  await evictZero(env);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (1, ?)").bind(user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const factLit = ofKind(disjointLiteral.facts, "d1.check-then-act")[0]!;
      expect(factLit.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(factLit.intervening_clear_unknown).toBeUndefined();
      const mLit = heuristicModel("d1-race-linked");
      mLit.requirements[0]!.input.links = { code: [factLit.key] };
      expect(d1CheckThenAct.evaluate({ ...mLit, code: disjointLiteral })).toEqual([]);

      const disjointArg = await scanD1(
        "disjoint-arg",
        [
          "async function evictSlot(env: { DB: D1Database }, target: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(target).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1").first()) return false;',
          "  await evictSlot(env, 0);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (1, ?)").bind(user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const factArg = ofKind(disjointArg.facts, "d1.check-then-act")[0]!;
      expect(factArg.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(factArg.intervening_clear_unknown).toBeUndefined();
      const mArg = heuristicModel("d1-race-linked");
      mArg.requirements[0]!.input.links = { code: [factArg.key] };
      expect(d1CheckThenAct.evaluate({ ...mArg, code: disjointArg })).toEqual([]);
    });

    it("reports unknown (not fail) when intervening helper clear overlap cannot be proven or ruled out, and fails when overlap is proven", async () => {
      const uncertainRange = await scanD1(
        "uncertain-range",
        [
          "async function sweepExpired(env: { DB: D1Database }, cutoff: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE expires_at < ?").bind(cutoff).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, cutoff: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await sweepExpired(env, cutoff);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const factRange = ofKind(uncertainRange.facts, "d1.check-then-act")[0]!;
      expect(factRange.mitigations).toEqual([]);
      expect(factRange.same_value_columns).toBeUndefined();
      expect(factRange.intervening_clear_unknown).toBe(true);
      const mRange = heuristicModel("d1-race-linked");
      mRange.requirements[0]!.input.links = { code: [factRange.key] };
      expect(d1CheckThenAct.evaluate({ ...mRange, code: uncertainRange })).toMatchObject([{ status: "unknown" }]);

      const uncertainParam = await scanD1(
        "uncertain-param",
        [
          "async function evictSlot(env: { DB: D1Database }, target: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(target).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, otherSlot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await evictSlot(env, otherSlot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const factParam = ofKind(uncertainParam.facts, "d1.check-then-act")[0]!;
      expect(factParam.mitigations).toEqual([]);
      expect(factParam.intervening_clear_unknown).toBe(true);
      const mParam = heuristicModel("d1-race-linked");
      mParam.requirements[0]!.input.links = { code: [factParam.key] };
      expect(d1CheckThenAct.evaluate({ ...mParam, code: uncertainParam })).toMatchObject([{ status: "unknown" }]);

      // Positive control: provably overlapping helper parameter STILL fails!
      const overlapping = await scanD1(
        "overlapping-arg",
        [
          "async function evictSlot(env: { DB: D1Database }, target: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(target).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await evictSlot(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const factOverlap = ofKind(overlapping.facts, "d1.check-then-act")[0]!;
      expect(factOverlap.mitigations).toEqual([]);
      expect(factOverlap.intervening_clear_unknown).toBeUndefined();
      const mOverlap = heuristicModel("d1-race-linked");
      mOverlap.requirements[0]!.input.links = { code: [factOverlap.key] };
      expect(d1CheckThenAct.evaluate({ ...mOverlap, code: overlapping })).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R9-3 KV options stored in containers or conditional aliases", () => {
    const scanKv = async (name: string, indexTs: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
        }),
        "src/index.ts": indexTs,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    it("clears cacheTtl to null when opts escapes into an object property, array, or conditional alias before mutation", async () => {
      const objContainer = await scanKv(
        "wrap-object",
        [
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
          '    const opts = { cacheTtl: Number("600") };',
          "    const wrap = { opts };",
          "    wrap.opts.cacheTtl = 30;",
          '    return new Response(await env.FLAGS.get("kill_switch", opts) ?? "");',
          "  },",
          "};",
        ].join("\n"),
      );
      const readObj = ofKind(objContainer.facts, "kv.flag-read")[0]!;
      expect(readObj.cache_ttl_seconds).toBeNull();
      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: {
          ...base.requirements[0]!.input,
          semantics: { ...base.requirements[0]!.input.semantics, max_propagation_seconds: 120 },
          links: { code: [readObj.key] },
        },
      };
      expect(kvFlagPropagation.evaluate({ ...base, config: objContainer.config, code: objContainer, requirements: [req] })).toMatchObject([
        { status: "unknown" },
      ]);

      const arrayContainer = await scanKv(
        "wrap-array",
        [
          "export default {",
          "  async fetch(req: Request, env: { FLAGS: KVNamespace }) {",
          '    const opts = { cacheTtl: Number("600") };',
          "    const list = [opts];",
          "    list[0]!.cacheTtl = 30;",
          '    const alias = req.headers.get("x") ? opts : { cacheTtl: 30 };',
          "    alias.cacheTtl = 30;",
          '    return new Response(await env.FLAGS.get("kill_switch", opts) ?? "");',
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(arrayContainer.facts, "kv.flag-read")[0]?.cache_ttl_seconds).toBeNull();

      // Linear control: wrapping/mutating strictly AFTER the first read keeps first read's 600s TTL.
      const linearAfter = await scanKv(
        "wrap-after-read",
        [
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
          '    const opts = { cacheTtl: Number("600") };',
          '    const first = await env.FLAGS.get("flag_before", opts);',
          "    const wrap = { opts };",
          "    wrap.opts.cacheTtl = 30;",
          '    const second = await env.FLAGS.get("flag_after", opts);',
          '    return new Response(`${first}:${second}`);',
          "  },",
          "};",
        ].join("\n"),
      );
      const reads = ofKind(linearAfter.facts, "kv.flag-read");
      expect(reads.find((f) => f.key_expr.includes("flag_before"))?.cache_ttl_seconds).toBe(600);
      expect(reads.find((f) => f.key_expr.includes("flag_after"))?.cache_ttl_seconds).toBeNull();
    });
  });
});
