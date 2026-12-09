import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r8" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-8 findings: D1 helpers, DO export* binding identity, D1 numeric types, KV env scope & option mutations", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr8-code-"));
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

  describe("R8-1 D1 helper clears between SELECT and INSERT", () => {
    const scanD1 = async (name: string, code: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE, user TEXT);\n",
        "src/index.ts": code,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    it("clears mitigations and same_value_columns when a local helper DELETEs between SELECT and INSERT OR IGNORE", async () => {
      const snap = await scanD1(
        "direct-helper",
        [
          "async function evict(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await evict(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const [fact] = ofKind(snap.facts, "d1.check-then-act");
      expect(fact).toMatchObject({ mitigations: [] });
      expect(fact?.same_value_columns).toBeUndefined();

      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact!.key] };
      expect(d1CheckThenAct.evaluate({ ...m, code: snap })).toMatchObject([{ status: "fail" }]);
    });

    it("tracks transitive and nested helpers, plus uncertain call order (unawaited, callback, enclosing loop)", async () => {
      const transitive = await scanD1(
        "transitive-helper",
        [
          "async function evict(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "async function cleanup(env: { DB: D1Database }, slot: string) {",
          "  await evict(env, slot);",
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await cleanup(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(transitive.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);

      const nested = await scanD1(
        "nested-helper",
        [
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          '  const wipe = env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot);',
          "  async function evict() { await wipe.run(); }",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await evict();",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(nested.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);

      const unawaited = await scanD1(
        "unawaited-before-select",
        [
          "async function evict(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          "  const pending = evict(env, slot);",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) { await pending; return false; }',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  await pending;",
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(unawaited.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);

      const callback = await scanD1(
        "callback-escape",
        [
          "async function evict(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "declare function runTask(cb: typeof evict): Promise<void>;",
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await runTask(evict);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(callback.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);

      const looped = await scanD1(
        "enclosing-loop",
        [
          "async function evict(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slots: string[], user: string) {",
          "  for (const slot of slots) {",
          '    if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) continue;',
          '    const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "    await evict(env, slot);",
          "    if (r.meta.changes === 1) return true;",
          "  }",
          "  return false;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(looped.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);
    });

    it("positive controls: awaited helper strictly before SELECT and unrelated sibling DELETE preserve mitigations", async () => {
      const beforeSelect = await scanD1(
        "awaited-before-select",
        [
          "async function evict(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          "  await evict(env, slot);",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(beforeSelect.facts, "d1.check-then-act")[0]?.mitigations).toContain("checks_changes");
      expect(ofKind(beforeSelect.facts, "d1.check-then-act")[0]?.mitigations).toContain("on_conflict");

      const sibling = await scanD1(
        "unrelated-sibling",
        [
          "export async function deleteBooking(env: { DB: D1Database }, slot: string) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(ofKind(sibling.facts, "d1.check-then-act")[0]?.mitigations).toContain("checks_changes");
      expect(ofKind(sibling.facts, "d1.check-then-act")[0]?.mitigations).toContain("on_conflict");
    });
  });

  describe("R8-2 export * binding identity vs DO value origin", () => {
    it("marks export const C = Counter from two star-exported modules as ambiguous, and preserves true ES re-export agreement", async () => {
      const conflictConst = join(dir, "conflict-const");
      await writeFiles(conflictConst, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-star-const",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "C" }] },
          exports: { C: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/a.ts": 'import { Counter } from "./counter";\nexport const C = Counter;\n',
        "src/b.ts": 'import { Counter } from "./counter";\nexport const C = Counter;\n',
        "src/index.ts": 'export * from "./a";\nexport * from "./b";\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snap1 = await buildCodeSnapshot(conflictConst, SETTINGS, NOW);
      const cls1 = ofKind(snap1.facts, "do.class").find((c) => c.class_name === "Counter");
      expect(cls1?.exported_names).toBeUndefined();
      expect(cls1?.exported_by).toBeUndefined();
      expect(snap1.scope.not_examined).toContainEqual({ item: "src/index.ts: durable_objects.bindings[0] (ambiguous export)", reason: "other" });
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap1.config, code: snap1 })).toMatchObject([
        { subject: "durable_objects.bindings[0]", status: "unknown" },
      ]);

      const mixed = join(dir, "mixed-binding");
      await writeFiles(mixed, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-star-mixed",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "C" }] },
          exports: { C: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/a.ts": 'export { Counter as C } from "./counter";\n',
        "src/b.ts": 'import { Counter } from "./counter";\nexport const C = Counter;\n',
        "src/index.ts": 'export * from "./a";\nexport * from "./b";\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snap2 = await buildCodeSnapshot(mixed, SETTINGS, NOW);
      const cls2 = ofKind(snap2.facts, "do.class").find((c) => c.class_name === "Counter");
      expect(cls2?.exported_names).toBeUndefined();
      expect(snap2.scope.not_examined).toContainEqual({ item: "src/index.ts: durable_objects.bindings[0] (ambiguous export)", reason: "other" });
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap2.config, code: snap2 })).toMatchObject([
        { subject: "durable_objects.bindings[0]", status: "unknown" },
      ]);

      // Positive control 1: two `export *` branches transparently re-exporting the exact same ES binding still resolve.
      const sameBinding = join(dir, "same-es-binding");
      await writeFiles(sameBinding, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-star-same",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "C" }] },
          exports: { C: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/a.ts": 'import { Counter } from "./counter";\nexport { Counter as C };\n',
        "src/b.ts": 'export { Counter as C } from "./counter";\n',
        "src/index.ts": 'export * from "./a";\nexport * from "./b";\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snap3 = await buildCodeSnapshot(sameBinding, SETTINGS, NOW);
      const cls3 = ofKind(snap3.facts, "do.class").find((c) => c.class_name === "Counter");
      expect(cls3?.exported_names).toEqual(["C"]);
      expect(cls3?.exported_by?.["src/index.ts"]).toEqual(["C"]);
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap3.config, code: snap3 })).toMatchObject([
        { subject: "default.COUNTER", status: "not_applicable" },
      ]);

      // Positive control 2: unambiguous single `export * from "./a"` where a.ts uses `export const C = Counter` still resolves.
      const singleConst = join(dir, "single-star-const");
      await writeFiles(singleConst, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-star-single-const",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "C" }] },
          exports: { C: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/a.ts": 'import { Counter } from "./counter";\nexport const C = Counter;\n',
        "src/index.ts": 'export * from "./a";\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snap4 = await buildCodeSnapshot(singleConst, SETTINGS, NOW);
      const cls4 = ofKind(snap4.facts, "do.class").find((c) => c.class_name === "Counter");
      expect(cls4?.exported_names).toEqual(["C"]);
      expect(doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap4.config, code: snap4 })).toMatchObject([
        { subject: "default.COUNTER", status: "not_applicable" },
      ]);
    });
  });

  describe("R8-3 D1 numeric literal integer vs real distinction", () => {
    it("does not equate SQL integer 1 with SQL real 1.0 when column affinity is unknown or TEXT", async () => {
      const scanPair = async (name: string, selectCall: string, insertCall: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
          }),
          "migrations/0001_init.sql": "CREATE TABLE bookings (id TEXT NOT NULL UNIQUE, user TEXT);\n",
          "src/index.ts": [
            "export async function claim(env: { DB: D1Database }, user: string) {",
            `  if (${selectCall}) return false;`,
            `  ${insertCall}`,
            "  return true;",
            "}",
          ].join("\n"),
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        return ofKind(snap.facts, "d1.check-then-act")[0]!;
      };

      const case1 = await scanPair(
        "int-vs-real-sql",
        'await env.DB.prepare("SELECT 1 FROM bookings WHERE id = 1").first()',
        'await env.DB.prepare("INSERT INTO bookings (id, user) VALUES (1.0, ?)").bind(user).run();',
      );
      expect(case1.same_value_columns).toBeUndefined();
      expect(case1.mitigations).toEqual([]);

      const case2 = await scanPair(
        "real-sql-vs-js-int",
        'await env.DB.prepare("SELECT 1 FROM bookings WHERE id = 1.0").first()',
        'await env.DB.prepare("INSERT INTO bookings (id, user) VALUES (?, ?)").bind(1, user).run();',
      );
      expect(case2.same_value_columns).toBeUndefined();
      expect(case2.mitigations).toEqual([]);

      const case3 = await scanPair(
        "js-int-vs-real-sql",
        'await env.DB.prepare("SELECT 1 FROM bookings WHERE id = ?").bind(1).first()',
        'await env.DB.prepare("INSERT INTO bookings (id, user) VALUES (1.0, ?)").bind(user).run();',
      );
      expect(case3.same_value_columns).toBeUndefined();
      expect(case3.mitigations).toEqual([]);

      // Positive controls: matching SQL integer / JS number and matching SQL real literal still pair.
      const posInt = await scanPair(
        "pos-int",
        'await env.DB.prepare("SELECT 1 FROM bookings WHERE id = 1").first()',
        'await env.DB.prepare("INSERT INTO bookings (id, user) VALUES (?, ?)").bind(1, user).run();',
      );
      expect(posInt.same_value_columns).toEqual(["id"]);
      expect(posInt.mitigations).toEqual(["unique_constraint"]);

      const posReal = await scanPair(
        "pos-real",
        'await env.DB.prepare("SELECT 1 FROM bookings WHERE id = 1.0").first()',
        'await env.DB.prepare("INSERT INTO bookings (id, user) VALUES (1.0, ?)").bind(user).run();',
      );
      expect(posReal.same_value_columns).toEqual(["id"]);
      expect(posReal.mitigations).toEqual(["unique_constraint"]);
    });
  });

  describe("R8-4 per-environment used_by for kv.flag-read", () => {
    it("evaluates kv.flag-propagation only against environments whose main reaches the kv.flag-read", async () => {
      const sub = join(dir, "kv-env-scope");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "kv-env-scope",
          main: "src/prod.ts",
          vars: { TTL: "180" },
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          env: {
            staging: {
              main: "src/staging.ts",
              vars: { TTL: "30" },
              kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000002" }],
            },
          },
        }),
        "src/prod.ts": 'export default { fetch() { return new Response("ok"); } };\n',
        "src/staging.ts": [
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace; TTL: string }) {",
          '    const v = await env.FLAGS.get("kill_switch", { cacheTtl: Number(env.TTL) });',
          '    return new Response(v ?? "");',
          "  },",
          "};",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const stagingRead = ofKind(snap.facts, "kv.flag-read").find((f) => f.loc.file === "src/staging.ts");
      expect(factReachability(snap, stagingRead!).usedBy).toEqual(["src/staging.ts"]);

      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: {
          ...base.requirements[0]!.input,
          semantics: { ...base.requirements[0]!.input.semantics, max_propagation_seconds: 90 },
          links: { code: [stagingRead!.key] },
        },
      };
      const results = kvFlagPropagation.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
      expect(results).toHaveLength(1);
      expect(results[0]!.status).toBe("unknown");

      // Negative control: read reachable from prod (TTL=180) DOES fail against max_propagation_seconds: 90.
      const subProd = join(dir, "kv-env-scope-prod");
      await writeFiles(subProd, {
        "wrangler.jsonc": JSON.stringify({
          name: "kv-env-scope-prod",
          main: "src/prod.ts",
          vars: { TTL: "180" },
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          env: {
            staging: {
              main: "src/staging.ts",
              vars: { TTL: "30" },
              kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000002" }],
            },
          },
        }),
        "src/prod.ts": [
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace; TTL: string }) {",
          '    const v = await env.FLAGS.get("kill_switch", { cacheTtl: Number(env.TTL) });',
          '    return new Response(v ?? "");',
          "  },",
          "};",
        ].join("\n"),
        "src/staging.ts": 'export default { fetch() { return new Response("ok"); } };\n',
      });
      const snapProd = await buildCodeSnapshot(subProd, SETTINGS, NOW);
      const prodRead = ofKind(snapProd.facts, "kv.flag-read").find((f) => f.loc.file === "src/prod.ts");
      expect(factReachability(snapProd, prodRead!).usedBy).toEqual(["src/prod.ts"]);
      const reqProd = {
        ...base.requirements[0]!,
        input: {
          ...base.requirements[0]!.input,
          semantics: { ...base.requirements[0]!.input.semantics, max_propagation_seconds: 90 },
          links: { code: [prodRead!.key] },
        },
      };
      const resultsProd = kvFlagPropagation.evaluate({ ...base, config: snapProd.config, code: snapProd, requirements: [reqProd] });
      expect(resultsProd[0]!.status).toBe("fail");
    });
  });

  describe("R8-5 order-sensitive KV option object mutation", () => {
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

    it("keeps cacheTtl on linear reads before later property mutations and rejects reads after or inside loops/functions", async () => {
      const linear = await scanKv(
        "linear-reuse",
        [
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
          "    const opts = { cacheTtl: 180 };",
          '    const a = await env.FLAGS.get("flag_a", opts);',
          "    opts.cacheTtl = 30;",
          '    const b = await env.FLAGS.get("flag_b", opts);',
          '    return new Response(`${a}:${b}`);',
          "  },",
          "};",
        ].join("\n"),
      );
      const reads = ofKind(linear.facts, "kv.flag-read");
      const flagA = reads.find((f) => f.key_expr.includes("flag_a"))!;
      const flagB = reads.find((f) => f.key_expr.includes("flag_b"))!;
      expect(flagA.cache_ttl_seconds).toBe(180);
      expect(flagB.cache_ttl_seconds).toBeNull();

      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: {
          ...base.requirements[0]!.input,
          semantics: { ...base.requirements[0]!.input.semantics, max_propagation_seconds: 90 },
          links: { code: [flagA.key] },
        },
      };
      const evalA = kvFlagPropagation.evaluate({ ...base, config: linear.config, code: linear, requirements: [req] });
      expect(evalA.find((r) => r.subject === flagA.key)?.status).toBe("fail");

      // Linear alias mutation after first read
      const aliasSnap = await scanKv(
        "linear-alias",
        [
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
          "    const opts = { cacheTtl: 180 };",
          "    const alias = opts;",
          '    const a = await env.FLAGS.get("flag_a", opts);',
          "    alias.cacheTtl = 30;",
          '    const b = await env.FLAGS.get("flag_b", opts);',
          '    return new Response(`${a}:${b}`);',
          "  },",
          "};",
        ].join("\n"),
      );
      const aliasReads = ofKind(aliasSnap.facts, "kv.flag-read");
      expect(aliasReads.find((f) => f.key_expr.includes("flag_a"))?.cache_ttl_seconds).toBe(180);
      expect(aliasReads.find((f) => f.key_expr.includes("flag_b"))?.cache_ttl_seconds).toBeNull();

      // Conservative controls: loop mutation, cross-function mutation, and module-level shared options stay null.
      const conservative = await scanKv(
        "conservative",
        [
          "const shared = { cacheTtl: 180 };",
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
          "    const loopOpts = { cacheTtl: 180 };",
          '    for (const k of ["flag_loop"]) {',
          "      await env.FLAGS.get(k, loopOpts);",
          "      loopOpts.cacheTtl = 30;",
          "    }",
          "    const fnOpts = { cacheTtl: 180 };",
          "    const bump = () => { fnOpts.cacheTtl = 30; };",
          '    await env.FLAGS.get("flag_fn", fnOpts);',
          "    bump();",
          "    const localShared = shared;",
          '    await env.FLAGS.get("flag_shared", localShared);',
          "    localShared.cacheTtl = 30;",
          '    return new Response("ok");',
          "  },",
          "};",
        ].join("\n"),
      );
      for (const f of ofKind(conservative.facts, "kv.flag-read")) {
        expect(f.cache_ttl_seconds).toBeNull();
      }
    });
  });
});
