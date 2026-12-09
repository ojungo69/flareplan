import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { classifySql } from "../../../src/collect/code/sql.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { configQueueUntrusted, queuesConsumerDlq } from "../../../src/rules/queues-consumer-dlq.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r12" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-12 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr12-"));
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

  describe("R12-1 & R12-2 Queue lexical helper shadowing and empty for...of loops", () => {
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

    it("R12-1 resolves object property helpers by lexical declaration instead of top-level name", async () => {
      const shadowedLocalFn = await scanQueue(
        "helper-shadowed-fn",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    function finish(_m: Message<unknown>) {}",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const helpers = { finish };",
          "      helpers.finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(shadowedLocalFn.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(shadowedLocalFn)).toMatchObject([{ status: "unknown" }]);

      const shadowedRewritten = await scanQueue(
        "helper-shadowed-rewritten",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    let finish = (m: Message<unknown>) => m.ack();",
          "    finish = () => {};",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const helpers = { finish };",
          "      helpers.finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(shadowedRewritten.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(shadowedRewritten)).toMatchObject([{ status: "unknown" }]);

      // Positive control 1: top-level helpers literal sees module-level finish even if handler defines an unrelated finish().
      const topHelpers = await scanQueue(
        "helper-top-level-unshadowed",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "const helpers = { finish };",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    function finish() {}",
          "    void finish;",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      helpers.finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(topHelpers.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(topHelpers)).toEqual([]);

      // Positive control 2: local non-shadowing helper that actually acks.
      const localHelper = await scanQueue(
        "helper-local-acks",
        [
          "function finish(_m: Message<unknown>) {}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    function localAck(m: Message<unknown>) {",
          "      m.ack();",
          "    }",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const helpers = { finish: localAck };",
          "      helpers.finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(localHelper.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(localHelper)).toEqual([]);
    });

    it("R12-2 does not propagate ack out of a statically empty for...of loop", async () => {
      const emptyArray = await scanQueue(
        "empty-array-for-of",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      for (const _ of []) finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(emptyArray.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(emptyArray)).toMatchObject([{ status: "unknown" }]);

      const emptyString = await scanQueue(
        "empty-string-for-of",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          '      for (const _ of "") finish(msg);',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(emptyString.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(emptyString)).toMatchObject([{ status: "unknown" }]);

      const constEmpty = await scanQueue(
        "const-empty-array-for-of",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const empty: number[] = [];",
          "      for (const _ of empty) finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(constEmpty.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(constEmpty)).toMatchObject([{ status: "unknown" }]);

      // Under must-ack semantics, an array initialized empty then pushed to before for...of may have 0 iterations
      // at runtime (conservative over-approximation), though isEmptyIterable still avoids treating it as statically empty.
      const pushedArray = await scanQueue(
        "pushed-array-for-of",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const list: number[] = [];",
          "      list.push(1);",
          "      for (const _ of list) finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(pushedArray.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(pushedArray)).toMatchObject([{ status: "unknown" }]);

      // Contrast: list.push(1) still prevents isEmptyIterable(list), so `return;` inside the loop stays reachable.
      const pushedReturn = await scanQueue(
        "pushed-array-return",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const list: number[] = [];",
          "      list.push(1);",
          "      for (const _ of list) return;",
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(pushedReturn.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(pushedReturn)).toMatchObject([{ status: "unknown" }]);

      const staticEmptyReturn = await scanQueue(
        "static-empty-array-return",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      const empty: number[] = [];",
          "      for (const _ of empty) return;",
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(staticEmptyReturn.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(staticEmptyReturn)).toEqual([]);

      // Positive control 2: non-empty inline array still counts.
      const nonEmptyArray = await scanQueue(
        "non-empty-array-for-of",
        [
          "function finish(m: Message<unknown>) {",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      for (const _ of [1]) finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(nonEmptyArray.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(nonEmptyArray)).toEqual([]);
    });
  });

  describe("R12-3 & R12-4 D1 composite UNIQUE per-column non-null and non-mutating UPDATEs", () => {
    const scanD1 = async (name: string, schemaSql: string, code: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": schemaSql,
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

    it("R12-3 combines SQL NOT NULL and JS non-null per column on composite UNIQUE", async () => {
      const mixedNonNull = await scanD1(
        "composite-unique-mixed-non-null",
        "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL, tenant TEXT, UNIQUE(slot, tenant));\n",
        [
          "export async function claim(env: { DB: D1Database }, slot: number, tenant: unknown) {",
          "  const tenantKey = String(tenant);",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ? AND tenant = ?").bind(slot, tenantKey).first()) return false;',
          '  await env.DB.prepare("INSERT INTO bookings (slot, tenant) VALUES (?, ?)").bind(slot, tenantKey).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const resMixed = evalD1(mixedNonNull);
      expect(resMixed.fact.mitigations).toContain("unique_constraint");
      expect(resMixed.results).toEqual([]);

      // Negative control 1: SQL NOT NULL ON CONFLICT IGNORE is not strict non-null.
      const softNotNull = await scanD1(
        "composite-unique-soft-not-null",
        "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL ON CONFLICT IGNORE, tenant TEXT, UNIQUE(slot, tenant));\n",
        [
          "export async function claim(env: { DB: D1Database }, slot: number, tenant: unknown) {",
          "  const tenantKey = String(tenant);",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ? AND tenant = ?").bind(slot, tenantKey).first()) return false;',
          '  await env.DB.prepare("INSERT INTO bookings (slot, tenant) VALUES (?, ?)").bind(slot, tenantKey).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const resSoft = evalD1(softNotNull);
      expect(resSoft.fact.mitigations).not.toContain("unique_constraint");

      // Negative control 2: Nullable TEXT column not proven non-null on JS side omits unique_constraint.
      const nullableTenant = await scanD1(
        "composite-unique-missing-js-non-null",
        "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL, tenant TEXT, UNIQUE(slot, tenant));\n",
        [
          "export async function claim(env: { DB: D1Database }, slot: number, tenant: string | null) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ? AND tenant = ?").bind(slot, tenant).first()) return false;',
          '  await env.DB.prepare("INSERT INTO bookings (slot, tenant) VALUES (?, ?)").bind(slot, tenant).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const resNullable = evalD1(nullableTenant);
      expect(resNullable.fact.mitigations).not.toContain("unique_constraint");
    });

    it("R12-4 keeps UNIQUE mitigation across self-assigning and key-preserving D1 UPDATEs", async () => {
      expect(classifySql("UPDATE reservations SET slot = slot WHERE slot = ?").conditional).toBe(false);

      const schema = "CREATE TABLE reservations (slot TEXT NOT NULL UNIQUE, note TEXT);\n";
      const makeHelperCase = (name: string, updateStmt: string) =>
        scanD1(
          name,
          schema,
          [
            "async function touch(env: { DB: D1Database }, slot: string) {",
            `  ${updateStmt}`,
            "}",
            "export async function reserve(env: { DB: D1Database }, slot: string, note: string) {",
            '  if (await env.DB.prepare("SELECT 1 FROM reservations WHERE slot = ?").bind(slot).first()) return false;',
            "  await touch(env, slot);",
            '  await env.DB.prepare("INSERT INTO reservations (slot, note) VALUES (?, ?)").bind(slot, note).run();',
            "  return true;",
            "}",
          ].join("\n"),
        );

      const selfAssign = await makeHelperCase(
        "update-self-assign",
        'await env.DB.prepare("UPDATE reservations SET slot = slot WHERE slot = ?").bind(slot).run();',
      );
      const resSelf = evalD1(selfAssign);
      expect(resSelf.fact.mitigations).toContain("unique_constraint");
      expect(resSelf.results).toEqual([]);

      const qualifiedSelfAssign = await makeHelperCase(
        "update-qualified-self-assign",
        'await env.DB.prepare("UPDATE reservations SET slot = reservations.slot, note = ? WHERE slot = ?").bind("seen", slot).run();',
      );
      const resQualified = evalD1(qualifiedSelfAssign);
      expect(resQualified.fact.mitigations).toContain("unique_constraint");
      expect(resQualified.results).toEqual([]);

      const tupleSelfAssign = await makeHelperCase(
        "update-tuple-self-assign",
        'await env.DB.prepare("UPDATE reservations SET (slot, note) = (slot, ?) WHERE slot = ?").bind("seen", slot).run();',
      );
      const resTuple = evalD1(tupleSelfAssign);
      expect(resTuple.fact.mitigations).toContain("unique_constraint");
      expect(resTuple.results).toEqual([]);

      const sameValueUpdate = await makeHelperCase(
        "update-same-pinned-value",
        'await env.DB.prepare("UPDATE reservations SET slot = ?, note = ? WHERE slot = ?").bind(slot, "seen", slot).run();',
      );
      const resSameVal = evalD1(sameValueUpdate);
      expect(resSameVal.fact.mitigations).toContain("unique_constraint");
      expect(resSameVal.results).toEqual([]);

      // Positive controls: actually mutating the keyed column MUST drop unique_constraint and fail.
      const mutatingExpr = await makeHelperCase(
        "update-mutating-expr",
        'await env.DB.prepare("UPDATE reservations SET slot = slot + 1 WHERE slot = ?").bind(slot).run();',
      );
      const resMutExpr = evalD1(mutatingExpr);
      expect(resMutExpr.fact.mitigations).not.toContain("unique_constraint");
      expect(resMutExpr.results).toMatchObject([{ status: "fail" }]);

      const mutatingOtherParam = await scanD1(
        "update-mutating-other-param",
        schema,
        [
          "async function release(env: { DB: D1Database }, slot: string, nextSlot: string) {",
          '  await env.DB.prepare("UPDATE reservations SET slot = ? WHERE slot = ?").bind(nextSlot, slot).run();',
          "}",
          "export async function reserve(env: { DB: D1Database }, slot: string, nextSlot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM reservations WHERE slot = ?").bind(slot).first()) return false;',
          "  await release(env, slot, nextSlot);",
          '  await env.DB.prepare("INSERT INTO reservations (slot, note) VALUES (?, ?)").bind(slot, note).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const resMutOther = evalD1(mutatingOtherParam);
      expect(resMutOther.fact.mitigations).not.toContain("unique_constraint");
      expect(resMutOther.results).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R12-6 Queue DLQ preserves raw config array indexes when non-objects are skipped", () => {
    it("uses original config array indexes in actions, subjects and untrusted paths", async () => {
      const sub = join(dir, "queue-raw-index");
      await writeFiles(sub, {
        "wrangler.json": JSON.stringify({
          name: "dlq-raw-index",
          queues: {
            consumers: [null, { queue: "jobs" }],
          },
          env: {
            staging: {
              queues: {
                consumers: [null, "bad", { queue: "events" }],
              },
            },
          },
        }),
      });
      const loaded = await loadProjectConfig(sub, SETTINGS);
      expect(loaded.config).not.toBeNull();
      const cfg = loaded.config!;

      const defConsumer = cfg.environments.find((e) => e.name === "default")!.queue_consumers[0]!;
      expect((defConsumer as { raw_index?: number }).raw_index).toBe(1);
      const stgConsumer = cfg.environments.find((e) => e.name === "staging")!.queue_consumers[0]!;
      expect((stgConsumer as { raw_index?: number }).raw_index).toBe(2);

      const base = heuristicModel("notify-queue");
      const m = { ...base, config: cfg, requirements: [] };
      const results = queuesConsumerDlq.evaluate(m);
      const actions = results.flatMap((r) => r.actions);
      const untrusted = configQueueUntrusted(m, actions);

      const defResult = results.find((r) => r.subject.startsWith("queues.consumers"));
      expect(defResult?.subject).toBe("queues.consumers[1]");
      expect(defResult?.actions[0]?.why.params).toMatchObject({
        env_index: 0,
        consumer_index: 1,
        config_path: "queues.consumers[1]",
      });
      expect(untrusted).toContainEqual({
        source: "config wrangler.json#queues.consumers[1].wrangler_path",
        provenance: "observed",
        text: "queues.consumers[1]",
      });
      expect(untrusted).toContainEqual({
        source: "config wrangler.json#queues.consumers[1].queue",
        provenance: "observed",
        text: "jobs",
      });

      const stgResult = results.find((r) => r.subject.startsWith("environments[1]."));
      expect(stgResult?.subject).toBe("environments[1].queues.consumers[2]");
      expect(stgResult?.actions[0]?.why.params).toMatchObject({
        env_index: 1,
        consumer_index: 2,
        config_path: "environments[1].queues.consumers[2]",
      });
      expect(untrusted).toContainEqual({
        source: "config wrangler.json#environments[1].queues.consumers[2].wrangler_path",
        provenance: "observed",
        text: "env.staging.queues.consumers[2]",
      });
      expect(untrusted).toContainEqual({
        source: "config wrangler.json#environments[1].queues.consumers[2].queue",
        provenance: "observed",
        text: "events",
      });

      // Negative control: contiguous arrays omit raw_index so snapshot/shape stays unchanged.
      const normalSub = join(dir, "queue-contiguous-index");
      await writeFiles(normalSub, {
        "wrangler.json": JSON.stringify({
          name: "dlq-normal",
          queues: { consumers: [{ queue: "jobs" }] },
        }),
      });
      const normalLoaded = await loadProjectConfig(normalSub, SETTINGS);
      const normalConsumer = normalLoaded.config!.environments[0]!.queue_consumers[0]!;
      expect("raw_index" in normalConsumer).toBe(false);
    });
  });
});
