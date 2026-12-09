import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model, settings } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r4" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-4 findings: code scanner and rules", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr4-code-"));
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

  it("R4-1 scopes env.use to reachable environment entrypoints in binding.declared-vs-used", async () => {
    const subA = join(dir, "isolated");
    await writeFiles(subA, {
      "wrangler.jsonc": JSON.stringify({
        name: "app",
        main: "src/prod.ts",
        kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        d1_databases: [{ binding: "DB", database_name: "top-db", database_id: "00000000-0000-0000-0000-000000000002" }],
        env: {
          production: {
            kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000003" }],
          },
          staging: {
            main: "src/staging.ts",
            d1_databases: [{ binding: "DB", database_name: "stg-db", database_id: "00000000-0000-0000-0000-000000000004" }],
          },
        },
      }),
      "src/prod.ts": 'export default { async fetch(_req: Request, env: { KV: KVNamespace }) { return new Response(await env.KV.get("k")); } };\n',
      "src/staging.ts": 'export default { async fetch(_req: Request, env: { DB: D1Database }) { await env.DB.prepare("SELECT 1").first(); return new Response("ok"); } };\n',
    });
    const codeA = await buildCodeSnapshot(subA, SETTINGS, NOW);
    const loadedA = await loadProjectConfig(subA, SETTINGS);
    const usesA = ofKind(codeA.facts, "env.use");
    expect(factReachability(codeA, usesA.find((u) => u.binding === "DB")!).usedBy).toEqual(["src/staging.ts"]);
    expect(factReachability(codeA, usesA.find((u) => u.binding === "KV")!).usedBy).toEqual(["src/prod.ts"]);

    const envSettings = ProjectSettings.parse({
      ...settings,
      environments: {
        default: { account: "main", deployed: true },
        production: { account: "main", deployed: true },
        staging: { account: "main", deployed: true },
      },
    });
    const resA = bindingDeclaredVsUsed.evaluate(
      model({ config: loadedA.config, code: codeA, settings: envSettings, inheritance: loadInheritanceTable() }),
    );
    expect(resA.find((r) => r.subject === "production.DB")).toBeUndefined();
    expect(resA.find((r) => r.subject === "production.KV")).toMatchObject({ status: "pass" });
    expect(resA.find((r) => r.subject === "staging.DB")).toMatchObject({ status: "pass" });

    // Shared imported module attributes usage to every importing entrypoint, and prod using DB still fails.
    const subB = join(dir, "shared");
    await writeFiles(subB, {
      "wrangler.jsonc": JSON.stringify({
        name: "app",
        main: "src/prod.ts",
        d1_databases: [{ binding: "DB", database_name: "top-db", database_id: "00000000-0000-0000-0000-000000000002" }],
        kv_namespaces: [{ binding: "SHARED_KV", id: "00000000000000000000000000000001" }],
        env: {
          production: {
            kv_namespaces: [{ binding: "SHARED_KV", id: "00000000000000000000000000000003" }],
          },
          staging: {
            main: "src/staging.ts",
            d1_databases: [{ binding: "DB", database_name: "stg-db", database_id: "00000000-0000-0000-0000-000000000004" }],
            kv_namespaces: [{ binding: "SHARED_KV", id: "00000000000000000000000000000005" }],
          },
        },
      }),
      "src/shared.ts": 'export async function readShared(env: { SHARED_KV: KVNamespace }) { return env.SHARED_KV.get("s"); }\n',
      "src/prod.ts": 'import { readShared } from "./shared";\nexport default { async fetch(_req: Request, env: { DB: D1Database; SHARED_KV: KVNamespace }) { await env.DB.prepare("SELECT 1").first(); return new Response(await readShared(env)); } };\n',
      "src/staging.ts": 'import { readShared } from "./shared";\nexport default { async fetch(_req: Request, env: { SHARED_KV: KVNamespace }) { return new Response(await readShared(env)); } };\n',
    });
    const codeB = await buildCodeSnapshot(subB, SETTINGS, NOW);
    const loadedB = await loadProjectConfig(subB, SETTINGS);
    const sharedUse = ofKind(codeB.facts, "env.use").find((u) => u.binding === "SHARED_KV");
    expect(factReachability(codeB, sharedUse!).usedBy).toEqual(["src/prod.ts", "src/staging.ts"]);
    const resB = bindingDeclaredVsUsed.evaluate(
      model({ config: loadedB.config, code: codeB, settings: envSettings, inheritance: loadInheritanceTable() }),
    );
    expect(resB.find((r) => r.subject === "production.DB")).toMatchObject({ status: "fail", severity: "high" });

    // Dynamic env.preview.main cannot be resolved to an entrypoint, so preview.main is reported as unknown.
    const subC = join(dir, "dynamic-main");
    await writeFiles(subC, {
      "cloudflare.config.ts": [
        'const previewEntry = "src/preview.ts";',
        "export default {",
        '  name: "app",',
        '  main: "src/prod.ts",',
        '  d1_databases: [{ binding: "DB", database_name: "top-db", database_id: "00000000-0000-0000-0000-000000000002" }],',
        "  env: {",
        "    preview: { main: previewEntry },",
        "  },",
        "};",
      ].join("\n"),
      "src/prod.ts": 'export default { async fetch(_req: Request, env: { DB: D1Database }) { await env.DB.prepare("SELECT 1").first(); return new Response("ok"); } };\n',
      "src/preview.ts": 'export default { async fetch() { return new Response("preview"); } };\n',
    });
    const codeC = await buildCodeSnapshot(subC, SETTINGS, NOW);
    const loadedC = await loadProjectConfig(subC, SETTINGS);
    const resC = bindingDeclaredVsUsed.evaluate(
      model({ config: loadedC.config, code: codeC, settings: envSettings, inheritance: loadInheritanceTable() }),
    );
    expect(resC.find((r) => r.subject === "environments[1].main")).toMatchObject({ status: "unknown", severity: "high" });
  });

  it("R4-2 does not count ack() inside unconfirmed scheduled/wrapper callbacks or unawaited async IIFEs", async () => {
    const checkQueue = async (sub: string, body: string) => {
      const subDir = join(dir, sub);
      await writeFiles(subDir, {
        "wrangler.jsonc": JSON.stringify({
          name: `q-${sub}`,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          queues: { consumers: [{ queue: "jobs" }] },
        }),
        "src/index.ts": body,
      });
      const code = await buildCodeSnapshot(subDir, SETTINGS, NOW);
      const loaded = await loadProjectConfig(subDir, SETTINGS);
      const consumer = ofKind(code.facts, "queue.consumer")[0];
      const results = queuesBatchRedelivery.evaluate({ ...heuristicModel("notify-queue"), config: loaded.config, code });
      return { consumer, results };
    };

    // Negative cases: callback execution is deferred or unconfirmed -> per_message_ack must be false.
    const setTimeoutBind = await checkQueue(
      "timeout-bind",
      [
        "function ackMsg(m: Message, env: { KV: KVNamespace }) {",
        '  env.KV.put(m.id, "1");',
        "  m.ack();",
        "}",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        "      setTimeout(ackMsg.bind(null, m, env), 100);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(setTimeoutBind.consumer?.side_effects).toContain("kv_write");
    expect(setTimeoutBind.consumer?.per_message_ack).toBe(false);
    expect(setTimeoutBind.results.length).toBeGreaterThan(0);

    const setTimeoutArrowDirect = await checkQueue(
      "timeout-arrow-direct",
      [
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      await env.KV.put(m.id, "1");',
        "      setTimeout(() => m.ack(), 100);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(setTimeoutArrowDirect.consumer?.per_message_ack).toBe(false);
    expect(setTimeoutArrowDirect.results.length).toBeGreaterThan(0);

    const setTimeoutArrowHelper = await checkQueue(
      "timeout-arrow-helper",
      [
        "function ackMsg(m: Message) { m.ack(); }",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      await env.KV.put(m.id, "1");',
        "      setTimeout(() => ackMsg(m), 100);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(setTimeoutArrowHelper.consumer?.per_message_ack).toBe(false);

    const unawaitedIife = await checkQueue(
      "unawaited-iife",
      [
        "async function work(env: { KV: KVNamespace }, id: string) { await env.KV.put(id, '1'); }",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        "      (async () => { await work(env, m.id); m.ack(); })();",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(unawaitedIife.consumer?.per_message_ack).toBe(false);
    expect(unawaitedIife.results.length).toBeGreaterThan(0);

    // Positive controls: direct sync helper, sync forEach, and awaited Promise.allSettled(map(async)) still count.
    const directSync = await checkQueue(
      "direct-sync",
      [
        "function ackMsg(m: Message) { m.ack(); }",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      await env.KV.put(m.id, "1");',
        "      ackMsg(m);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(directSync.consumer?.per_message_ack).toBe(true);
    expect(directSync.results).toEqual([]);

    const syncForEach = await checkQueue(
      "sync-foreach",
      [
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        '    batch.messages.forEach((m) => { env.KV.put(m.id, "1"); m.ack(); });',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(syncForEach.consumer?.per_message_ack).toBe(true);
    expect(syncForEach.results).toEqual([]);

    const earlyRejectMap = await checkQueue(
      "early-reject-map",
      [
        "function ackMsg(m: Message) { m.ack(); }",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        '    await Promise.all(batch.messages.map(async (m) => { await env.KV.put(m.id, "1"); ackMsg(m); }));',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(earlyRejectMap.consumer?.per_message_ack).toBe(false);
    expect(earlyRejectMap.results.length).toBeGreaterThan(0);

    const settledMap = await checkQueue(
      "settled-map",
      [
        "function ackMsg(m: Message) { m.ack(); }",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        '    await Promise.allSettled(batch.messages.map(async (m) => { try { await env.KV.put(m.id, "1"); ackMsg(m); } catch { m.retry(); } }));',
        "  },",
        "};",
      ].join("\n"),
    );
    expect(settledMap.consumer?.per_message_ack).toBe(true);
    expect(settledMap.results).toEqual([]);
  });

  it("R4-3 withholds unique_constraint when NOT NULL ON CONFLICT IGNORE|REPLACE allows nullable binds to skip silently", async () => {
    const setup = async (sub: string, schema: string, indexCode: string) => {
      const subDir = join(dir, sub);
      await writeFiles(subDir, {
        "wrangler.jsonc": JSON.stringify({
          name: `d1-${sub}`,
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_name: "db", database_id: "00000000-0000-0000-0000-000000000001" }],
        }),
        "migrations/0001_init.sql": schema,
        "src/index.ts": indexCode,
      });
      const code = await buildCodeSnapshot(subDir, SETTINGS, NOW);
      const fact = ofKind(code.facts, "d1.check-then-act")[0]!;
      const base = heuristicModel("d1-race-linked");
      const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [fact.key] } } };
      const results = d1CheckThenAct.evaluate({ ...base, code, requirements: [req] });
      return { fact, results };
    };

    const nullableWorker = (bindArg: string) =>
      [
        "export async function book(env: { DB: D1Database }, maybeSlot: string | null) {",
        `  const s = ${bindArg};`,
        '  const ex = await env.DB.prepare("SELECT slot FROM bookings WHERE slot = ?").bind(s).first();',
        "  if (ex) return false;",
        '  await env.DB.prepare("INSERT INTO bookings (slot) VALUES (?)").bind(s).run();',
        "  return true;",
        "}",
      ].join("\n");

    const ignoreUnique = await setup(
      "ignore-unique",
      "CREATE TABLE bookings (slot TEXT NOT NULL ON CONFLICT IGNORE UNIQUE);\n",
      nullableWorker("maybeSlot"),
    );
    expect(ignoreUnique.fact.mitigations).not.toContain("unique_constraint");
    expect(ignoreUnique.results[0]?.status).toBe("fail");

    const ignoreStrictPk = await setup(
      "ignore-strict-pk",
      "CREATE TABLE bookings (slot TEXT NOT NULL ON CONFLICT IGNORE PRIMARY KEY) STRICT;\n",
      nullableWorker("maybeSlot"),
    );
    expect(ignoreStrictPk.fact.mitigations).not.toContain("unique_constraint");
    expect(ignoreStrictPk.results[0]?.status).toBe("fail");

    const provenNonNull = await setup(
      "proven-non-null",
      "CREATE TABLE bookings (slot TEXT NOT NULL ON CONFLICT IGNORE UNIQUE);\n",
      nullableWorker('"slot-1"'),
    );
    expect(provenNonNull.fact.mitigations).toContain("unique_constraint");
    expect(provenNonNull.results).toEqual([]);

    const standardNotNull = await setup(
      "standard-not-null",
      "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE);\n",
      nullableWorker("maybeSlot"),
    );
    expect(standardNotNull.fact.mitigations).toContain("unique_constraint");
    expect(standardNotNull.results).toEqual([]);
  });

  it("R4-5 records unresolved named re-exports in not_examined and leaves do.class-declaration unknown", async () => {
    const runCase = async (sub: string, files: Record<string, string>) => {
      const subDir = join(dir, sub);
      await writeFiles(subDir, {
        "wrangler.jsonc": JSON.stringify({
          name: `do-${sub}`,
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        ...files,
      });
      const code = await buildCodeSnapshot(subDir, SETTINGS, NOW);
      const loaded = await loadProjectConfig(subDir, SETTINGS);
      const res = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: loaded.config, code });
      return { code, res };
    };

    const direct = await runCase("direct", {
      "src/index.ts": 'export { Counter } from "@app/objects";\nexport default { fetch() { return new Response("ok"); } };\n',
    });
    expect(direct.code.scope.not_examined).toContainEqual({ item: "src/index.ts: unresolved re-export (line 1)", reason: "other" });
    expect(direct.res[0]).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
    expect(JSON.stringify(direct.res)).not.toContain("@app/objects");
    expect(direct.res[0]?.message).toContain("not examined");

    const transitive = await runCase("transitive", {
      "src/index.ts": 'export { Counter } from "./reexport";\nexport default { fetch() { return new Response("ok"); } };\n',
      "src/reexport.ts": 'export { Counter } from "@app/objects";\n',
    });
    expect(transitive.code.scope.not_examined).toContainEqual({ item: "src/reexport.ts: unresolved re-export (line 1)", reason: "other" });
    expect(JSON.stringify(transitive.res)).not.toContain("@app/objects");
    expect(transitive.res[0]).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
  });
});
