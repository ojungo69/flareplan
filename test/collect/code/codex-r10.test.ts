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
const SETTINGS = { project: "codex-r10" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-10 findings: D1 omitted-column clears and queue dead-branch ack", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr10-code-"));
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

  describe("R10-1 classifyClearRun uses INSERT values, not SELECT check conditions, for omitted columns", () => {
    const scanD1 = async (name: string, code: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql":
          "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, expired INTEGER NOT NULL DEFAULT 0, user TEXT);\n",
        "src/index.ts": code,
      });
      return buildCodeSnapshot(sub, SETTINGS, NOW);
    };

    it("marks intervening DELETE unknown (not overlapping fail) when INSERT omits column tested by SELECT", async () => {
      const snapHelper = await scanD1(
        "helper-omitted-default",
        [
          "async function evictExpired(env: { DB: D1Database }) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE expired = 1").run();',
          "}",
          "export async function claim(env: { DB: D1Database }, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1 AND expired = 1").first()) return false;',
          "  await evictExpired(env);",
          '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (1, ?)").bind(user).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const factHelper = ofKind(snapHelper.facts, "d1.check-then-act")[0]!;
      expect(factHelper.mitigations).toEqual([]);
      expect(factHelper.intervening_clear_unknown).toBe(true);
      const mHelper = heuristicModel("d1-race-linked");
      mHelper.requirements[0]!.input.links = { code: [factHelper.key] };
      expect(d1CheckThenAct.evaluate({ ...mHelper, code: snapHelper })).toMatchObject([{ status: "unknown" }]);

      const snapDirect = await scanD1(
        "direct-omitted-default",
        [
          "export async function claim(env: { DB: D1Database }, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1 AND expired = 1").first()) return false;',
          '  await env.DB.prepare("DELETE FROM bookings WHERE expired = 1").run();',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (1, ?)").bind(user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const factDirect = ofKind(snapDirect.facts, "d1.check-then-act")[0]!;
      expect(factDirect.mitigations).toEqual([]);
      expect(factDirect.intervening_clear_unknown).toBe(true);
      const mDirect = heuristicModel("d1-race-linked");
      mDirect.requirements[0]!.input.links = { code: [factDirect.key] };
      expect(d1CheckThenAct.evaluate({ ...mDirect, code: snapDirect })).toMatchObject([{ status: "unknown" }]);
    });

    it("positive control: still fails when INSERT explicitly sets the matching cleared column value", async () => {
      const snapOverlap = await scanD1(
        "explicit-overlap",
        [
          "async function evictExpired(env: { DB: D1Database }) {",
          '  await env.DB.prepare("DELETE FROM bookings WHERE expired = 1").run();',
          "}",
          "export async function claim(env: { DB: D1Database }, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1 AND expired = 1").first()) return false;',
          "  await evictExpired(env);",
          '  await env.DB.prepare("INSERT INTO bookings (slot, expired, user) VALUES (1, 1, ?)").bind(user).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const factOverlap = ofKind(snapOverlap.facts, "d1.check-then-act")[0]!;
      expect(factOverlap.mitigations).toEqual([]);
      expect(factOverlap.intervening_clear_unknown).toBeUndefined();
      const mOverlap = heuristicModel("d1-race-linked");
      mOverlap.requirements[0]!.input.links = { code: [factOverlap.key] };
      expect(d1CheckThenAct.evaluate({ ...mOverlap, code: snapOverlap })).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R10-2 queue helper dead-branch ack exclusion", () => {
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

    it.each([
      [
        "if (shouldAck) m.ack() with false",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  if (shouldAck) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, false);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "early return if (!shouldAck) return; m.ack() with false",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  if (!shouldAck) return;",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, false);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "logical && / || / ternary guards with false",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  shouldAck && m.ack();",
          "  !shouldAck || m.ack();",
          "  shouldAck ? m.ack() : m.retry();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, false);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "default parameter false when omitted",
        [
          "function finish(m: Message<unknown>, shouldAck = false) {",
          "  if (shouldAck) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "nested helper forwarding false",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  if (shouldAck) m.ack();",
          "}",
          "function outer(m: Message<unknown>, flag: boolean) {",
          "  finish(m, flag);",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      outer(msg, false);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "object options { ack: false }",
        [
          "function finish(m: Message<unknown>, opts: { ack: boolean }) {",
          "  if (opts.ack) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, { ack: false });",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "switch statement choosing retry",
        [
          'function finish(m: Message<unknown>, mode: "ack" | "retry") {',
          "  switch (mode) {",
          '    case "ack": m.ack(); break;',
          "    default: m.retry();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          '      finish(msg, "retry");',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("sets per_message_ack: false when helper ack sits in a dead branch (%s)", async (label, code) => {
      const snap = await scanQueue(label.replace(/[^a-z0-9]+/gi, "-"), code);
      const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
      expect(consumer.side_effects).toEqual(["kv_write"]);
      expect(consumer.per_message_ack).toBe(false);
      expect(evalBatch(snap)).toMatchObject([{ status: "unknown" }]);
    });

    it("positive controls: keeps per_message_ack: true when ack branch is active or dynamic, and still records helper side effects", async () => {
      const activeSnap = await scanQueue(
        "active-true",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  if (shouldAck) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, true);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(activeSnap.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(activeSnap)).toEqual([]);

      const mixedSnap = await scanQueue(
        "mixed-false-then-true",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  if (shouldAck) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<{ ok?: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      if (msg.body.ok) finish(msg, true);",
          "      else finish(msg, false);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(mixedSnap.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(mixedSnap)).toMatchObject([{ status: "unknown" }]);

      const dynamicSnap = await scanQueue(
        "dynamic-arg",
        [
          "function finish(m: Message<unknown>, shouldAck: boolean) {",
          "  if (shouldAck) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<{ ok: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, msg.body.ok);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(dynamicSnap.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(dynamicSnap)).toMatchObject([{ status: "unknown" }]);

      const conservativeSideEffect = await scanQueue(
        "dead-ack-with-helper-effect",
        [
          "async function finish(m: Message<unknown>, shouldAck: boolean, env: { KV: KVNamespace }) {",
          '  await env.KV.put("audit", String(m.id));',
          "  if (shouldAck) m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          "      await finish(msg, false, env);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      const consumer = ofKind(conservativeSideEffect.facts, "queue.consumer")[0]!;
      expect(consumer.side_effects).toEqual(["kv_write"]);
      expect(consumer.per_message_ack).toBe(false);
    });
  });
});
