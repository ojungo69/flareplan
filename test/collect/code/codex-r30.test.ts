import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T06:30:00.000Z";
const SETTINGS = { project: "codex-r30" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-30 D1 conflict-key updates, Queue unreachable catch, tsconfig inline type imports & SQL DEFAULT VALUES findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr30-"));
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

  describe("R30-2 detects intervening UPDATEs modifying the conflict key or its rowid alias", () => {
    async function runD1(name: string, ddl: string, code: string) {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": ddl,
        "src/index.ts": code,
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const insertStmt = ofKind(snap.facts, "d1.statement").find((s) => s.op === "insert")!;
      const fact = ofKind(snap.facts, "d1.check-then-act").find(
        (f) => f.write_loc.line === insertStmt.loc.line && f.write_loc.column === insertStmt.loc.column,
      )!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      const allResults = d1CheckThenAct.evaluate({ ...m, code: snap });
      return { fact, results: allResults.filter((r) => r.subject === fact.key) };
    }

    it("marks unknown and strips mitigations when UPDATE changes id while INSERT OR IGNORE relies on fixed rowid with unpinned WHERE", async () => {
      const { fact, results } = await runD1(
        "r30-update-id-rowid-where",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot TEXT, note TEXT);",
        [
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT rowid FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("UPDATE slots SET id = 999 WHERE slot = ?").bind(slot).run();',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (rowid, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(fact.mitigations).toEqual([]);
      expect(fact.intervening_clear_unknown).toBe(true);
      expect(results).toMatchObject([{ status: "unknown" }]);
    });

    it("fails when unguarded UPDATE changes id and INSERT OR IGNORE relies on fixed rowid", async () => {
      const { fact, results } = await runD1(
        "r30-update-id-rowid-nowhere",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot TEXT, note TEXT);",
        [
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT rowid FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("UPDATE slots SET id = 999").run();',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (rowid, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(fact.mitigations).toEqual([]);
      expect(fact.intervening_clear_unknown).toBeUndefined();
      expect(results).toMatchObject([{ status: "fail" }]);
    });

    it("fails when UPDATE with matching WHERE changes INTEGER PRIMARY KEY id used by INSERT OR IGNORE", async () => {
      const { fact, results } = await runD1(
        "r30-update-id-matching-where",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot TEXT, note TEXT);",
        [
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("UPDATE slots SET id = 999 WHERE slot = ?").bind(slot).run();',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(fact.mitigations).toEqual([]);
      expect(results).toMatchObject([{ status: "fail" }]);
    });

    it("strips mitigations for columnless INSERT OR IGNORE and non-rowid UNIQUE key UPDATEs, plus unseen helpers", async () => {
      const columnless = await runD1(
        "r30-columnless-insert-update-id",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot TEXT, note TEXT);",
        [
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("UPDATE slots SET id = 999 WHERE slot = ?").bind(slot).run();',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (1, ?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(columnless.fact.mitigations).toEqual([]);
      expect(columnless.fact.intervening_clear_unknown).toBe(true);
      expect(columnless.results).toMatchObject([{ status: "unknown" }]);

      const nonRowid = await runD1(
        "r30-non-rowid-unique-update",
        "CREATE TABLE slots (slot TEXT, lock_key TEXT UNIQUE, note TEXT);",
        [
          "export async function claim(env: { DB: D1Database }, slot: string, lockKey: string, note: string) {",
          '  if (await env.DB.prepare("SELECT slot FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("UPDATE slots SET lock_key = \'moved\' WHERE slot = ?").bind(slot).run();',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (slot, lock_key, note) VALUES (?, ?, ?)").bind(slot, lockKey, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(nonRowid.fact.mitigations).toEqual([]);
      expect(nonRowid.results[0]!.status).not.toBe("pass");

      const unseen = await runD1(
        "r30-unseen-update-id",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot TEXT, note TEXT);",
        [
          "async function runStmt(stmt: D1PreparedStatement) { await stmt.run(); }",
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  const stmt = env.DB.prepare("UPDATE slots SET id = 999 WHERE slot = ?").bind(slot);',
          "  await runStmt(stmt);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      const helperHidden = await runD1(
        "r30-helper-conditional-update-id",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot TEXT, note TEXT);",
        [
          "async function maybeMove(env: { DB: D1Database }, slot: string, cond: boolean) {",
          '  if (cond) await env.DB.prepare("UPDATE slots SET id = 999 WHERE slot = ?").bind(slot).run();',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, note: string, cond: boolean) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          "  await maybeMove(env, slot, cond);",
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      );
      expect(unseen.fact.mitigations).toEqual([]);
      expect(unseen.fact.intervening_clear_unknown).toBe(true);
      expect(unseen.results).toMatchObject([{ status: "unknown" }]);
      expect(helperHidden.fact.mitigations).toEqual([]);
      expect(helperHidden.fact.intervening_clear_unknown).toBe(true);
      expect(helperHidden.results).toMatchObject([{ status: "unknown" }]);
    });

    it("positive controls: preserves checks_changes + on_conflict for non-key, self-assign, same-pinned-value and disjoint WHERE UPDATEs", async () => {
      const cases = [
        [
          "non-key column update",
          [
            "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
            '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
            '  await env.DB.prepare("UPDATE slots SET note = \'x\' WHERE slot = ?").bind(slot).run();',
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        ],
        [
          "self-assignment update",
          [
            "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
            '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
            '  await env.DB.prepare("UPDATE slots SET id = id WHERE slot = ?").bind(slot).run();',
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        ],
        [
          "update setting id to same pinned insert value",
          [
            "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
            '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = ?").bind(slot).first()) return false;',
            '  await env.DB.prepare("UPDATE slots SET id = 1 WHERE slot = ?").bind(slot).run();',
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, ?, ?)").bind(slot, note).run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        ],
        [
          "disjoint WHERE update",
          [
            "export async function claim(env: { DB: D1Database }, note: string) {",
            '  if (await env.DB.prepare("SELECT id FROM slots WHERE slot = 1").first()) return false;',
            '  await env.DB.prepare("UPDATE slots SET id = 999 WHERE slot = 2").run();',
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, slot, note) VALUES (1, 1, ?)").bind(note).run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        ],
      ] as const;
      for (const [label, code] of cases) {
        const { fact, results } = await runD1(
          `r30-upd-pos-${label.replace(/\W+/g, "-")}`,
          "CREATE TABLE slots (id INTEGER PRIMARY KEY, slot INT, note TEXT);",
          code,
        );
        expect(fact.mitigations, label).toEqual(["checks_changes", "on_conflict"]);
        expect(results, label).toEqual([]);
      }
    });
  });

  describe("R30-3 ignores ack inside unreachable catch blocks when try cannot throw", () => {
    async function evalQueue(name: string, indexTs: string) {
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
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
      const base = heuristicModel("notify-queue");
      const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
      return { consumer, results: queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] }) };
    }

    it.each([
      [
        "empty try catch calling ack helper",
        [
          "function ackHelper(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try {} catch { ackHelper(m); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "empty try catch calling m.ack() directly",
        [
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try {} catch { m.ack(); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "non-throwing const initializer in try block",
        [
          "function ackHelper(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { const x = 1; const y = x; void y; } catch { ackHelper(m); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "statically dead if (false) inside try block",
        [
          "function boom() { throw new Error('boom'); }",
          "function ackHelper(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { if (false) { boom(); } } catch { ackHelper(m); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "nested try whose throw is caught by inner empty catch",
        [
          "function ackHelper(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          '      try { try { throw new Error("x"); } catch {} } catch { ackHelper(m); }',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "helper with unreachable m.ack() after try { return; } catch {}",
        [
          "function ackLater(m: Message) {",
          "  try { return; } catch {}",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); ackLater(m); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try around await env.KV.put catching to ackHelper leaves normal path unacked",
        [
          "function ackHelper(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      try { await env.KV.put(m.id, "1"); } catch { ackHelper(m); }',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try around external call catching to m.ack() leaves normal path unacked",
        [
          "declare function mightThrow(): void;",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { mightThrow(); } catch { m.ack(); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try with member access catching to m.ack() leaves normal path unacked",
        [
          "declare const obj: { prop: string } | null;",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { const v = obj.prop; void v; } catch { m.ack(); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try with TDZ ReferenceError catching to m.ack() leaves normal path unacked",
        [
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { x; const x = 1; void x; } catch { m.ack(); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try with member access catching to early return skips trailing m.ack()",
        [
          "declare const obj: { prop: string } | null;",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { const v = obj.prop; void v; } catch { return; }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try with TDZ ReferenceError catching to early return skips trailing m.ack()",
        [
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { x; const x = 1; void x; } catch { return; }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try with external call catching to early return skips trailing m.ack()",
        [
          "declare function mightThrow(): void;",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { mightThrow(); } catch { return; }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("refuses per_message_ack and keeps queues.batch-redelivery unknown for %s", async (label, code) => {
      const { consumer, results } = await evalQueue(`r30-catch-neg-${label.replace(/\W+/g, "-")}`, code);
      expect(consumer.per_message_ack, label).toBe(false);
      expect(results, label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      [
        "try with throw catching to m.ack()",
        [
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          '      try { throw new Error("boom"); } catch { m.ack(); }',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "non-throwing try before catch { return; } still reaches trailing m.ack()",
        [
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      try { const v = 1; void v; } catch { return; }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("positive controls: preserves per_message_ack: true (%s)", async (label, code) => {
      const { consumer, results } = await evalQueue(`r30-catch-pos-${label.replace(/\W+/g, "-")}`, code);
      expect(consumer.per_message_ack, label).toBe(true);
      expect(results, label).toEqual([]);
    });
  });

  describe("R30-4 handles inline type-only imports/re-exports accurately with verbatimModuleSyntax and unknown build settings", () => {
    const multiSettings = ProjectSettings.parse({
      project: "codex-r30-verbatim",
      environments: {
        default: { account: "main", deployed: true },
        staging: { account: "main", deployed: true },
      },
      accounts: { main: { cf_profile: "default" } },
    });

    async function setupMultiEnv(name: string, extraFiles: Record<string, string>) {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/prod.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          env: {
            staging: {
              main: "src/staging.ts",
            },
          },
        }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export async function runRegister(env: { KV: KVNamespace }) {",
          '  return env.KV.get("k");',
          "}",
        ].join("\n"),
        "src/prod.ts": [
          'import { runRegister } from "./register";',
          "export default { fetch(_r: Request, env: { KV: KVNamespace }) { return runRegister(env); } };",
        ].join("\n"),
        ...extraFiles,
      });
      const snap = await buildCodeSnapshot(sub, multiSettings, NOW);
      const envUses = ofKind(snap.facts, "env.use").filter((f) => f.binding === "KV");
      const results = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap, settings: multiSettings }));
      return { sub, snap, envUses, results };
    }

    it("tracks inline type-only import and re-export when tsconfig sets verbatimModuleSyntax: true, while ignoring declaration-level import/export type", async () => {
      const imp = await setupMultiEnv("r30-vms-true-import", {
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(imp.snap, imp.envUses[0]!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);
      expect(imp.results.find((r) => r.subject === "staging.KV")).toMatchObject({ status: "fail" });

      const reexp = await setupMultiEnv("r30-vms-true-reexport", {
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/staging.ts": ['export { type T } from "./register";', "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(reexp.snap, reexp.envUses[0]!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);
      expect(reexp.results.find((r) => r.subject === "staging.KV")).toMatchObject({ status: "fail" });

      // Declaration-level `import type`, `export type`, `export type *` are erased even under verbatimModuleSyntax: true.
      for (const [label, stagingCode] of [
        ["import type", ['import type { T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n")],
        ["export type", ['export type { T } from "./register";', "export default { fetch() { return new Response('ok'); } };"].join("\n")],
        ["export type star", ['export type * from "./register";', "export default { fetch() { return new Response('ok'); } };"].join("\n")],
      ] as const) {
        const sub = join(dir, `r30-vms-decl-${label.replace(/\W+/g, "-")}`);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name: "decl-type-test",
            main: "src/staging.ts",
            kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          }),
          "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
          "src/register.ts": [
            "export type T = { ok: boolean };",
            "export async function runRegister(env: { KV: KVNamespace }) {",
            '  return env.KV.get("k");',
            "}",
          ].join("\n"),
          "src/staging.ts": stagingCode,
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        expect(snap.scope.examined, label).not.toContain("src/register.ts");
        expect(ofKind(snap.facts, "env.use"), label).toEqual([]);
      }
    });

    it("resolves extends, references, importsNotUsedAsValues and wrangler tsconfig override", async () => {
      const extended = await setupMultiEnv("r30-vms-extends", {
        "tsconfig.base.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(extended.snap, extended.envUses[0]!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);

      const overriddenFalse = await setupMultiEnv("r30-vms-override-false", {
        "tsconfig.base.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.json": JSON.stringify({ extends: "./tsconfig.base.json", compilerOptions: { verbatimModuleSyntax: false } }),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(overriddenFalse.snap, overriddenFalse.envUses[0]!).usedBy).toEqual(["src/prod.ts"]);
      expect(overriddenFalse.results.filter((r) => r.subject === "staging.KV")).toEqual([]);

      // Project references do not inherit compiler options into the referencing Worker compilation under esbuild/Wrangler.
      const referenced = await setupMultiEnv("r30-vms-references", {
        "tsconfig.worker.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.json": JSON.stringify({ files: [], references: [{ path: "./tsconfig.worker.json" }] }),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(referenced.snap, referenced.envUses[0]!).usedBy).toEqual(["src/prod.ts"]);
      expect(referenced.results.filter((r) => r.subject === "staging.KV")).toEqual([]);

      const preservedLegacy = await setupMultiEnv("r30-vms-legacy-preserve", {
        "tsconfig.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "preserve" } }),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(preservedLegacy.snap, preservedLegacy.envUses[0]!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);

      const preservedLegacyError = await setupMultiEnv("r30-vms-legacy-error", {
        "tsconfig.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "error" } }),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      expect(factReachability(preservedLegacyError.snap, preservedLegacyError.envUses[0]!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);

      // Custom wrangler tsconfig overrides root tsconfig.json.
      const subCustom = join(dir, "r30-wrangler-tsconfig");
      await writeFiles(subCustom, {
        "wrangler.jsonc": JSON.stringify({
          name: "r30-wrangler-tsconfig",
          main: "src/prod.ts",
          tsconfig: "tsconfig.worker.json",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          env: { staging: { main: "src/staging.ts" } },
        }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.worker.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/register.ts": ['export type T = { ok: boolean };', 'export function r(env: { KV: KVNamespace }) { return env.KV.get("k"); }'].join("\n"),
        "src/prod.ts": ['import { r } from "./register";', "export default { fetch(_x: Request, env: { KV: KVNamespace }) { return r(env); } };"].join("\n"),
        "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      const snapCustom = await buildCodeSnapshot(subCustom, multiSettings, NOW);
      expect(factReachability(snapCustom, ofKind(snapCustom.facts, "env.use")[0]!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);

      // Editing tsconfig.json changes CodeSnapshot.digest.
      await writeFile(join(extended.sub, "tsconfig.base.json"), JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }));
      const updatedSnap = await buildCodeSnapshot(extended.sub, multiSettings, NOW);
      expect(updatedSnap.digest).not.toBe(extended.snap.digest);
    });

    it("walks dependency and emits unknown (not false fail) when tsconfig cannot establish inline-type erasure", async () => {
      for (const [label, extra] of [
        ["missing tsconfig.json", {}],
        ["npm package extends", { "tsconfig.json": JSON.stringify({ extends: "@cloudflare/workers-tsconfig" }) }],
        ["malformed tsconfig.json", { "tsconfig.json": "{ not valid json" }],
      ] as const) {
        const { snap, envUses, results } = await setupMultiEnv(`r30-vms-unknown-${label.replace(/\W+/g, "-")}`, {
          ...extra,
          "src/staging.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
        });
        expect(snap.scope.examined, label).toContain("src/register.ts");
        expect(factReachability(snap, envUses[0]!).usedBy, label).toEqual(["src/prod.ts"]);
        expect(factReachability(snap, envUses[0]!).possibleUsedBy, label).toEqual(["src/staging.ts"]);
        expect(results.find((r) => r.subject === "staging.KV"), label).toMatchObject({
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "inline_type_import_unknown" }) })],
        });
      }

      // Single-entrypoint worker importing only via inline type when tsconfig is absent must still discover register.ts side effects/bindings.
      const subSingle = join(dir, "r30-unknown-single-entry");
      await writeFiles(subSingle, {
        "wrangler.jsonc": JSON.stringify({
          name: "single-unknown",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          'export function sideEffect(env: { KV: KVNamespace }) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": ['import { type T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      const snapSingle = await buildCodeSnapshot(subSingle, SETTINGS, NOW);
      expect(snapSingle.scope.examined).toContain("src/register.ts");
      const kvUse = ofKind(snapSingle.facts, "env.use")[0]!;
      expect(factReachability(snapSingle, kvUse).possibleUsedBy).toEqual(["src/index.ts"]);
      const singleRes = bindingDeclaredVsUsed.evaluate(detModel({ config: snapSingle.config!, code: snapSingle }));
      expect(singleRes.find((r) => r.subject === "default.KV")).toMatchObject({ status: "pass" });

      // Declaration-level `import type` with no tsconfig.json is still unconditionally erased.
      const subDecl = join(dir, "r30-decl-type-no-tsconfig");
      await writeFiles(subDecl, {
        "wrangler.jsonc": JSON.stringify({
          name: "decl-type-no-tsconfig",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        }),
        "src/register.ts": ['export type T = { ok: boolean };', 'export function r(env: { KV: KVNamespace }) { return env.KV.get("k"); }'].join("\n"),
        "src/index.ts": ['import type { T } from "./register";', "export const v: T = { ok: true };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      });
      const snapDecl = await buildCodeSnapshot(subDecl, SETTINGS, NOW);
      expect(snapDecl.scope.examined).not.toContain("src/register.ts");
      expect(ofKind(snapDecl.facts, "env.use")).toEqual([]);
    });
  });

  describe("R30-5 distinguishes SQL DEFAULT VALUES syntax from comments, string literals and quoted identifiers", () => {
    async function runInsertSql(name: string, ddl: string, insertSql: string) {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": ddl,
        "src/index.ts": [
          "export async function claim(env: { DB: D1Database }, note: string) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          `  const r = await env.DB.prepare(${JSON.stringify(insertSql)}).run();`,
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const insertStmt = ofKind(snap.facts, "d1.statement").find((s) => s.op === "insert")!;
      const fact = ofKind(snap.facts, "d1.check-then-act").find(
        (f) => f.write_loc.line === insertStmt.loc.line && f.write_loc.column === insertStmt.loc.column,
      )!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      const allResults = d1CheckThenAct.evaluate({ ...m, code: snap });
      return { fact, results: allResults.filter((r) => r.subject === fact.key) };
    }

    it("keeps checks_changes + on_conflict when DEFAULT VALUES appears only in a SQL comment, string literal or table identifier", async () => {
      const commentCase = await runInsertSql(
        "r30-default-values-comment",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        "INSERT OR IGNORE INTO slots /* DEFAULT VALUES */ VALUES (1, 'ok')",
      );
      expect(commentCase.fact.mitigations).toEqual(["checks_changes", "on_conflict"]);
      expect(commentCase.results).toEqual([]);

      const stringCase = await runInsertSql(
        "r30-default-values-string",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        "INSERT OR IGNORE INTO slots VALUES (1, 'DEFAULT VALUES')",
      );
      expect(stringCase.fact.mitigations).toEqual(["checks_changes", "on_conflict"]);
      expect(stringCase.results).toEqual([]);

      const subIdent = join(dir, "r30-default-values-ident");
      await writeFiles(subIdent, {
        "wrangler.jsonc": JSON.stringify({
          name: "r30-default-values-ident",
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": 'CREATE TABLE "default values" (id INTEGER PRIMARY KEY, note TEXT);',
        "src/index.ts": [
          "export async function claim(env: { DB: D1Database }, note: string) {",
          '  if (await env.DB.prepare(\'SELECT id FROM "default values" WHERE note = ?\').bind(note).first()) return false;',
          '  const r = await env.DB.prepare(\'INSERT OR IGNORE INTO "default values" VALUES (1, ?)\').bind(note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      const snapIdent = await buildCodeSnapshot(subIdent, SETTINGS, NOW);
      const identFact = ofKind(snapIdent.facts, "d1.check-then-act")[0]!;
      expect(identFact.mitigations).toEqual(["checks_changes", "on_conflict"]);
    });

    it("negative control: real DEFAULT VALUES (even with interleaved comments) strips conflict mitigations and fails", async () => {
      for (const [label, sql] of [
        ["plain DEFAULT VALUES", "INSERT OR IGNORE INTO slots DEFAULT VALUES"],
        ["commented DEFAULT VALUES", "INSERT OR IGNORE INTO slots /* a */ DEFAULT /* b */ VALUES"],
      ] as const) {
        const { fact, results } = await runInsertSql(
          `r30-real-${label.replace(/\W+/g, "-")}`,
          "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
          sql,
        );
        expect(fact.mitigations, label).toEqual([]);
        expect(results, label).toMatchObject([{ status: "fail" }]);
      }
    });
  });
});
