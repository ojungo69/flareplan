import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { classifySql, whereConjuncts } from "../../../src/collect/code/sql.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r17" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-17 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr17-"));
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

  describe("R17-1 Outer WHERE clause extraction vs nested subquery WHERE", () => {
    it("extracts only the top-level outer WHERE and ignores inner subquery WHERE/LIMIT clauses", () => {
      expect(
        whereConjuncts("UPDATE reservations SET note = (SELECT note FROM other WHERE slot = 2 LIMIT 1) WHERE slot = 1"),
      ).toMatchObject({
        hasWhere: true,
        allPinned: true,
        entries: [["slot", "1"]],
      });

      const noOuterWhere = "UPDATE reservations SET note = (SELECT note FROM other WHERE slot = 2 LIMIT 1)";
      expect(whereConjuncts(noOuterWhere)).toMatchObject({
        hasWhere: false,
        allPinned: false,
        entries: [],
      });
      expect(classifySql(noOuterWhere).conditional).toBe(false);

      expect(
        classifySql("UPDATE reservations SET note = (SELECT note FROM other WHERE note IS NULL LIMIT 1)").conditional,
      ).toBe(false);

      expect(
        whereConjuncts("UPDATE reservations SET note = 'x' WHERE id = (SELECT id FROM other WHERE slot = 2 LIMIT 1) AND slot = 2"),
      ).toMatchObject({
        hasWhere: true,
        allPinned: false,
        entries: [],
      });

      expect(
        whereConjuncts("WITH cte AS (SELECT id FROM other WHERE slot = 2 LIMIT 1) DELETE FROM reservations WHERE slot = 1"),
      ).toMatchObject({
        hasWhere: true,
        allPinned: true,
        entries: [["slot", "1"]],
      });

      // Positive control: trailing semicolon leaves outer WHERE intact.
      expect(whereConjuncts("UPDATE reservations SET note = 'x' WHERE slot = 2;")).toMatchObject({
        hasWhere: true,
        allPinned: true,
        entries: [["slot", "2"]],
      });
    });

    it("flags intervening UPDATEs with SET subqueries instead of treating inner WHERE as disjoint", async () => {
      const scanAndEval = async (name: string, betweenSql: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
          }),
          "migrations/0001_init.sql": [
            "CREATE TABLE other (slot INTEGER PRIMARY KEY, note TEXT);",
            "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
          ].join("\n"),
          "src/index.ts": [
            "async function touch(env: { DB: D1Database }) {",
            `  await env.DB.prepare(${JSON.stringify(betweenSql)}).run();`,
            "}",
            "export async function reserve(env: { DB: D1Database }, note: string) {",
            '  if (await env.DB.prepare("SELECT 1 FROM reservations WHERE slot = ?").bind(1).first()) return false;',
            "  await touch(env);",
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO reservations (slot, note) VALUES (?, ?)").bind(1, note).run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        const fact = ofKind(snap.facts, "d1.check-then-act").at(-1)!;
        const m = heuristicModel("d1-race-linked");
        m.requirements[0]!.input.links = { code: [fact.key] };
        return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
      };

      const overlapOuter = await scanAndEval(
        "subquery-overlap-outer",
        "UPDATE reservations SET slot = 99, note = (SELECT note FROM other WHERE slot = 2 LIMIT 1) WHERE slot = 1",
      );
      expect(overlapOuter.fact.mitigations).toEqual([]);
      expect(overlapOuter.results).toMatchObject([{ status: "fail" }]);

      const missingOuter = await scanAndEval(
        "subquery-no-outer-where",
        "UPDATE reservations SET slot = 99, note = (SELECT note FROM other WHERE slot = 2 LIMIT 1)",
      );
      expect(missingOuter.fact.mitigations).toEqual([]);
      expect(missingOuter.results).toMatchObject([{ status: "fail" }]);

      const disjointOuter = await scanAndEval(
        "subquery-disjoint-outer",
        "UPDATE reservations SET note = (SELECT note FROM other WHERE slot = 1 LIMIT 1) WHERE slot = 2",
      );
      expect(disjointOuter.fact.mitigations).toEqual(
        expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]),
      );
      expect(disjointOuter.results).toEqual([]);
    });
  });

  describe("R17-2 Queue helper call/apply and detached method this-receiver tracking", () => {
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

    it("Cases 2a-2d: refuses per_message_ack when call/apply or re-attached method replaces `this`, while keeping side effects", async () => {
      const callOther = await scanQueue(
        "queue-call-other",
        [
          "export default {",
          "  finalize(m: Message<unknown>) { m.ack(); },",
          "  complete(m: Message<unknown>) { this.finalize(m); },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const other = { finalize(_m: Message<unknown>) {} };",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      this.complete.call(other, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(callOther.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(callOther)).toMatchObject([{ status: "unknown" }]);

      const applyOther = await scanQueue(
        "queue-apply-other",
        [
          "export default {",
          "  finalize(m: Message<unknown>) { m.ack(); },",
          "  complete(m: Message<unknown>) { this.finalize(m); },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const other = { finalize(_m: Message<unknown>) {} };",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      this.complete.apply(other, [msg]);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(applyOther.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(applyOther)).toMatchObject([{ status: "unknown" }]);

      const callNull = await scanQueue(
        "queue-call-null",
        [
          "export default {",
          "  finalize(m: Message<unknown>) { m.ack(); },",
          "  complete(m: Message<unknown>) { this.finalize(m); },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      this.complete.call(null, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(callNull.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(callNull)).toMatchObject([{ status: "unknown" }]);

      const reattachedMethod = await scanQueue(
        "queue-reattached-method",
        [
          "export default {",
          "  finalize(m: Message<unknown>) { m.ack(); },",
          "  complete(m: Message<unknown>) { this.finalize(m); },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const other = { complete: this.complete, finalize(_m: Message<unknown>) {} };",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      other.complete(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(reattachedMethod.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(reattachedMethod)).toMatchObject([{ status: "unknown" }]);

      const withSideEffect = await scanQueue(
        "queue-call-other-side-effect",
        [
          "export default {",
          "  finalize(m: Message<unknown>) { m.ack(); },",
          '  async complete(m: Message<unknown>) { await fetch("https://example.com"); this.finalize(m); },',
          "  async queue(batch: MessageBatch<unknown>) {",
          "    const other = { finalize(_m: Message<unknown>) {} };",
          "    for (const msg of batch.messages) {",
          "      await this.complete.call(other, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(withSideEffect.facts, "queue.consumer")[0]).toMatchObject({
        per_message_ack: false,
        side_effects: ["external_fetch"],
      });
    });

    it("Case 2e: preserves per_message_ack for direct sibling calls, plain fn .call/.apply, and arrow methods", async () => {
      const directSibling = await scanQueue(
        "queue-direct-sibling",
        [
          "export default {",
          "  finalize(m: Message<unknown>) { m.ack(); },",
          "  complete(m: Message<unknown>) { this.finalize(m); },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      this.complete(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(directSibling.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(directSibling)).toEqual([]);

      const plainFn = await scanQueue(
        "queue-call-plain-fn-no-this",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      if (batch.messages.length > 0) finish.call(null, msg);",
          "      else finish.apply(null, [msg]);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(plainFn.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(plainFn)).toEqual([]);

      const arrowField = await scanQueue(
        "queue-call-arrow-field",
        [
          'import { WorkerEntrypoint } from "cloudflare:workers";',
          "export default class extends WorkerEntrypoint<{ KV: KVNamespace }> {",
          "  finalize(m: Message<unknown>) { m.ack(); }",
          "  complete = (m: Message<unknown>) => { this.finalize(m); };",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    const other = { finalize(_m: Message<unknown>) {} };",
          "    for (const msg of batch.messages) {",
          '      await this.env.KV.put(msg.id, "1");',
          "      this.complete.call(other, msg);",
          "    }",
          "  }",
          "}",
        ].join("\n"),
      );
      expect(ofKind(arrowField.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(arrowField)).toEqual([]);
    });
  });
});
