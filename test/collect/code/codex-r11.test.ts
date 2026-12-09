import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r11" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-11 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr11-"));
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

  describe("R11-1 & R11-5 Queue switch default reachability and prototype property lookup", () => {
    const scanQueue = async (name: string, indexTs: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          queues: { consumers: [{ queue: "jobs" }] },
        }),
        "src/index.ts": indexTs,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    const evalBatch = (snap: Awaited<ReturnType<typeof scanQueue>>) => {
      const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
      const base = heuristicModel("notify-queue");
      const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
      return queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
    };

    it("R11-1 does not count default or later cases as directly enterable after a guaranteed matching case", async () => {
      const unreachableDefault = await scanQueue(
        "switch-unknown-then-match-default",
        [
          'function finish(m: Message<unknown>, mode: string) {',
          "  switch (mode) {",
          "    case m.id: return;",
          '    case "done": return;',
          "    default: m.ack();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          '      finish(msg, "done");',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(unreachableDefault.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(unreachableDefault)).toMatchObject([{ status: "unknown" }]);

      const unreachableLaterDynamic = await scanQueue(
        "switch-unknown-then-match-later-dynamic",
        [
          'function finish(m: Message<unknown>, mode: string, other: string) {',
          "  switch (mode) {",
          "    case m.id: return;",
          '    case "done": return;',
          "    case other: m.ack();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<{ other: string }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          '      finish(msg, "done", msg.body.other);',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(unreachableLaterDynamic.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(unreachableLaterDynamic)).toMatchObject([{ status: "unknown" }]);

      // A case whose dynamic value could equal a subsequent matching case exits early without acking.
      const fallthrough = await scanQueue(
        "switch-match-fallthrough-default",
        [
          'function finish(m: Message<unknown>, mode: string) {',
          "  switch (mode) {",
          "    case m.id: return;",
          '    case "done":',
          "    default: m.ack();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          '      finish(msg, "done");',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(fallthrough.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(fallthrough)).toMatchObject([{ status: "unknown" }]);

      // Positive control: when earlier non-matching case is literal distinct from "done", fallthrough into default acks.
      const literalFallthrough = await scanQueue(
        "switch-literal-fallthrough-default",
        [
          'function finish(m: Message<unknown>, mode: string) {',
          "  switch (mode) {",
          '    case "other": return;',
          '    case "done":',
          "    default: m.ack();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          '      finish(msg, "done");',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(literalFallthrough.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(literalFallthrough)).toEqual([]);
    });

    it("R11-5 does not treat inherited Object.prototype properties or __proto__ objects as undefined", async () => {
      const inheritedCtor = await scanQueue(
        "inherited-constructor",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      if (!({}).constructor) msg.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(inheritedCtor.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(inheritedCtor)).toMatchObject([{ status: "unknown" }]);

      const inheritedToString = await scanQueue(
        "inherited-toString-param",
        [
          "function finish(m: Message<unknown>, opts: Record<string, unknown>) {",
          "  if (!opts.toString) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, {});",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(inheritedToString.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(inheritedToString)).toMatchObject([{ status: "unknown" }]);

      const protoObj = await scanQueue(
        "custom-proto-literal",
        [
          "function finish(m: Message<unknown>, opts: { ack?: boolean }) {",
          "  if (!opts.ack) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<{ proto: object }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, { __proto__: msg.body.proto } as { ack?: boolean });",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(protoObj.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(protoObj)).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R11-2 D1 dead and conditional intervening clears", () => {
    const scanD1 = async (name: string, code: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, user TEXT);\n",
        "src/index.ts": code,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    const evalD1 = (snap: Awaited<ReturnType<typeof scanD1>>) => {
      const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
    };

    it("keeps mitigations when an intervening clear sits in a statically dead branch or dead helper call", async () => {
      const deadBranch = await scanD1(
        "dead-if-false-helper",
        [
          "async function clear(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  if (false) await clear(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const resBranch = evalD1(deadBranch);
      expect(resBranch.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(resBranch.fact.intervening_clear_unknown).toBeUndefined();
      expect(resBranch.results).toEqual([]);

      const deadParam = await scanD1(
        "dead-helper-param",
        [
          "async function clear(env: { DB: D1Database }, slot: number, enabled: boolean) {",
          '  if (enabled) await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await clear(env, slot, false);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const resParam = evalD1(deadParam);
      expect(resParam.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(resParam.fact.intervening_clear_unknown).toBeUndefined();
      expect(resParam.results).toEqual([]);
    });

    it("marks conditional intervening clears unknown (neither guaranteed fail nor safe)", async () => {
      const condCall = await scanD1(
        "conditional-clear-call",
        [
          "async function clear(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, user: string, force: boolean) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  if (force) await clear(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const resCond = evalD1(condCall);
      expect(resCond.fact.mitigations).toEqual([]);
      expect(resCond.fact.intervening_clear_unknown).toBe(true);
      expect(resCond.results).toMatchObject([{ status: "unknown" }]);

      const condHelper = await scanD1(
        "conditional-clear-helper",
        [
          "async function clear(env: { DB: D1Database }, slot: number, force: boolean) {",
          '  if (force) await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, user: string, force: boolean) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await clear(env, slot, force);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const resHelper = evalD1(condHelper);
      expect(resHelper.fact.mitigations).toEqual([]);
      expect(resHelper.fact.intervening_clear_unknown).toBe(true);
      expect(resHelper.results).toMatchObject([{ status: "unknown" }]);

      // Positive control: enclosing branch covers SELECT, helper clear and INSERT -> execution between SELECT & INSERT is unconditional -> fails.
      const sharedBranch = await scanD1(
        "unconditional-within-shared-branch",
        [
          "async function clear(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: number, user: string, active: boolean) {",
          "  if (active) {",
          '    if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "    await clear(env, slot);",
          '    const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "    return r.meta.changes === 1;",
          "  }",
          "  return false;",
          "}",
        ].join("\n"),
      );
      const resShared = evalD1(sharedBranch);
      expect(resShared.fact.mitigations).toEqual([]);
      expect(resShared.fact.intervening_clear_unknown).toBeUndefined();
      expect(resShared.results).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R11-3 binding.declared-vs-used with unresolved main and zero env.use facts", () => {
    it("marks unresolved main unknown and never passes bindings for unresolved or unexamined envs when another env has zero env.use facts", async () => {
      const sub = join(dir, "unresolved-main-zero-uses");
      await writeFiles(sub, {
        "cloudflare.config.ts": [
          'const base = { name: "app", kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000001" }] };',
          "export default {",
          "  ...base,",
          '  kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000001" }],',
          "  env: {",
          '    staging: { main: "src/staging.ts" },',
          '    unexamined: { main: "src/missing.ts", kv_namespaces: [{ binding: "CACHE", id: "00000000000000000000000000000002" }] },',
          "  },",
          "};",
        ].join("\n"),
        "src/staging.ts": 'export default { fetch() { return new Response("ok"); } };\n',
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.config).not.toBeNull();
      expect(ofKind(snap.facts, "env.use")).toEqual([]);
      const m = detModel({ config: snap.config!, code: snap });
      const results = bindingDeclaredVsUsed.evaluate(m);

      expect(results).toContainEqual(expect.objectContaining({ subject: "default.main", status: "unknown" }));
      expect(results.find((r) => r.subject === "default.BOOKINGS")).toBeUndefined();
      expect(results.find((r) => r.subject === "unexamined.CACHE")).toBeUndefined();
    });
  });
});
