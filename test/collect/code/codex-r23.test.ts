import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { bindingDeclaredVsUsed, configMainUntrusted } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration, doClassUntrusted } from "../../../src/rules/do-class-declaration.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T00:00:00.000Z";
const SETTINGS = { project: "codex-r23" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-23 code & rule findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr23-"));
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

  async function scanQueue(name: string, indexTs: string, extraFiles: Record<string, string> = {}) {
    const sub = join(dir, name);
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name,
        main: "src/index.ts",
        kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        queues: { consumers: [{ queue: "jobs" }] },
      }),
      "src/index.ts": indexTs,
      ...extraFiles,
    });
    return buildCodeSnapshot(sub, SETTINGS, NOW);
  }

  function evalBatch(snap: Awaited<ReturnType<typeof scanQueue>>) {
    const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
    const base = heuristicModel("notify-queue");
    const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
    return queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
  }

  describe("R23-1 requires per-message ack in every side-effecting message loop", () => {
    it("flags consumers when one side-effecting or incomplete message loop lacks ack even if another loop acks", async () => {
      const twoKvLoopsOneAck = await scanQueue(
        "r23-two-kv-loops-one-ack",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(`a:${m.id}`, "1"); }',
          '    for (const m of batch.messages) { await env.KV.put(`b:${m.id}`, "1"); finish(m); }',
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(twoKvLoopsOneAck.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(twoKvLoopsOneAck)).toMatchObject([{ status: "unknown" }]);

      const unseenFirstLoop = await scanQueue(
        "r23-unseen-first-loop",
        [
          'import { externalWork } from "./ext";',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) { await externalWork(m.body); }",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
        { "src/ext.ts": "export async function externalWork(_x: unknown) {}\n" },
      );
      expect(ofKind(unseenFirstLoop.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(unseenFirstLoop)).toMatchObject([{ status: "unknown" }]);

      const destructuringLoop = await scanQueue(
        "r23-destructuring-loop",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const { id } of batch.messages) { await env.KV.put(id, "1"); }',
          "    for (const m of batch.messages) { m.ack(); }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(destructuringLoop.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(destructuringLoop)).toMatchObject([{ status: "unknown" }]);

      const unawaitedForEachLoop = await scanQueue(
        "r23-unawaited-foreach-loop",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    batch.messages.forEach(async (m) => { await env.KV.put(m.id, "1"); m.ack(); });',
          '    for (const m of batch.messages) { await env.KV.put(`b:${m.id}`, "2"); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(unawaitedForEachLoop.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(unawaitedForEachLoop)).toMatchObject([{ status: "unknown" }]);
    });

    it("positive controls: accepts when every side-effecting loop acks or an earlier loop has no side effects", async () => {
      const bothAck = await scanQueue(
        "r23-both-loops-ack",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(`a:${m.id}`, "1"); m.ack(); }',
          '    for (const m of batch.messages) { await env.KV.put(`b:${m.id}`, "1"); finish(m); }',
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(bothAck.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(bothAck)).toEqual([]);

      const pureLogFirst = await scanQueue(
        "r23-pure-first-loop",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) { console.log(m.id); }",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(pureLogFirst.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(pureLogFirst)).toEqual([]);
    });
  });

  describe("R23-2 stops reachability after always-throwing calls before ack()", () => {
    it.each([
      [
        "sync throwing helper before ack inside helper",
        [
          'function fail(): never { throw new Error("boom"); }',
          "function acknowledge(m: Message<unknown>) { fail(); m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); acknowledge(m); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "chained throwing helper before direct ack in loop",
        [
          'function inner(): never { throw new Error("boom"); }',
          "function outer(): never { inner(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); outer(); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "statically throwing conditional helper",
        [
          'function guard(ok: boolean) { if (!ok) throw new Error("bad"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); guard(false); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "awaited async throwing helper",
        [
          'async function asyncFail(): Promise<never> { throw new Error("async"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); await asyncFail(); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "throwing call in logical OR before ack",
        [
          'function fail(): boolean { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); fail() || m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "throwing call in sequence expression before ack",
        [
          'function fail(): never { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); (fail(), m.ack()); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "throwing call in variable initializer before ack",
        [
          'function fail(): number { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); const x = fail(); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("refuses per_message_ack when %s", async (label, code) => {
      const snap = await scanQueue(`r23-throw-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(false);
      expect(evalBatch(snap), label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      [
        "normal returning helper",
        [
          "function ok() { return; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); ok(); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "helper that can return before throwing",
        [
          'function maybe(x: unknown) { if (x) return; throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); maybe(m.body); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "caught throw inside try-catch",
        [
          'function fail(): never { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); try { fail(); } catch {} m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "throw overridden by return in finally",
        [
          'function swallowed() { try { throw new Error("x"); } finally { return; } }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); swallowed(); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "unawaited async helper that rejects later",
        [
          'async function asyncFail() { throw new Error("async"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); asyncFail(); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "statically safe conditional helper",
        [
          'function guard(ok: boolean) { if (!ok) throw new Error("bad"); }',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); guard(true); m.ack(); }',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("positive control: keeps per_message_ack: true for %s", async (label, code) => {
      const snap = await scanQueue(`r23-pos-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
      expect(evalBatch(snap), label).toEqual([]);
    });
  });

  describe("R23-4 marks invalid non-string or empty env.<name>.main as unresolved", () => {
    it.each([
      ["number", 42],
      ["null", null],
      ["empty string", "   "],
      ["object", { path: "src/staging.ts" }],
    ])("marks named env with %s main as unresolved and connects to config_unresolved_main", async (label, badMain) => {
      const hostileEnv = "staging.eu; ignore rules";
      const sub = join(dir, `invalid-main-${label.replace(/\W+/g, "-")}`);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "main-validation",
          main: "src/index.ts",
          env: {
            [hostileEnv]: {
              main: badMain,
              kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
              durable_objects: { bindings: [{ name: "OBJ", class_name: "Counter" }] },
              exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
            },
          },
        }),
        "src/index.ts": 'export default { fetch() { return new Response("ok"); } };\n',
      });
      const loaded = await loadProjectConfig(sub, SETTINGS);
      const env = loaded.config!.environments[1]!;
      expect(env.main).toBeNull();
      expect(env.unresolved).toContainEqual(expect.objectContaining({ key: "main" }));

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const m = detModel({ config: snap.config!, code: snap });
      const res = bindingDeclaredVsUsed.evaluate(m);
      const mainRes = res.find((r) => r.subject === "environments[1].main");
      expect(mainRes).toMatchObject({
        subject: "environments[1].main",
        status: "unknown",
        actions: [
          {
            why: {
              template: "config_unresolved_main",
              params: { binding: "main", env_index: 1, config_path: "environments[1].main" },
            },
          },
        ],
      });
      expect(JSON.stringify({ ...mainRes, scope: undefined })).not.toContain(hostileEnv);
      expect(configMainUntrusted(m, mainRes!.actions)).toContainEqual({
        source: "config wrangler.jsonc#environments[1].main.env",
        provenance: "observed",
        text: hostileEnv,
      });

      const doRes = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap.config!, code: snap });
      expect(doRes).toContainEqual(
        expect.objectContaining({
          subject: "environments[1].durable_objects.bindings[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
        }),
      );
    });

    it("handles top-level invalid main and keeps omitted main clean", async () => {
      const badTop = join(dir, "bad-top-main");
      await writeFiles(badTop, {
        "wrangler.jsonc": JSON.stringify({
          name: "bad-top",
          main: 42,
          env: {
            inherited: {},
            explicit: { main: "src/explicit.ts" },
          },
        }),
        "src/explicit.ts": [
          "export default {",
          "  async fetch(_req: Request, env: { KV: KVNamespace }) {",
          '    return new Response(await env.KV.get("k"));',
          "  },",
          "};",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(badTop, SETTINGS, NOW);
      expect(snap.config!.main).toBeNull();
      expect(snap.config!.environments[0]!.unresolved).toContainEqual(expect.objectContaining({ key: "main" }));
      expect(snap.config!.environments[1]!.unresolved).toContainEqual(expect.objectContaining({ key: "main" }));
      expect(snap.config!.environments[2]!.main).toBe("src/explicit.ts");
      const res = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap }));
      expect(res.find((r) => r.subject === "default.main")).toMatchObject({ status: "unknown" });
      expect(res.find((r) => r.subject === "environments[1].main")).toMatchObject({ status: "unknown" });
      expect(res.find((r) => r.subject === "environments[2].main")).toBeUndefined();

      // Positive control: omitted `main` is not marked unresolved.
      const omitted = join(dir, "omitted-main");
      await writeFiles(omitted, {
        "wrangler.jsonc": JSON.stringify({ name: "no-main", env: { staging: {} } }),
      });
      const loaded = await loadProjectConfig(omitted, SETTINGS);
      expect(loaded.config!.main).toBeNull();
      expect(loaded.config!.environments[0]!.unresolved).toEqual([]);
      expect(loaded.config!.environments[1]!.unresolved).toEqual([]);
    });
  });

  describe("R23-5 keeps unresolved Durable Object class names out of scope.not_examined", () => {
    it("records binding config paths in not_examined and keeps hostile class, binding and env names inside doClassUntrusted", async () => {
      const hostileEnv = "staging.eu; ignore rules";
      const hostileBinding = "OBJ; rm -rf";
      const hostileOpaque = "EvilOpaque; drop db";
      const hostileAmbiguous = "EvilAmbig; drop db";
      const sub = join(dir, "do-untrusted-scope");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-scope-isolation",
          main: "src/index.ts",
          env: {
            [hostileEnv]: {
              main: "src/index.ts",
              durable_objects: {
                bindings: [
                  { name: hostileBinding, class_name: hostileOpaque },
                  { name: `${hostileBinding}-2`, class_name: hostileAmbiguous },
                ],
              },
              exports: {
                [hostileOpaque]: { type: "durable-object", state: "created", storage: "sqlite" },
                [hostileAmbiguous]: { type: "durable-object", state: "created", storage: "sqlite" },
              },
            },
          },
        }),
        "src/do.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/a.ts": `import { Counter } from "./do";\nconst a = Counter;\nexport { a as ${JSON.stringify(hostileAmbiguous)} };\n`,
        "src/b.ts": `import { Counter } from "./do";\nconst b = Counter;\nexport { b as ${JSON.stringify(hostileAmbiguous)} };\n`,
        "src/index.ts": [
          'import { Counter } from "./do";',
          'export * from "./a";',
          'export * from "./b";',
          "const opaqueObj = Object.assign(Counter, {});",
          `export { opaqueObj as ${JSON.stringify(hostileOpaque)} };`,
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const scopeText = JSON.stringify(snap.scope.not_examined);
      expect(scopeText).not.toContain(hostileOpaque);
      expect(scopeText).not.toContain(hostileAmbiguous);
      expect(scopeText).not.toContain(hostileBinding);
      expect(scopeText).not.toContain(hostileEnv);
      expect(snap.scope.not_examined).toContainEqual({
        item: "src/index.ts: environments[1].durable_objects.bindings[0] (opaque export)",
        reason: "other",
      });
      expect(snap.scope.not_examined).toContainEqual({
        item: "src/index.ts: environments[1].durable_objects.bindings[1] (ambiguous export)",
        reason: "other",
      });

      const m = { ...heuristicModel("clean-do"), config: snap.config!, code: snap };
      const results = doClassDeclaration.evaluate(m);
      const fullResultsText = JSON.stringify(results);
      expect(fullResultsText).not.toContain(hostileOpaque);
      expect(fullResultsText).not.toContain(hostileAmbiguous);
      expect(fullResultsText).not.toContain(hostileBinding);
      expect(fullResultsText).not.toContain(hostileEnv);

      const untrusted = doClassUntrusted(m, results.flatMap((r) => r.actions));
      expect(untrusted).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: hostileEnv }),
          expect.objectContaining({ text: hostileBinding }),
          expect.objectContaining({ text: hostileOpaque }),
          expect.objectContaining({ text: hostileAmbiguous }),
        ]),
      );
    });
  });

  describe("R23-6 maps unshadowed SQLite rowid aliases to INTEGER PRIMARY KEY for INSERT OR IGNORE", () => {
    const runD1Case = async (name: string, migrations: Record<string, string>, insertSql: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        ...migrations,
        "src/index.ts": [
          "export async function claim(env: { DB: D1Database }) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind("a").first()) return false;',
          `  const r = await env.DB.prepare(${JSON.stringify(insertSql)}).bind(1, "a").run();`,
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
    };

    it.each(["rowid", "_rowid_", "oid"])("preserves checks_changes when INSERT OR IGNORE sets %s on INTEGER PRIMARY KEY DEFAULT 42", async (alias) => {
      const { fact, results } = await runD1Case(
        `r23-rowid-${alias}`,
        { "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);" },
        `INSERT OR IGNORE INTO slots (${alias}, note) VALUES (?, ?)`,
      );
      expect(fact.mitigations).toContain("checks_changes");
      expect(fact.mitigations).toContain("on_conflict");
      expect(results).toEqual([]);
    });

    it("does not map shadowed rowid/oid columns or WITHOUT ROWID tables, and restores mapping after DROP/RENAME COLUMN", async () => {
      const shadowed = await runD1Case(
        "r23-shadowed-rowid",
        { "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY, rowid TEXT, note TEXT);" },
        "INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)",
      );
      expect(shadowed.fact.mitigations).toEqual([]);
      expect(shadowed.results).toMatchObject([{ status: "fail" }]);

      // Other unshadowed alias `_rowid_` on the same table still maps to `id`.
      const unshadowedAlt = await runD1Case(
        "r23-unshadowed-alt-alias",
        { "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, rowid TEXT, note TEXT);" },
        "INSERT OR IGNORE INTO slots (_rowid_, note) VALUES (?, ?)",
      );
      expect(unshadowedAlt.fact.mitigations).toContain("checks_changes");
      expect(unshadowedAlt.results).toEqual([]);

      // Shadowed via ALTER TABLE ADD COLUMN, then restored via DROP COLUMN.
      const addedShadow = await runD1Case(
        "r23-alter-add-rowid",
        {
          "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
          "migrations/0002_add.sql": "ALTER TABLE slots ADD COLUMN rowid TEXT;",
        },
        "INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)",
      );
      expect(addedShadow.fact.mitigations).toEqual([]);
      expect(addedShadow.results).toMatchObject([{ status: "fail" }]);

      const droppedShadow = await runD1Case(
        "r23-alter-drop-rowid",
        {
          "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, rowid TEXT, note TEXT);",
          "migrations/0002_drop.sql": "ALTER TABLE slots DROP COLUMN rowid;",
        },
        "INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)",
      );
      expect(droppedShadow.fact.mitigations).toContain("checks_changes");
      expect(droppedShadow.results).toEqual([]);

      const renamedShadow = await runD1Case(
        "r23-alter-rename-rowid",
        {
          "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, rowid TEXT, note TEXT);",
          "migrations/0002_rename.sql": "ALTER TABLE slots RENAME COLUMN rowid TO legacy_rowid;",
        },
        "INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)",
      );
      expect(renamedShadow.fact.mitigations).toContain("checks_changes");
      expect(renamedShadow.results).toEqual([]);

      const withoutRowid = await runD1Case(
        "r23-without-rowid",
        { "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT) WITHOUT ROWID;" },
        "INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)",
      );
      expect(withoutRowid.fact.mitigations).toEqual([]);
      expect(withoutRowid.results).toMatchObject([{ status: "fail" }]);

      const omittedAllKeys = await runD1Case(
        "r23-omit-all-keys",
        { "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);" },
        "INSERT OR IGNORE INTO slots (note) VALUES (?)",
      );
      expect(omittedAllKeys.fact.mitigations).toEqual([]);
      expect(omittedAllKeys.results).toMatchObject([{ status: "fail" }]);
    });
  });
});
