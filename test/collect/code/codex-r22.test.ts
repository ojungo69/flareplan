import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { insertedValues } from "../../../src/collect/code/sql.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r22" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-22 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr22-"));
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

  describe("R22-1 does not treat shadowed undefined identifiers as undefined in pureObjectDefault", () => {
    const scanQueue = async (name: string, indexTs: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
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

    it("refuses per_message_ack when undefined is shadowed in a default object parameter while keeping global undefined working", async () => {
      const topShadow = await scanQueue(
        "queue-shadowed-undefined-top",
        [
          "const undefined = false;",
          "function finish(m: Message<unknown>, { done = m.ack() }: { done?: unknown } = { done: undefined }) {",
          "  return done;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(topShadow.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(topShadow)).toMatchObject([{ status: "unknown" }]);

      const paramShadow = await scanQueue(
        "queue-shadowed-undefined-param",
        [
          "function finish(m: Message<unknown>, undefined = false, { done = m.ack() }: { done?: unknown } = { done: undefined }) {",
          "  return done;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg, false);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(paramShadow.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(paramShadow)).toMatchObject([{ status: "unknown" }]);

      // Positive control: unshadowed global undefined in `{ done: undefined }` still runs the property default.
      const globalUndef = await scanQueue(
        "queue-global-undefined-default",
        [
          "function finish(m: Message<unknown>, { done = m.ack() }: { done?: unknown } = { done: undefined }) {",
          "  return done;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(globalUndef.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(globalUndef)).toEqual([]);
    });
  });

  describe("R22-2 accounts for SQLite rowid aliases and duplicate column names in D1 check-then-act", () => {
    it("withholds insertedValues pins for duplicate columns and multi-column INSERTs naming rowid aliases", () => {
      expect(insertedValues("INSERT INTO slots (id, rowid, slot) VALUES (1, 2, 1)").size).toBe(0);
      expect(insertedValues("INSERT INTO slots (id, _rowid_, slot) VALUES (1, 2, 1)").size).toBe(0);
      expect(insertedValues("INSERT INTO slots (id, oid, slot) VALUES (1, 2, 1)").size).toBe(0);
      expect(insertedValues("INSERT INTO slots (slot, slot) VALUES (1, 2)").size).toBe(0);

      // Positive control: unambiguous single-name columns still resolve.
      expect(insertedValues("INSERT INTO slots (id, slot) VALUES (1, 1)")).toEqual(
        new Map([
          ["id", "1"],
          ["slot", "1"],
        ]),
      );
    });

    it("refuses unique_constraint and noop_update shortcuts across INTEGER PRIMARY KEY / rowid aliases", async () => {
      const scanAndEval = async (name: string, selectSql: string, betweenSql: string | null, insertSql: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
          }),
          "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, note TEXT);",
          "src/index.ts": [
            betweenSql ? `async function helper(env: { DB: D1Database }) { await env.DB.prepare(${JSON.stringify(betweenSql)}).run(); }` : "",
            "export async function reserve(env: { DB: D1Database }) {",
            `  if (await env.DB.prepare(${JSON.stringify(selectSql)}).first()) return false;`,
            betweenSql ? "  await helper(env);" : "",
            `  const r = await env.DB.prepare(${JSON.stringify(insertSql)}).run();`,
            "  return r.meta.changes === 1;",
            "}",
          ]
            .filter(Boolean)
            .join("\n"),
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
        const m = heuristicModel("d1-race-linked");
        m.requirements[0]!.input.links = { code: [fact.key] };
        return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
      };

      // Case A: INSERT specifies both id=1 and rowid=2 -> DELETE WHERE id=2 hits the inserted row at runtime.
      const deleteHitsAliasedRow = await scanAndEval(
        "d1-insert-id-and-rowid",
        "SELECT id FROM slots WHERE slot = 1",
        "DELETE FROM slots WHERE id = 2",
        "INSERT OR IGNORE INTO slots (id, rowid, slot) VALUES (1, 2, 1)",
      );
      expect(deleteHitsAliasedRow.fact.mitigations).toEqual([]);
      expect(deleteHitsAliasedRow.fact.intervening_clear_unknown).toBe(true);
      expect(deleteHitsAliasedRow.results).toMatchObject([{ status: "unknown" }]);

      // Case B: SELECT WHERE id = 1 + INSERT (id, rowid, slot) VALUES (1, 2, 1) writes id=2, not 1 -> no unique_constraint.
      const mismatchedSameValues = await scanAndEval(
        "d1-same-values-rowid-overwrite",
        "SELECT id FROM slots WHERE id = 1",
        null,
        "INSERT INTO slots (id, rowid, slot) VALUES (1, 2, 1)",
      );
      expect(mismatchedSameValues.fact.mitigations).toEqual([]);
      expect(mismatchedSameValues.results).toMatchObject([{ status: "fail" }]);

      // Case C: UPDATE SET rowid = 2 where id = 1 can change `id` and allow re-inserting id = 1 (never noop_update).
      const updateRowidAlias = await scanAndEval(
        "d1-update-set-rowid",
        "SELECT id FROM slots WHERE id = 1",
        "UPDATE slots SET rowid = 2 WHERE id = 1",
        "INSERT OR IGNORE INTO slots (id, slot) VALUES (1, 1)",
      );
      expect(updateRowidAlias.fact.mitigations).toEqual([]);
      expect(updateRowidAlias.results).toMatchObject([{ status: "fail" }]);

      const updateRowidUnknownWhere = await scanAndEval(
        "d1-update-set-rowid-unknown",
        "SELECT id FROM slots WHERE id = 1",
        "UPDATE slots SET rowid = 2 WHERE note = 'x'",
        "INSERT OR IGNORE INTO slots (id, slot) VALUES (1, 1)",
      );
      expect(updateRowidUnknownWhere.fact.mitigations).toEqual([]);
      expect(updateRowidUnknownWhere.fact.intervening_clear_unknown).toBe(true);
      expect(updateRowidUnknownWhere.results).toMatchObject([{ status: "unknown" }]);

      // Positive control D: without rowid alias in INSERT, DELETE WHERE id = 2 remains disjoint from INSERT (id=1).
      const cleanDisjoint = await scanAndEval(
        "d1-clean-disjoint-id",
        "SELECT id FROM slots WHERE slot = 1",
        "DELETE FROM slots WHERE id = 2",
        "INSERT OR IGNORE INTO slots (id, slot) VALUES (1, 1)",
      );
      expect(cleanDisjoint.fact.mitigations).toContain("unique_constraint");
      expect(cleanDisjoint.results).toEqual([]);
    });
  });
});
