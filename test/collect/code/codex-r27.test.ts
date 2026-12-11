import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted, configEntrypoints } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T04:45:00.000Z";
const SETTINGS = { project: "codex-r27" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-27 queue Promise.all, columnless INSERT PK, POSIX backslash paths & KV options findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr27-"));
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

  async function scanQueue(name: string, indexTs: string) {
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
  }

  function evalBatch(snap: Awaited<ReturnType<typeof scanQueue>>) {
    const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
    const base = heuristicModel("notify-queue");
    const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
    return queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
  }

  describe("R27-1 does not treat Promise.all early rejection as settled per-message ack", () => {
    it.each([
      [
        "direct m.ack() inside Promise.all(batch.messages.map(...))",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    await Promise.all(batch.messages.map(async (m) => { await env.KV.put(m.id, "1"); await Promise.resolve(); m.ack(); }));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "helper ack inside Promise.all(batch.messages.map(...))",
        [
          "function ackMsg(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    await Promise.all(batch.messages.map(async (m) => { await env.KV.put(m.id, "1"); ackMsg(m); }));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "queue() returning Promise.all(batch.messages.map(...))",
        [
          "export default {",
          "  queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    return Promise.all(batch.messages.map(async (m) => { await env.KV.put(m.id, "1"); m.ack(); }));',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("refuses per_message_ack and keeps queues.batch-redelivery unknown for %s", async (label, code) => {
      const snap = await scanQueue(`r27-pall-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(false);
      expect(evalBatch(snap), label).toMatchObject([{ status: "unknown", actions: [expect.any(Object)] }]);
    });

    it.each([
      [
        "direct m.ack() inside Promise.allSettled(batch.messages.map(...))",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    await Promise.allSettled(batch.messages.map(async (m) => { try { await env.KV.put(m.id, "1"); await Promise.resolve(); m.ack(); } catch { m.retry(); } }));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "helper ack inside Promise.allSettled(batch.messages.map(...))",
        [
          "function ackMsg(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    await Promise.allSettled(batch.messages.map(async (m) => { try { await env.KV.put(m.id, "1"); ackMsg(m); } catch { m.retry(); } }));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "queue() returning Promise.allSettled(batch.messages.map(...))",
        [
          "export default {",
          "  queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    return Promise.allSettled(batch.messages.map(async (m) => { try { await env.KV.put(m.id, "1"); m.ack(); } catch { m.retry(); } }));',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("keeps per_message_ack: true for %s", async (label, code) => {
      const snap = await scanQueue(`r27-psettled-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
      expect(evalBatch(snap), label).toEqual([]);
    });
  });

  describe("R27-2 resolves positional INTEGER PRIMARY KEY in columnless INSERT OR IGNORE", () => {
    const runD1Case = async (name: string, ddl: string, bodyLines: string[]) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": ddl,
        "src/index.ts": [
          "export async function claim(env: { DB: D1Database }, id: number | null, note: string) {",
          ...bodyLines.map((l) => `  ${l}`),
          "}",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
    };

    it.each([
      [
        "first column INTEGER PRIMARY KEY with constant 1",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (1, ?)").bind(note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "non-first column INTEGER PRIMARY KEY with constant 1",
        "CREATE TABLE slots (note TEXT, id INTEGER PRIMARY KEY);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, 1)").bind(note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "generated column skipped when mapping positional values",
        "CREATE TABLE slots (gen TEXT GENERATED ALWAYS AS (note) VIRTUAL, id INTEGER PRIMARY KEY, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (1, ?)").bind(note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "RENAME COLUMN preserves PK position",
        "CREATE TABLE slots (note TEXT, id INTEGER PRIMARY KEY); ALTER TABLE slots RENAME COLUMN id TO pk_id;",
        [
          'if (await env.DB.prepare("SELECT pk_id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, 1)").bind(note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "guarded non-null variable matching SELECT and positional PK",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        [
          "if (id == null) return false;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE id = ?").bind(id).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, ?)").bind(id, note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
    ])("keeps checks_changes and on_conflict for %s", async (label, ddl, bodyLines) => {
      const { fact, results } = await runD1Case(`r27-pos-pk-ok-${label.replace(/\W+/g, "-")}`, ddl, bodyLines);
      expect(fact.mitigations, label).toContain("checks_changes");
      expect(fact.mitigations, label).toContain("on_conflict");
      expect(results, label).toEqual([]);
    });

    it.each([
      [
        "unguarded nullable PK param in columnless INSERT",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, ?)").bind(id, note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "expression value in positional PK slot",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (abs(1), ?)").bind(note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "multi-row columnless INSERT OR IGNORE",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (1, ?), (2, ?)").bind(note, note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
    ])("leaves conflict_default_unknown (status unknown, never fail) for %s", async (label, ddl, bodyLines) => {
      const { fact, results } = await runD1Case(`r27-pos-pk-unk-${label.replace(/\W+/g, "-")}`, ddl, bodyLines);
      expect(fact.mitigations, label).toEqual([]);
      expect(fact.conflict_default_unknown, label).toBe(true);
      expect(results, label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      [
        "SQL literal NULL in positional PK",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (NULL, ?)").bind(note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "bound JS null in positional PK",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, ?)").bind(null, note).run();',
          "return r.meta.changes === 1;",
        ],
      ],
      [
        "INSERT OR IGNORE ... DEFAULT VALUES with INTEGER PRIMARY KEY DEFAULT 42",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42);",
        [
          'if (await env.DB.prepare("SELECT id FROM slots WHERE id = 1").first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots DEFAULT VALUES").run();',
          "return r.meta.changes === 1;",
        ],
      ],
    ])("still fails when columnless INSERT is known to pass NULL or DEFAULT VALUES (%s)", async (label, ddl, bodyLines) => {
      const { fact, results } = await runD1Case(`r27-pos-pk-fail-${label.replace(/\W+/g, "-")}`, ddl, bodyLines);
      expect(fact.mitigations, label).toEqual([]);
      expect(fact.conflict_default_unknown, label).toBeUndefined();
      expect(results, label).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R27-3 preserves backslashes in relative POSIX config paths", () => {
    it.each([
      ["root config", "wrangler.jsonc", "src\\index.ts", "src/index.ts", "src\\index.ts"],
      ["subdirectory config", "apps/api/wrangler.jsonc", "src\\index.ts", "apps/api/src/index.ts", "apps/api/src\\index.ts"],
    ])("does not resolve %s main with backslash to forward-slash file", async (_label, cfgPath, mainRel, forwardFile, expectedEntry) => {
      const sub = join(dir, `posix-bs-${expectedEntry.replace(/\W+/g, "-")}`);
      await writeFiles(sub, {
        [cfgPath]: JSON.stringify({
          name: "api",
          main: mainRel,
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          durable_objects: { bindings: [{ name: "DO", class_name: "MyDO" }] },
          exports: { MyDO: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        [forwardFile]: [
          "export class MyDO {}",
          "export default {",
          "  async fetch(_req: Request, env: { KV: KVNamespace }) {",
          '    return new Response(await env.KV.get("k"));',
          "  },",
          "};",
        ].join("\n"),
      });

      const cfg = (await loadProjectConfig(sub, SETTINGS)).config;
      expect(configEntrypoints(cfg)).toEqual([expectedEntry]);

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.scope.examined).not.toContain(forwardFile);
      expect(snap.scope.not_examined).toContainEqual({ item: `${cfgPath}#main`, reason: "not_configured" });
      expect(codeSnapshotUntrusted(snap)).toContainEqual({
        source: `${cfgPath}#main`,
        provenance: "observed",
        text: mainRel,
      });

      const bRes = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap }));
      expect(bRes.some((r) => r.subject === "default.KV" && r.status === "pass")).toBe(false);

      const doRes = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap.config!, code: snap });
      expect(doRes).toContainEqual(
        expect.objectContaining({
          subject: "durable_objects.bindings[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
        }),
      );
    });

    it("does not resolve migrations_dir containing backslash to forward-slash directory", async () => {
      const sub = join(dir, "posix-bs-migrations");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "api",
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: "db\\migrations" }],
        }),
        "db/migrations/0001_init.sql": "CREATE TABLE slots (slot TEXT PRIMARY KEY, note TEXT);\n",
        "src/index.ts": [
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT slot FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  const r = await env.DB.prepare("INSERT INTO slots (slot, note) VALUES (?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.scope.not_examined).toContainEqual({ item: "db\\migrations", reason: "not_configured" });
      expect(snap.unique_constraints).toEqual([]);
      const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
      expect(fact.mitigations).toEqual([]);
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      // The configured directory is missing, so not read: unknown, never fail, and it asks for that directory (decision 22).
      const [result] = d1CheckThenAct.evaluate({ ...m, config: snap.config!, code: snap });
      expect(result).toMatchObject({ status: "unknown" });
      expect(result!.actions.map((a) => [a.why.template, a.why.params])).toContainEqual(["d1_migrations_dir_missing", { env_index: 0, config_path: "d1_databases[0].migrations_dir" }]);
    });
  });

  describe("R27-4 keeps literal KV cacheTtl when a primitive property of options is read/logged", () => {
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
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const fact = ofKind(snap.facts, "kv.flag-read")[0]!;
      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: { ...base.requirements[0]!.input, semantics: { max_propagation_seconds: 90 }, links: { code: [fact.key] } },
      };
      const results = kvFlagPropagation.evaluate({ ...base, config: snap.config!, code: snap, requirements: [req] });
      return { fact, results };
    };

    it.each([
      [
        "direct console.log(options.cacheTtl)",
        [
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const options = { cacheTtl: 120 };",
          "    console.log(options.cacheTtl);",
          '    return new Response(String(await env.FLAGS.get("kill", options)));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "primitive property stored in local then logged, plus post-read mutation",
        [
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const options = { cacheTtl: 120 };",
          "    const ttl = options.cacheTtl;",
          "    console.log(ttl);",
          '    const v = await env.FLAGS.get("kill", options);',
          "    options.cacheTtl = 30;",
          "    return new Response(String(v));",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "nested literal object primitive leaf logged before read",
        [
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const nested = { inner: { cacheTtl: 120 }, cacheTtl: 120 };",
          "    console.log(nested.inner.cacheTtl);",
          '    return new Response(String(await env.FLAGS.get("kill", nested)));',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("preserves cache_ttl_seconds: 120 and fails 90s requirement for %s", async (label, code) => {
      const { fact, results } = await scanKv(`r27-kv-ok-${label.replace(/\W+/g, "-")}`, code);
      expect(fact.cache_ttl_seconds, label).toBe(120);
      expect(results, label).toMatchObject([{ status: "fail" }]);
    });

    it.each([
      [
        "whole options object passed to helper",
        [
          "function logObj(x: unknown) { console.log(x); }",
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const options = { cacheTtl: 120 };",
          "    logObj(options);",
          '    return new Response(String(await env.FLAGS.get("kill", options)));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "nested object reference passed to helper",
        [
          "function logObj(x: unknown) { console.log(x); }",
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const options = { cacheTtl: 120, nested: { a: 1 } };",
          "    logObj(options.nested);",
          '    return new Response(String(await env.FLAGS.get("kill", options)));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "getter property logged before read",
        [
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const options = { get cacheTtl() { return 120; } };",
          "    console.log(options.cacheTtl);",
          '    return new Response(String(await env.FLAGS.get("kill", options)));',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "direct property mutation before read",
        [
          "export default {",
          "  async fetch(_r: Request, env: { FLAGS: KVNamespace }) {",
          "    const options = { cacheTtl: 120 };",
          "    options.cacheTtl = 30;",
          "    console.log(options.cacheTtl);",
          '    return new Response(String(await env.FLAGS.get("kill", options)));',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("invalidates cache_ttl_seconds when %s", async (label, code) => {
      const { fact, results } = await scanKv(`r27-kv-unk-${label.replace(/\W+/g, "-")}`, code);
      expect(fact.cache_ttl_seconds, label).toBeNull();
      expect(results, label).toMatchObject([{ status: "unknown" }]);
    });
  });
});
