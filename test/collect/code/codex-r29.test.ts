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

const NOW = "2026-12-09T05:50:00.000Z";
const SETTINGS = { project: "codex-r29" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-29 destructured aliases, finally return overrides & type-only import edges findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr29-"));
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

  describe("R29-1 does not fold destructured or spread-aliased D1 key properties when mutated or escaped", () => {
    const runD1Case = async (name: string, bodyLines: string[], mode: "plain_unique" | "ignore_checked") => {
      const sub = join(dir, name);
      const insertStmt =
        mode === "plain_unique"
          ? [
              '  if (await env.DB.prepare("SELECT id FROM slots WHERE id = 42").first()) return false;',
              `  await env.DB.prepare("INSERT INTO slots (id, note) VALUES (?, ?)").bind(${name.includes("nested") ? "cfg.a.slot.id" : "cfg.slot.id"}, note).run();`,
              "  return true;",
            ]
          : [
              '  if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
              `  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(${name.includes("nested") ? "cfg.a.slot.id" : "cfg.slot.id"}, note).run();`,
              "  return r.meta.changes === 1;",
            ];
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        "src/index.ts": [
          "function mutate(_x: unknown) {}",
          "export async function claim(env: { DB: D1Database }, requestId: number, cond: boolean, note: string) {",
          ...bodyLines.map((l) => `  ${l}`),
          ...insertStmt,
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
        "object destructuring mutation",
        [
          "const cfg = { slot: { id: 42 } };",
          "const { slot } = cfg;",
          "slot.id = requestId;",
        ],
      ],
      [
        "renamed object destructuring mutation",
        [
          "const cfg = { slot: { id: 42 } };",
          "const { slot: s } = cfg;",
          "s.id = requestId;",
        ],
      ],
      [
        "nested destructuring mutation",
        [
          "const cfg = { a: { slot: { id: 42 } } };",
          "const { a: { slot } } = cfg;",
          "slot.id = requestId;",
        ],
      ],
      [
        "destructuring assignment pattern mutation",
        [
          "const cfg = { slot: { id: 42 } };",
          "let slot: { id: number };",
          "({ slot } = cfg);",
          "slot.id = requestId;",
        ],
      ],
      [
        "destructured alias handed to unknown call",
        [
          "const cfg = { slot: { id: 42 } };",
          "const { slot } = cfg;",
          "mutate(slot);",
        ],
      ],
      [
        "object spread shallow copy mutation",
        [
          "const cfg = { slot: { id: 42 } };",
          "const copy = { ...cfg };",
          "copy.slot.id = requestId;",
        ],
      ],
      [
        "conditional destructuring mutation",
        [
          "const cfg = { slot: { id: 42 } };",
          "const other = { slot: { id: 99 } };",
          "const { slot } = cond ? cfg : other;",
          "slot.id = requestId;",
        ],
      ],
      [
        "array destructuring mutation",
        [
          "const cfg = { slot: { id: 42 } };",
          "const [slot] = [cfg.slot];",
          "slot.id = requestId;",
        ],
      ],
    ])("withholds constant folding, unique_constraint and on_conflict for %s", async (label, setupLines) => {
      const plain = await runD1Case(`r29-destr-plain-${label.replace(/\W+/g, "-")}`, setupLines, "plain_unique");
      expect(plain.fact.same_value_columns, label).toBeUndefined();
      expect(plain.fact.mitigations, label).toEqual([]);
      expect(plain.results, label).toMatchObject([{ status: "fail" }]);

      const ignored = await runD1Case(`r29-destr-ign-${label.replace(/\W+/g, "-")}`, setupLines, "ignore_checked");
      expect(ignored.fact.mitigations, label).toEqual([]);
      expect(ignored.fact.conflict_default_unknown, label).toBe(true);
      expect(ignored.results, label).toMatchObject([{ status: "unknown" }]);
    });

    it("positive control: keeps constant folding when destructured property is only read", async () => {
      const { fact, results } = await runD1Case(
        "r29-destr-readonly",
        [
          "const cfg = { slot: { id: 42 } };",
          "const { slot } = cfg;",
          "const seen = slot.id;",
          "if (seen < 0) return false;",
        ],
        "ignore_checked",
      );
      expect(fact.mitigations).toContain("checks_changes");
      expect(fact.mitigations).toContain("on_conflict");
      expect(results).toEqual([]);
    });
  });

  describe("R29-2 does not count returned async ack or D1 settle when an enclosing finally overrides the return", () => {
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
        "async helper try { return ackLater(m); } finally { return; }",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "async function finish(m: Message) { try { return ackLater(m); } finally { return; } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "sync helper try { return ackLater(m); } finally { return; }",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "function finish(m: Message) { try { return ackLater(m); } finally { return; } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "loop break inside finally overriding return",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "function finish(m: Message) { for (let i = 0; i < 1; i++) { try { return ackLater(m); } finally { break; } } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "labeled break inside finally overriding return",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "function finish(m: Message) { outer: { try { return ackLater(m); } finally { break outer; } } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "throw inside finally overriding return",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          'function finish(m: Message) { try { return ackLater(m); } finally { throw new Error("override"); } }',
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); try { await finish(m); } catch {} } } };",
        ].join("\n"),
      ],
      [
        "queue() returning Promise.allSettled inside try { ... } finally { return; }",
        [
          "export default {",
          "  queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          '    try { return Promise.allSettled(batch.messages.map(async (m) => { await env.KV.put(m.id, "1"); await Promise.resolve(); m.ack(); })); } finally { return; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "async IIFE returned from try { ... } finally { return; }",
        [
          "function finish(m: Message) {",
          "  try { return (async () => { await Promise.resolve(); m.ack(); })(); } finally { return; }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); await finish(m); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try { return await ackLater(m); } finally { return; } swallows rejections from await",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "async function finish(m: Message) { try { return await ackLater(m); } finally { return; } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
    ])("refuses per_message_ack and keeps queues.batch-redelivery unknown for %s", async (label, code) => {
      const { consumer, results } = await evalQueue(`r29-fin-neg-${label.replace(/\W+/g, "-")}`, code);
      expect(consumer.per_message_ack, label).toBe(false);
      expect(results, label).toMatchObject([{ status: "unknown", actions: [expect.any(Object)] }]);
    });

    it.each([
      [
        "try { return ackLater(m); } finally { console.log('done'); }",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "async function finish(m: Message) { try { return ackLater(m); } finally { console.log('done'); } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "try { return ackLater(m); } finally with inner loop break",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "async function finish(m: Message) { try { return ackLater(m); } finally { for (const x of [1]) { if (x) break; } } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "try { return ackLater(m); } finally with inner arrow return",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "async function finish(m: Message) { try { return ackLater(m); } finally { const f = () => { return 1; }; f(); } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
      [
        "try { return await ackLater(m); } finally { console.log('done'); }",
        [
          "async function ackLater(m: Message) { await Promise.resolve(); m.ack(); }",
          "async function finish(m: Message) { try { return await ackLater(m); } finally { console.log('done'); } }",
          "export default { async queue(batch: MessageBatch, env: { KV: KVNamespace }) { for (const m of batch.messages) { await env.KV.put(m.id, '1'); await finish(m); } } };",
        ].join("\n"),
      ],
    ])("positive controls: keeps per_message_ack: true for %s", async (label, code) => {
      const { consumer, results } = await evalQueue(`r29-fin-pos-${label.replace(/\W+/g, "-")}`, code);
      expect(consumer.per_message_ack, label).toBe(true);
      expect(results, label).toEqual([]);
    });

    it("D1 settledAtReturn does not treat try { return env.DB...run(); } finally { return; } awaited before SELECT as settled", async () => {
      const sub = join(dir, "r29-d1-finally-return");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "r29-d1-finally-return",
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE slots (slot TEXT PRIMARY KEY, note TEXT);",
        "src/index.ts": [
          "function clearLater(env: { DB: D1Database }, slot: string) {",
          '  try { return env.DB.prepare("DELETE FROM slots WHERE slot = ?").bind(slot).run(); } finally { return; }',
          "}",
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          "  await clearLater(env, slot);",
          '  if (await env.DB.prepare("SELECT slot FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  const r = await env.DB.prepare("INSERT INTO slots (slot, note) VALUES (?, ?) ON CONFLICT DO NOTHING").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
      expect(fact.mitigations).toEqual([]);
      expect(fact.intervening_clear_unknown).toBe(true);
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      expect(d1CheckThenAct.evaluate({ ...m, code: snap })).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R29-3 ignores inline type-only import/export specifiers when attributing env.use across entrypoints", () => {
    const multiSettings = ProjectSettings.parse({
      project: "codex-r29-type-imports",
      environments: {
        default: { account: "main", deployed: true },
        staging: { account: "main", deployed: true },
      },
      accounts: { main: { cf_profile: "default" } },
    });

    async function scanMultiEnv(name: string, stagingCode: string) {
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
        "tsconfig.json": JSON.stringify({ compilerOptions: {} }),
        "src/helper.ts": [
          "export type Job = { id: string };",
          "export type Meta = { version: number };",
          "export async function runHelper(env: { KV: KVNamespace }) {",
          '  return env.KV.get("k");',
          "}",
        ].join("\n"),
        "src/prod.ts": [
          'import { runHelper } from "./helper";',
          "export default { fetch(_r: Request, env: { KV: KVNamespace }) { return runHelper(env); } };",
        ].join("\n"),
        "src/staging.ts": stagingCode,
      });
      const snap = await buildCodeSnapshot(sub, multiSettings, NOW);
      const envUses = ofKind(snap.facts, "env.use").filter((f) => f.binding === "KV");
      const results = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap, settings: multiSettings }));
      return { snap, envUses, results };
    }

    it.each([
      [
        "inline single type specifier import",
        ['import { type Job } from "./helper";', "export const x: Job = { id: '1' };", "export default { fetch() { return new Response(x.id); } };"].join("\n"),
      ],
      [
        "inline multiple type specifiers import",
        ['import { type Job, type Meta } from "./helper";', "export const x: [Job, Meta] = [{ id: '1' }, { version: 1 }];", "export default { fetch() { return new Response(x[0].id); } };"].join("\n"),
      ],
      [
        "inline type-only re-export",
        ['export { type Job } from "./helper";', "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      ],
    ])("does not attribute helper KV usage to staging for %s", async (label, stagingCode) => {
      const { snap, envUses, results } = await scanMultiEnv(`r29-type-only-${label.replace(/\W+/g, "-")}`, stagingCode);
      expect(factReachability(snap, envUses[0]!).usedBy, label).toEqual(["src/prod.ts"]);
      expect(results.filter((r) => r.subject === "staging.KV"), label).toEqual([]);
    });

    it.each([
      [
        "mixed type and value specifiers import",
        ['import { type Job, runHelper } from "./helper";', "export const run = runHelper;", "export type { Job };", "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      ],
      [
        "side-effect import",
        ['import "./helper";', "export default { fetch() { return new Response('ok'); } };"].join("\n"),
      ],
    ])("positive controls: still attributes helper KV usage to staging for %s", async (label, stagingCode) => {
      const { snap, envUses, results } = await scanMultiEnv(`r29-runtime-${label.replace(/\W+/g, "-")}`, stagingCode);
      expect(factReachability(snap, envUses[0]!).usedBy, label).toEqual(["src/prod.ts", "src/staging.ts"]);
      expect(results.find((r) => r.subject === "staging.KV"), label).toMatchObject({ status: "fail" });
    });
  });
});
