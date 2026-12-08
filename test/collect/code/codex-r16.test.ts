import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r16" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-16 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr16-"));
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

  describe("R16-1 Downstream FK cascade triggers in D1 check-then-act", () => {
    const scanAndEval = async (name: string, files: Record<string, string>) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        ...files,
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const fact = ofKind(snap.facts, "d1.check-then-act").at(-1)!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
    };

    const workerInsertIgnore = (betweenSql: string) =>
      [
        "async function touch(env: { DB: D1Database }) {",
        `  await env.DB.prepare(${JSON.stringify(betweenSql)}).run();`,
        "}",
        "export async function reserve(env: { DB: D1Database }, note: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM reservations WHERE slot = ?").bind(1).first()) return false;',
        "  await touch(env);",
        '  const r = await env.DB.prepare("INSERT OR IGNORE INTO reservations (slot, note) VALUES (?, ?)").bind(1, note).run();',
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n");

    const workerPlainInsert = (betweenSql: string) =>
      [
        "async function touch(env: { DB: D1Database }) {",
        `  await env.DB.prepare(${JSON.stringify(betweenSql)}).run();`,
        "}",
        "export async function reserve(env: { DB: D1Database }, note: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM reservations WHERE slot = ?").bind(1).first()) return false;',
        "  await touch(env);",
        '  await env.DB.prepare("INSERT INTO reservations (slot, note) VALUES (?, ?)").bind(1, note).run();',
        "  return true;",
        "}",
      ].join("\n");

    it("Case 1a: marks same-table disjoint DELETE unknown when ON DELETE CASCADE child has a DELETE trigger", async () => {
      const schema = [
        "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
        "CREATE TABLE child_items (id INTEGER PRIMARY KEY, res_id INTEGER REFERENCES reservations(id) ON DELETE CASCADE);",
        "CREATE TRIGGER tr_del AFTER DELETE ON child_items BEGIN DELETE FROM reservations WHERE slot = 1; END;",
      ].join("\n");

      const resPlain = await scanAndEval("same-cascade-child-del-plain", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": workerPlainInsert("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(resPlain.fact.mitigations).toEqual([]);
      expect(resPlain.fact.intervening_clear_unknown).toBe(true);
      expect(resPlain.results).toMatchObject([{ status: "unknown" }]);

      const resIgnore = await scanAndEval("same-cascade-child-del-ignore", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": workerInsertIgnore("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(resIgnore.fact.mitigations).toEqual([]);
      expect(resIgnore.fact.intervening_clear_unknown).toBe(true);
      expect(resIgnore.results).toMatchObject([{ status: "unknown" }]);
    });

    it("Case 1b: marks cross-table DELETE unknown when ON DELETE CASCADE child has a DELETE trigger", async () => {
      const schema = [
        "CREATE TABLE parents (id INTEGER PRIMARY KEY);",
        "CREATE TABLE child_items (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE);",
        "CREATE TRIGGER tr_del AFTER DELETE ON child_items BEGIN DELETE FROM reservations WHERE slot = 1; END;",
        "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
      ].join("\n");

      const res = await scanAndEval("cross-cascade-child-del", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": workerInsertIgnore("DELETE FROM parents WHERE id = 2"),
      });
      expect(res.fact.mitigations).toEqual([]);
      expect(res.fact.intervening_clear_unknown).toBe(true);
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });

    it("Case 1c: marks DELETE unknown when ON DELETE SET NULL child has an UPDATE trigger", async () => {
      const schema = [
        "CREATE TABLE parents (id INTEGER PRIMARY KEY);",
        "CREATE TABLE child_items (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE SET NULL);",
        "CREATE TRIGGER tr_upd AFTER UPDATE ON child_items BEGIN DELETE FROM reservations WHERE slot = 1; END;",
        "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
      ].join("\n");

      const res = await scanAndEval("cross-set-null-child-upd", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": workerInsertIgnore("DELETE FROM parents WHERE id = 2"),
      });
      expect(res.fact.mitigations).toEqual([]);
      expect(res.fact.intervening_clear_unknown).toBe(true);
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });

    it("Case 1d: tracks multi-hop cascades and UPDATE OR REPLACE conflict deletes to child triggers", async () => {
      const multiHopSchema = [
        "CREATE TABLE grand (id INTEGER PRIMARY KEY);",
        "CREATE TABLE mid (id INTEGER PRIMARY KEY, g_id INTEGER REFERENCES grand(id) ON DELETE CASCADE);",
        "CREATE TABLE leaf (id INTEGER PRIMARY KEY, m_id INTEGER REFERENCES mid(id) ON DELETE CASCADE);",
        "CREATE TRIGGER tr_leaf AFTER DELETE ON leaf BEGIN DELETE FROM reservations WHERE slot = 1; END;",
        "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
      ].join("\n");

      const multiHop = await scanAndEval("multi-hop-cascade-trigger", {
        "migrations/0001_init.sql": multiHopSchema,
        "src/index.ts": workerInsertIgnore("DELETE FROM grand WHERE id = 2"),
      });
      expect(multiHop.fact.mitigations).toEqual([]);
      expect(multiHop.fact.intervening_clear_unknown).toBe(true);
      expect(multiHop.results).toMatchObject([{ status: "unknown" }]);

      const orReplaceSchema = [
        "CREATE TABLE parents (id INTEGER PRIMARY KEY, code INTEGER UNIQUE ON CONFLICT REPLACE);",
        "CREATE TABLE child_items (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE);",
        "CREATE TRIGGER tr_child AFTER DELETE ON child_items BEGIN DELETE FROM reservations WHERE slot = 1; END;",
        "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
      ].join("\n");

      const orReplace = await scanAndEval("update-or-replace-cascade-trigger", {
        "migrations/0001_init.sql": orReplaceSchema,
        "src/index.ts": workerInsertIgnore("UPDATE OR REPLACE parents SET code = 1 WHERE id = 2"),
      });
      expect(orReplace.fact.mitigations).toEqual([]);
      expect(orReplace.fact.intervening_clear_unknown).toBe(true);
      expect(orReplace.results).toMatchObject([{ status: "unknown" }]);
    });

    it("Case 1e: keeps mitigations for unrelated child UPDATE triggers or ON DELETE RESTRICT children", async () => {
      const cascadeOnlyUpdateTrigger = await scanAndEval("cascade-only-update-trigger", {
        "migrations/0001_init.sql": [
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
          "CREATE TABLE child_items (id INTEGER PRIMARY KEY, res_id INTEGER REFERENCES reservations(id) ON DELETE CASCADE);",
          "CREATE TRIGGER tr_upd AFTER UPDATE ON child_items BEGIN SELECT 1; END;",
        ].join("\n"),
        "src/index.ts": workerInsertIgnore("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(cascadeOnlyUpdateTrigger.fact.mitigations).toEqual(
        expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]),
      );
      expect(cascadeOnlyUpdateTrigger.fact.intervening_clear_unknown).toBeUndefined();
      expect(cascadeOnlyUpdateTrigger.results).toEqual([]);

      const restrictWithDeleteTrigger = await scanAndEval("restrict-delete-trigger", {
        "migrations/0001_init.sql": [
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
          "CREATE TABLE child_items (id INTEGER PRIMARY KEY, res_id INTEGER REFERENCES reservations(id) ON DELETE RESTRICT);",
          "CREATE TRIGGER tr_del AFTER DELETE ON child_items BEGIN DELETE FROM reservations WHERE slot = 1; END;",
        ].join("\n"),
        "src/index.ts": workerInsertIgnore("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(restrictWithDeleteTrigger.fact.mitigations).toEqual(
        expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]),
      );
      expect(restrictWithDeleteTrigger.fact.intervening_clear_unknown).toBeUndefined();
      expect(restrictWithDeleteTrigger.results).toEqual([]);
    });
  });

  describe("R16-2 Queue class static method shadowing and instance precedence", () => {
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

    it("Cases 2a-2d: refuses per_message_ack when static methods would shadow, fields override, or getters shadow", async () => {
      const staticShadows = await scanQueue(
        "queue-static-shadows-instance",
        [
          'import { WorkerEntrypoint } from "cloudflare:workers";',
          "export default class extends WorkerEntrypoint<{ KV: KVNamespace }> {",
          "  complete(_m: Message<unknown>) {}",
          "  static complete(m: Message<unknown>) { m.ack(); }",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await this.env.KV.put(msg.id, "1");',
          "      this.complete(msg);",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      expect(ofKind(staticShadows.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(staticShadows)).toMatchObject([{ status: "unknown" }]);

      const staticOnly = await scanQueue(
        "queue-static-only",
        [
          'import { WorkerEntrypoint } from "cloudflare:workers";',
          "export default class extends WorkerEntrypoint<{ KV: KVNamespace }> {",
          "  static complete(m: Message<unknown>) { m.ack(); }",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await this.env.KV.put(msg.id, "1");',
          "      (this as unknown as { complete(m: Message<unknown>): void }).complete(msg);",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      expect(ofKind(staticOnly.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(staticOnly)).toMatchObject([{ status: "unknown" }]);

      const fieldBeforeMethod = await scanQueue(
        "queue-field-before-method",
        [
          'import { WorkerEntrypoint } from "cloudflare:workers";',
          "export default class extends WorkerEntrypoint<{ KV: KVNamespace }> {",
          "  complete = (_m: Message<unknown>) => {};",
          "  complete(m: Message<unknown>) { m.ack(); }",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await this.env.KV.put(msg.id, "1");',
          "      this.complete(msg);",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      expect(ofKind(fieldBeforeMethod.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(fieldBeforeMethod)).toMatchObject([{ status: "unknown" }]);

      const getterShadowsMethod = await scanQueue(
        "queue-getter-shadows-method",
        [
          'import { WorkerEntrypoint } from "cloudflare:workers";',
          "export default class extends WorkerEntrypoint<{ KV: KVNamespace }> {",
          "  complete(m: Message<unknown>) { m.ack(); }",
          "  get complete() { return (_m: Message<unknown>) => {}; }",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await this.env.KV.put(msg.id, "1");',
          "      this.complete(msg);",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      expect(ofKind(getterShadowsMethod.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(getterShadowsMethod)).toMatchObject([{ status: "unknown" }]);
    });

    it("Case 2e: ignores static members that have the same name when resolving an acking instance method", async () => {
      const instanceWithStaticNoop = await scanQueue(
        "queue-instance-ack-static-noop",
        [
          'import { WorkerEntrypoint } from "cloudflare:workers";',
          "export default class extends WorkerEntrypoint<{ KV: KVNamespace }> {",
          "  complete(m: Message<unknown>) { m.ack(); }",
          "  static complete(_m: Message<unknown>) {}",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await this.env.KV.put(msg.id, "1");',
          "      this.complete(msg);",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      expect(ofKind(instanceWithStaticNoop.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(instanceWithStaticNoop)).toEqual([]);
    });
  });

  describe("R16-3 D1 generator helper creation vs iterator advancement", () => {
    const scanAndEval = async (name: string, indexTs: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE bookings (slot INTEGER NOT NULL UNIQUE, user TEXT);\n",
        "src/index.ts": indexTs,
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const fact = ofKind(snap.facts, "d1.check-then-act").at(-1)!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
    };

    it("Cases 3a-3b: keeps mitigations when a generator helper is created without advancing before INSERT", async () => {
      const bareCall = await scanAndEval(
        "gen-bare-call",
        [
          "async function* cleanLater(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  cleanLater(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(bareCall.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(bareCall.fact.intervening_clear_unknown).toBeUndefined();
      expect(bareCall.results).toEqual([]);

      const awaitedCall = await scanAndEval(
        "gen-awaited-call",
        [
          "async function* cleanLater(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await cleanLater(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(awaitedCall.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(awaitedCall.fact.intervening_clear_unknown).toBeUndefined();
      expect(awaitedCall.results).toEqual([]);

      const unusedVar = await scanAndEval(
        "gen-unused-var",
        [
          "async function* cleanLater(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  const it = cleanLater(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(unusedVar.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(unusedVar.fact.intervening_clear_unknown).toBeUndefined();
      expect(unusedVar.results).toEqual([]);

      const iteratedAfter = await scanAndEval(
        "gen-iterated-after-insert",
        [
          "async function* cleanLater(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  const it = cleanLater(env, slot);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  await it.next();",
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(iteratedAfter.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(iteratedAfter.fact.intervening_clear_unknown).toBeUndefined();
      expect(iteratedAfter.results).toEqual([]);
    });

    it("Cases 3c-3d: detects iterated overlapping generators as fail and partially advanced or escaped generators as unknown", async () => {
      const forAwait = await scanAndEval(
        "gen-for-await-between",
        [
          "async function* cleanNow(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  for await (const _ of cleanNow(env, slot)) {}",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(forAwait.fact.mitigations).toEqual([]);
      expect(forAwait.fact.intervening_clear_unknown).toBeUndefined();
      expect(forAwait.results).toMatchObject([{ status: "fail" }]);

      const nextNoYield = await scanAndEval(
        "gen-next-no-yield-between",
        [
          "async function* cleanNow(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await cleanNow(env, slot).next();",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(nextNoYield.fact.mitigations).toEqual([]);
      expect(nextNoYield.fact.intervening_clear_unknown).toBeUndefined();
      expect(nextNoYield.results).toMatchObject([{ status: "fail" }]);

      const partialWithYield = await scanAndEval(
        "gen-next-with-yield-between",
        [
          "async function* cleanAfterYield(env: { DB: D1Database }, slot: number) {",
          "  yield 1;",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await cleanAfterYield(env, slot).next();",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(partialWithYield.fact.mitigations).toEqual([]);
      expect(partialWithYield.fact.intervening_clear_unknown).toBe(true);
      expect(partialWithYield.results).toMatchObject([{ status: "unknown" }]);

      const escapedGen = await scanAndEval(
        "gen-escaped-between",
        [
          "async function drain(it: AsyncGenerator<unknown>) { for await (const _ of it) {} }",
          "async function* cleanLater(env: { DB: D1Database }, slot: number) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await drain(cleanLater(env, slot));",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(escapedGen.fact.mitigations).toEqual([]);
      expect(escapedGen.fact.intervening_clear_unknown).toBe(true);
      expect(escapedGen.results).toMatchObject([{ status: "unknown" }]);
    });
  });
});
