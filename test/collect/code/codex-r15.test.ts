import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { bindingDeclaredVsUsed, configMainUntrusted } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { configQueueUntrusted, queuesConsumerDlq } from "../../../src/rules/queues-consumer-dlq.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r15" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-15 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr15-"));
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

  describe("R15-2 D1 hoisted var before initialization and R15-3 D1 foreign key cascading deletes/updates", () => {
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

    it("R15-2 does not fold branches or infer nonNull from a hoisted var whose initializer runs after the read", async () => {
      const schema = "CREATE TABLE bookings (slot INTEGER NOT NULL UNIQUE, user TEXT);\n";

      const inlineHoisted = await scanAndEval("var-hoisted-inline", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": [
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  if (!skip) { await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run(); }',
          "  var skip = true;",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      expect(inlineHoisted.fact.mitigations).toEqual([]);
      expect(inlineHoisted.fact.intervening_clear_unknown).toBe(true);
      expect(inlineHoisted.results).toMatchObject([{ status: "unknown" }]);

      const conditionalHoisted = await scanAndEval("var-hoisted-conditional", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": [
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string, cond: boolean) {",
          "  if (cond) { var skip = true; }",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  if (!skip) { await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run(); }',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      expect(conditionalHoisted.fact.mitigations).toEqual([]);
      expect(conditionalHoisted.fact.intervening_clear_unknown).toBe(true);
      expect(conditionalHoisted.results).toMatchObject([{ status: "unknown" }]);

      const helperHoisted = await scanAndEval("var-hoisted-helper", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": [
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          "  await maybeClear(env, slot);",
          "  var skip = true;",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "  async function maybeClear(e: { DB: D1Database }, s: number) {",
          '    if (!skip) { await e.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(s).run(); }',
          "  }",
          "}",
        ].join("\n"),
      });
      expect(helperHoisted.fact.mitigations).toEqual([]);
      expect(helperHoisted.fact.intervening_clear_unknown).toBe(true);
      expect(helperHoisted.results).toMatchObject([{ status: "unknown" }]);

      // Hoisted var used as a bind value on nullable UNIQUE column must not count as non_null before initialization.
      const nonNullHoisted = await scanAndEval("var-hoisted-nonnull", {
        "migrations/0001_init.sql": "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT);\n",
        "src/index.ts": [
          "export async function reserve(env: { DB: D1Database }, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          '  var slot = "one";',
          "  return true;",
          "}",
        ].join("\n"),
      });
      expect(nonNullHoisted.fact.non_null_columns ?? []).toEqual([]);
      expect(nonNullHoisted.fact.mitigations).not.toContain("unique_constraint");

      // Positive control: var initialized before the read in the same block still proves !skip is dead.
      const initializedFirst = await scanAndEval("var-init-before", {
        "migrations/0001_init.sql": schema,
        "src/index.ts": [
          "export async function reserve(env: { DB: D1Database }, slot: number, user: string) {",
          "  var skip = true;",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  if (!skip) { await env.DB.prepare("DELETE FROM bookings WHERE slot = ?").bind(slot).run(); }',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      expect(initializedFirst.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(initializedFirst.results).toEqual([]);
    });

    it("R15-3 marks disjoint DELETE/UPDATE unknown when self-referential or parent ON DELETE/UPDATE cascade actions exist", async () => {
      const workerInsert = (betweenSql: string) =>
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

      const selfCascadeDelete = await scanAndEval("fk-self-delete-cascade", {
        "migrations/0001_init.sql":
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES reservations(id) ON DELETE CASCADE, slot INTEGER NOT NULL UNIQUE, note TEXT);\n",
        "src/index.ts": workerInsert("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(selfCascadeDelete.fact.mitigations).toEqual([]);
      expect(selfCascadeDelete.fact.intervening_clear_unknown).toBe(true);
      expect(selfCascadeDelete.results).toMatchObject([{ status: "unknown" }]);

      const selfTableSetNull = await scanAndEval("fk-self-table-set-null", {
        "migrations/0001_init.sql":
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, parent_id INTEGER, slot INTEGER NOT NULL UNIQUE, note TEXT, FOREIGN KEY (parent_id) REFERENCES reservations(id) ON DELETE SET NULL);\n",
        "src/index.ts": workerInsert("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(selfTableSetNull.fact.mitigations).toEqual([]);
      expect(selfTableSetNull.fact.intervening_clear_unknown).toBe(true);
      expect(selfTableSetNull.results).toMatchObject([{ status: "unknown" }]);

      const selfUpdateCascade = await scanAndEval("fk-self-update-cascade", {
        "migrations/0001_init.sql":
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES reservations(id) ON UPDATE CASCADE, slot INTEGER NOT NULL UNIQUE, note TEXT);\n",
        "src/index.ts": workerInsert("UPDATE reservations SET id = 99 WHERE slot = 2"),
      });
      expect(selfUpdateCascade.fact.mitigations).toEqual([]);
      expect(selfUpdateCascade.fact.intervening_clear_unknown).toBe(true);
      expect(selfUpdateCascade.results).toMatchObject([{ status: "unknown" }]);

      const crossTableDeleteCascade = await scanAndEval("fk-cross-table-delete-cascade", {
        "migrations/0001_init.sql": [
          "CREATE TABLE parents (id INTEGER PRIMARY KEY);",
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) ON DELETE CASCADE, slot INTEGER NOT NULL UNIQUE, note TEXT);",
        ].join("\n"),
        "src/index.ts": workerInsert("DELETE FROM parents WHERE id = 2"),
      });
      expect(crossTableDeleteCascade.fact.mitigations).toEqual([]);
      expect(crossTableDeleteCascade.fact.intervening_clear_unknown).toBe(true);
      expect(crossTableDeleteCascade.results).toMatchObject([{ status: "unknown" }]);

      // Positive control: ON DELETE RESTRICT / NO ACTION cannot cascade-delete a child row.
      const restrictFk = await scanAndEval("fk-self-delete-restrict", {
        "migrations/0001_init.sql":
          "CREATE TABLE reservations (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES reservations(id) ON DELETE RESTRICT ON UPDATE NO ACTION, slot INTEGER NOT NULL UNIQUE, note TEXT);\n",
        "src/index.ts": workerInsert("DELETE FROM reservations WHERE slot = 2"),
      });
      expect(restrictFk.fact.mitigations).toEqual(expect.arrayContaining(["checks_changes", "on_conflict", "unique_constraint"]));
      expect(restrictFk.fact.intervening_clear_unknown).toBeUndefined();
      expect(restrictFk.results).toEqual([]);
    });
  });

  describe("R15-4 Queue object and Worker `this` mutation/escape invalidates per_message_ack", () => {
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

    it("refuses per_message_ack when methods write this.* or escape `this`, while still tracking side effects", async () => {
      const directThisWrite = await scanQueue(
        "queue-this-write",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const hooks = {",
          "      disable() { this.ack = () => {}; },",
          "      ack(m: Message<unknown>) { m.ack(); },",
          "    };",
          "    hooks.disable();",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      hooks.ack(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(directThisWrite.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(directThisWrite)).toMatchObject([{ status: "unknown" }]);

      const shorthandThisWrite = await scanQueue(
        "queue-shorthand-this-write",
        [
          "function disable(this: { ack: (m: Message<unknown>) => void }) { this.ack = () => {}; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const hooks = {",
          "      disable,",
          "      ack(m: Message<unknown>) { m.ack(); },",
          "    };",
          "    hooks.disable();",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      hooks.ack(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(shorthandThisWrite.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(shorthandThisWrite)).toMatchObject([{ status: "unknown" }]);

      const thisEscapeObjAssign = await scanQueue(
        "queue-this-object-assign",
        [
          "export default {",
          "  disable() { Object.assign(this, { ack: () => {} }); },",
          "  ack(m: Message<unknown>) { m.ack(); },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    this.disable();",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      this.ack(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(thisEscapeObjAssign.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(thisEscapeObjAssign)).toMatchObject([{ status: "unknown" }]);

      const withSideEffect = await scanQueue(
        "queue-this-mutated-side-effect",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    const hooks = {",
          "      disable() { this.run = async () => {}; },",
          '      async run(m: Message<unknown>) { await fetch("https://example.com"); m.ack(); },',
          "    };",
          "    hooks.disable();",
          "    for (const msg of batch.messages) {",
          "      await hooks.run(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(withSideEffect.facts, "queue.consumer")[0]).toMatchObject({
        per_message_ack: false,
        side_effects: ["external_fetch"],
      });

      // Positive control: read-only `this` usage keeps per_message_ack: true.
      const readOnlyThis = await scanQueue(
        "queue-this-readonly",
        [
          "export default {",
          '  tag: "v1",',
          "  finish(m: Message<unknown>) {",
          "    void this.tag; m.ack();",
          "  },",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const hooks = {",
          '      label: "ok",',
          "      read() { return this.label; },",
          "      ack(m: Message<unknown>) { void hooks.read(); m.ack(); },",
          "    };",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      if (batch.messages.length > 0) hooks.ack(msg);",
          "      else this.finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(readOnlyThis.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(readOnlyThis)).toEqual([]);
    });
  });

  describe("R15-5 Named [env.default] uses env.default path in configQueueUntrusted and configMainUntrusted", () => {
    it("emits env.default paths (not top-level paths) for named [env.default] at index >= 1", async () => {
      const subQueue = join(dir, "named-default-queue");
      await writeFiles(subQueue, {
        "wrangler.json": JSON.stringify({
          name: "app",
          queues: { consumers: [{ queue: "top-q", dead_letter_queue: "top-dlq" }] },
          env: {
            default: {
              queues: { consumers: [{ queue: "env-q" }] },
            },
          },
        }),
      });
      const loadedQ = await loadProjectConfig(subQueue, SETTINGS);
      const mQ = { ...heuristicModel("notify-queue"), config: loadedQ.config!, requirements: [] };
      const resQ = queuesConsumerDlq.evaluate(mQ);
      const uQ = configQueueUntrusted(mQ, resQ.flatMap((r) => r.actions));
      expect(uQ).toContainEqual({
        source: "config wrangler.json#environments[1].queues.consumers[0].wrangler_path",
        provenance: "observed",
        text: "env.default.queues.consumers[0]",
      });
      expect(uQ).not.toContainEqual({
        source: "config wrangler.json#environments[1].queues.consumers[0].wrangler_path",
        provenance: "observed",
        text: "queues.consumers[0]",
      });

      const subMain = join(dir, "named-default-main");
      await writeFiles(subMain, {
        "cloudflare.config.ts": [
          'const pick = () => "src/dyn.ts";',
          "export default {",
          '  name: "app",',
          '  main: "src/index.ts",',
          "  env: {",
          "    default: { main: pick() },",
          "  },",
          "};",
        ].join("\n"),
        "src/index.ts": 'export default { fetch() { return new Response("ok"); } };\n',
      });
      const snapM = await buildCodeSnapshot(subMain, SETTINGS, NOW);
      const mM = detModel({ config: snapM.config!, code: snapM });
      const resM = bindingDeclaredVsUsed.evaluate(mM);
      const uM = configMainUntrusted(mM, resM.flatMap((r) => r.actions));
      expect(uM).toContainEqual({
        source: "config cloudflare.config.ts#environments[1].main.wrangler_path",
        provenance: "observed",
        text: "env.default.main",
      });
      expect(uM).toContainEqual({
        source: "config cloudflare.config.ts#environments[1].main.env",
        provenance: "observed",
        text: "default",
      });
    });
  });
});
