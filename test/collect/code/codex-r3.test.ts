import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r3" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-3 findings: code scanner and rules", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr3-code-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFiles(files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(dir, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }
  }

  it("R3-2 checks meta.changes per execution unit rather than statement-wide for shared INSERT OR IGNORE", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "shared-stmt-d1",
        main: "src/index.ts",
        d1_databases: [{ binding: "DB", database_name: "db", database_id: "00000000-0000-0000-0000-000000000001" }],
      }),
      "migrations/0001_init.sql": "CREATE TABLE bookings (slot TEXT PRIMARY KEY) STRICT;\n",
      "src/index.ts": [
        "export async function checkedClaim(env: { DB: D1Database }, slot: string) {",
        '  const ins = env.DB.prepare("INSERT OR IGNORE INTO bookings (slot) VALUES (?)");',
        '  const existing = await env.DB.prepare("SELECT slot FROM bookings WHERE slot = ?").bind(slot).first();',
        "  if (existing) return false;",
        "  const res = await ins.bind(slot).run();",
        "  return res.meta.changes === 1;",
        "}",
        "export default {",
        "  async fetch(req: Request, env: { DB: D1Database }) {",
        '    const ins = env.DB.prepare("INSERT OR IGNORE INTO bookings (slot) VALUES (?)");',
        '    const existing = await env.DB.prepare("SELECT slot FROM bookings WHERE slot = ?").bind("s1").first();',
        '    if (existing) return new Response("taken", { status: 409 });',
        '    await ins.bind("s1").run();',
        '    return new Response("ok");',
        "  },",
        "};",
      ].join("\n"),
    });
    // Rewrite using a single module-level prepared statement shared between checkedClaim and unchecked fetch.
    await writeFiles({
      "src/index.ts": [
        "export async function runShared(env: { DB: D1Database }, slot: string, ok: boolean) {",
        '  const ins = env.DB.prepare("INSERT OR IGNORE INTO bookings (slot) VALUES (?)");',
        "  async function checkedClaim() {",
        '    const ex = await env.DB.prepare("SELECT slot FROM bookings WHERE slot = ?").bind(slot).first();',
        "    if (ex) return false;",
        "    const res = await ins.bind(slot).run();",
        "    return res.meta.changes === 1;",
        "  }",
        "  async function uncheckedClaim() {",
        '    const ex = await env.DB.prepare("SELECT slot FROM bookings WHERE slot = ?").bind(slot).first();',
        "    if (ex) return false;",
        "    await ins.bind(slot).run();",
        "    return true;",
        "  }",
        "  return ok ? checkedClaim() : uncheckedClaim();",
        "}",
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const facts = ofKind(code.facts, "d1.check-then-act");
    const checkedFact = facts.find((f) => f.fn === "checkedClaim");
    const uncheckedFact = facts.find((f) => f.fn === "uncheckedClaim");
    expect(checkedFact?.mitigations).toContain("unique_constraint");
    expect(uncheckedFact?.mitigations).toEqual([]);

    const base = heuristicModel("d1-race-linked");
    const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [uncheckedFact!.key] } } };
    expect(d1CheckThenAct.evaluate({ ...base, code, requirements: [req] })).toEqual([
      expect.objectContaining({ status: "fail", subject: uncheckedFact!.key }),
    ]);
  });

  it("R3-3 does not count ack() inside an unawaited async helper or unawaited map(async) as per-message ack", async () => {
    const checkQueue = async (sub: string, body: string) => {
      const subDir = join(dir, sub);
      await mkdir(join(subDir, "src"), { recursive: true });
      await writeFile(
        join(subDir, "wrangler.jsonc"),
        JSON.stringify({
          name: `q-${sub}`,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          queues: { consumers: [{ queue: "jobs" }] },
        }),
      );
      await writeFile(join(subDir, "src/index.ts"), body);
      const code = await buildCodeSnapshot(subDir, SETTINGS, NOW);
      const loaded = await loadProjectConfig(subDir, SETTINGS);
      const consumer = ofKind(code.facts, "queue.consumer")[0];
      const results = queuesBatchRedelivery.evaluate({ ...heuristicModel("notify-queue"), config: loaded.config, code });
      return { consumer, results };
    };

    // Unawaited async helper -> per_message_ack must be false
    const unawaited = await checkQueue(
      "unawaited-direct",
      [
        "async function ackLater(msg: Message, env: { KV: KVNamespace }) {",
        '  await env.KV.put(msg.id, "1");',
        "  msg.ack();",
        "}",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const msg of batch.messages) {",
        "      ackLater(msg, env);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(unawaited.consumer?.per_message_ack).toBe(false);
    expect(unawaited.results.some((r) => r.status === "unknown" || r.status === "fail")).toBe(true);

    // Non-async wrapper returning promise of async helper, called WITHOUT await -> false
    const wrappedUnawaited = await checkQueue(
      "wrapped-unawaited",
      [
        "async function ackLater(msg: Message, env: { KV: KVNamespace }) {",
        '  await env.KV.put(msg.id, "1");',
        "  msg.ack();",
        "}",
        "function wrap(msg: Message, env: { KV: KVNamespace }) {",
        "  return ackLater(msg, env);",
        "}",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const msg of batch.messages) {",
        "      wrap(msg, env);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(wrappedUnawaited.consumer?.per_message_ack).toBe(false);

    // Same non-async wrapper called WITH await -> true
    const wrappedAwaited = await checkQueue(
      "wrapped-awaited",
      [
        "async function ackLater(msg: Message, env: { KV: KVNamespace }) {",
        '  await env.KV.put(msg.id, "1");',
        "  msg.ack();",
        "}",
        "function wrap(msg: Message, env: { KV: KVNamespace }) {",
        "  return ackLater(msg, env);",
        "}",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const msg of batch.messages) {",
        "      await wrap(msg, env);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(wrappedAwaited.consumer?.per_message_ack).toBe(true);

    // Direct await of async helper -> true
    const awaited = await checkQueue(
      "awaited-direct",
      [
        "async function ackLater(msg: Message, env: { KV: KVNamespace }) {",
        '  await env.KV.put(msg.id, "1");',
        "  msg.ack();",
        "}",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const msg of batch.messages) {",
        "      await ackLater(msg, env);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(awaited.consumer?.per_message_ack).toBe(true);

    // Awaited Promise.allSettled can count when each callback settles its message on failure as well.
    const unawaitedMap = await checkQueue(
      "unawaited-map",
      [
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    batch.messages.map(async (msg: Message) => {",
        '      await env.KV.put(msg.id, "1");',
        "      msg.ack();",
        "    });",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(unawaitedMap.consumer?.per_message_ack).toBe(false);

    const earlyRejectPromiseAll = await checkQueue(
      "early-reject-promise-all",
      [
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    await Promise.all(batch.messages.map(async (msg: Message) => {",
        '      await env.KV.put(msg.id, "1");',
        "      msg.ack();",
        "    }));",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(earlyRejectPromiseAll.consumer?.per_message_ack).toBe(false);

    const awaitedPromiseAllSettled = await checkQueue(
      "awaited-promise-all-settled",
      [
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    await Promise.allSettled(batch.messages.map(async (msg: Message) => {",
        "      try {",
        '        await env.KV.put(msg.id, "1");',
        "        msg.ack();",
        "      } catch { msg.retry(); }",
        "    }));",
        "  },",
        "};",
      ].join("\n"),
    );
    expect(awaitedPromiseAllSettled.consumer?.per_message_ack).toBe(true);
  });

  it("R3-4 resolves Durable Object exports per environment main and flags unresolved/missing per-env entrypoints", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "per-env-main",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
        exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        env: {
          staging: {
            main: "src/staging.ts",
            durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
            exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
          },
        },
      }),
      "src/index.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export class Counter extends DurableObject {}",
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
      "src/staging.ts": 'export default { fetch() { return new Response("staging"); } };\n',
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const loaded = await loadProjectConfig(dir, SETTINGS);
    const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: loaded.config, code });
    const defRes = results.find((r) => r.subject === "default.COUNTER");
    const stgRes = results.find((r) => r.subject === "staging.COUNTER");
    expect(defRes?.status).toBe("not_applicable");
    expect(stgRes?.status).toBe("unknown");

    // Unresolved per-env `main` must return `unknown` with do_class_export_unconfirmed (never trust default main).
    const baseCfg = loaded.config!;
    const unresolvedCfg = {
      ...baseCfg,
      environments: [
        baseCfg.environments[0]!,
        { ...baseCfg.environments[1]!, main: null, unresolved: [{ key: "main", reason: "dynamic" }] },
      ],
    };
    const unresResults = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: unresolvedCfg, code });
    expect(unresResults.find((r) => r.subject === "environments[1].durable_objects.bindings[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
  });

  it("R3-5 refuses to confirm star-only DO exports when another export * target is unresolved, while letting explicit named exports win", async () => {
    const setup = async (sub: string, indexCode: string, withPackage = false) => {
      const subDir = join(dir, sub);
      await mkdir(join(subDir, "src"), { recursive: true });
      await writeFile(
        join(subDir, "wrangler.jsonc"),
        JSON.stringify({
          name: `star-${sub}`,
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
      );
      await writeFile(
        join(subDir, "src/a.ts"),
        'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
      );
      await writeFile(join(subDir, "src/index.ts"), indexCode);
      const code = await buildCodeSnapshot(subDir, SETTINGS, NOW);
      const loaded = await loadProjectConfig(subDir, SETTINGS);
      const cls = ofKind(code.facts, "do.class")[0];
      const res = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: loaded.config, code });
      if (withPackage) expect(code.scope.not_examined.length).toBeGreaterThan(0);
      return { cls, res, code };
    };

    const missingStar = await setup("missing-star", 'export * from "./a";\nexport * from "./missing";\n');
    expect(missingStar.cls?.exported_names).toBeUndefined();
    expect(missingStar.res[0]).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });

    const pkgStar = await setup("pkg-star", 'export * from "./a";\nexport * from "external-pkg";\n', true);
    expect(pkgStar.cls?.exported_names).toBeUndefined();
    expect(pkgStar.res[0]).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });

    const explicitWins = await setup("explicit-wins", 'export { Counter } from "./a";\nexport * from "./missing";\n');
    expect(explicitWins.cls?.exported_names).toEqual(["Counter"]);
    expect(explicitWins.res[0]?.status).toBe("not_applicable");
  });

  it("R3-6 does not record reassigned class declarations as exported Durable Object classes", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "reassigned-do",
        main: "src/index.js",
        durable_objects: {
          bindings: [
            { name: "C1", class_name: "Counter" },
            { name: "C2", class_name: "DefCounter" },
          ],
        },
        exports: {
          Counter: { type: "durable-object", state: "created", storage: "sqlite" },
          DefCounter: { type: "durable-object", state: "created", storage: "sqlite" },
        },
      }),
      "src/do.js": [
        'import { DurableObject } from "cloudflare:workers";',
        "export default class DefImpl extends DurableObject {}",
        "DefImpl = class Plain {};",
      ].join("\n"),
      "src/index.js": [
        'import { DurableObject } from "cloudflare:workers";',
        "class Impl extends DurableObject {}",
        "Impl = class Plain {};",
        "export { Impl as Counter };",
        'export { default as DefCounter } from "./do.js";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const dos = ofKind(code.facts, "do.class");
    expect(dos).toHaveLength(2);
    expect(dos.find((f) => f.class_name === "Impl")?.exported_names).toBeUndefined();
    expect(dos.find((f) => f.class_name === "DefImpl")?.exported_names).toBeUndefined();
  });
});
