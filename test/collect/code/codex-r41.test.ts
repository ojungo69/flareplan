import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T14:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r41" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-41 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr41-code-"));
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

  describe("R41-1 excludes per-invocation local cache objects from app-level KV propagation delay", () => {
    const evalKv = async (
      name: string,
      indexTs: string,
      vars: Record<string, string>,
      limitSeconds = 45,
    ) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          vars,
        }),
        "src/index.ts": indexTs,
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const parsedFact = CodeFact.parse(ofKind(snap.facts, "kv.flag-read")[0]);
      if (parsedFact.kind !== "kv.flag-read") throw new Error("expected kv.flag-read");
      const fact = parsedFact;
      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: { ...base.requirements[0]!.input, semantics: { max_propagation_seconds: limitSeconds }, links: { code: [fact.key] } },
      };
      const results = kvFlagPropagation.evaluate({ ...base, config: snap.config!, code: snap, requirements: [req] });
      return { fact, results };
    };

    it("Codex repro: ignores const cache initialized inside fetch", async () => {
      const src = [
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        '    const cache = { at: 0, value: "off" };',
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    cache.at = Date.now();",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");

      const res = await evalKv("codex-r41-1-local-const", src, { APP_CACHE_MS: "90000" }, 45);
      expect(res.fact.cache_ms_var).toBeNull();
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });

    it("ignores local let cache, closure-captured local cache, and shadowed module cache inside fetch", async () => {
      const localLetSrc = [
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        '    let cache = { at: 0, value: "off" };',
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    cache = { at: Date.now(), value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off" };',
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const localLet = await evalKv("r41-1-local-let", localLetSrc, { APP_CACHE_MS: "90000" }, 45);
      expect(localLet.fact.cache_ms_var).toBeNull();
      expect(localLet.results).toMatchObject([{ status: "unknown" }]);

      const capturedLocalSrc = [
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        '    let cache = { at: 0, value: "off" };',
        "    const readFlag = async () => {",
        "      if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '      cache = { at: Date.now(), value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off" };',
        "      return new Response(cache.value);",
        "    };",
        "    return readFlag();",
        "  },",
        "};",
      ].join("\n");
      const captured = await evalKv("r41-1-captured-local", capturedLocalSrc, { APP_CACHE_MS: "90000" }, 45);
      expect(captured.fact.cache_ms_var).toBeNull();
      expect(captured.results).toMatchObject([{ status: "unknown" }]);

      const shadowedSrc = [
        'let cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        '    let cache = { at: 0, value: "off" };',
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    cache = { at: Date.now(), value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off" };',
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const shadowed = await evalKv("r41-1-shadowed-local", shadowedSrc, { APP_CACHE_MS: "90000" }, 45);
      expect(shadowed.fact.cache_ms_var).toBeNull();
      expect(shadowed.results).toMatchObject([{ status: "unknown" }]);
    });

    it("positive controls: keeps app cache retention for module-level cache and local alias to module-level cache", async () => {
      const moduleConstSrc = [
        'const cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    cache.at = Date.now();",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const modConst = await evalKv("r41-1-pos-mod-const", moduleConstSrc, { APP_CACHE_MS: "90000" }, 45);
      expect(modConst.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(modConst.results).toMatchObject([{ status: "fail" }]);

      const localAliasSrc = [
        'const sharedCache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    const localAlias = sharedCache;",
        "    if (Date.now() - localAlias.at < Number(env.APP_CACHE_MS)) return new Response(localAlias.value);",
        '    localAlias.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    localAlias.at = Date.now();",
        "    return new Response(localAlias.value);",
        "  },",
        "};",
      ].join("\n");
      const localAlias = await evalKv("r41-1-pos-local-alias", localAliasSrc, { APP_CACHE_MS: "90000" }, 45);
      expect(localAlias.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(localAlias.results).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R41-3 counts definite message.retry() outside catch when at least one path still ack()s", () => {
    const scanQueue = async (name: string, moduleBody: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          queues: { consumers: [{ queue: "jobs" }] },
        }),
        "src/index.ts": moduleBody,
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
      const m = heuristicModel("notify-queue");
      const req = { ...m.requirements[0]!, input: { ...m.requirements[0]!.input, links: { code: [consumer.key] } } };
      return { consumer, results: queuesBatchRedelivery.evaluate({ ...m, config: snap.config!, code: snap, requirements: [req] }) };
    };

    it("Codex repro: recognizes message.retry(); continue on non-ok HTTP response outside catch", async () => {
      const src = [
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const message of batch.messages) {",
        '      const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      if (!res.ok) { message.retry(); continue; }",
        "      message.ack();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const res = await scanQueue("r41-3-repro", src);
      expect(res.consumer.per_message_ack).toBe(true);
      expect(res.results).toEqual([]);
    });

    it("recognizes helper retry, if/else ack-vs-retry, Promise.allSettled early return retry, and awaited async helper outside catch", async () => {
      const helperSrc = [
        "function retryMessage(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const message of batch.messages) {",
        '      const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      if (!res.ok) { retryMessage(message); continue; }",
        "      message.ack();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const helper = await scanQueue("r41-3-helper", helperSrc);
      expect(helper.consumer.per_message_ack).toBe(true);
      expect(helper.results).toEqual([]);

      const ifElseSrc = [
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const message of batch.messages) {",
        '      const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      if (res.ok) message.ack();",
        "      else message.retry();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const ifElse = await scanQueue("r41-3-if-else", ifElseSrc);
      expect(ifElse.consumer.per_message_ack).toBe(true);
      expect(ifElse.results).toEqual([]);

      const mapSrc = [
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    await Promise.allSettled(batch.messages.map(async (m) => {",
        "      try {",
        '        const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "        if (!res.ok) { m.retry(); return; }",
        "        m.ack();",
        "      } catch { m.retry(); }",
        "    }));",
        "  },",
        "};",
      ].join("\n");
      const mapped = await scanQueue("r41-3-promise-all", mapSrc);
      expect(mapped.consumer.per_message_ack).toBe(true);
      expect(mapped.results).toEqual([]);

      const awaitedAsyncHelperSrc = [
        "async function retryMessageAsync(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const message of batch.messages) {",
        '      const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      if (!res.ok) { await retryMessageAsync(message); continue; }",
        "      message.ack();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const awaitedAsync = await scanQueue("r41-3-async-helper", awaitedAsyncHelperSrc);
      expect(awaitedAsync.consumer.per_message_ack).toBe(true);
      expect(awaitedAsync.results).toEqual([]);
    });

    it("negative controls: rejects retry-only loop, conditional retry before continue, and unawaited async retry helper", async () => {
      const retryOnlySrc = [
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const message of batch.messages) {",
        '      await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      message.retry();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const retryOnly = await scanQueue("r41-3-neg-retry-only", retryOnlySrc);
      expect(retryOnly.consumer.per_message_ack).toBe(false);
      expect(retryOnly.results).toMatchObject([{ status: "unknown" }]);

      const condContinueSrc = [
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, _env: unknown, shouldRetry: boolean) {",
        "    for (const message of batch.messages) {",
        '      const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      if (!res.ok) { if (shouldRetry) message.retry(); continue; }",
        "      message.ack();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const condContinue = await scanQueue("r41-3-neg-cond-continue", condContinueSrc);
      expect(condContinue.consumer.per_message_ack).toBe(false);
      expect(condContinue.results).toMatchObject([{ status: "unknown" }]);

      const unawaitedSrc = [
        "async function retryMessageAsync(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const message of batch.messages) {",
        '      const res = await fetch("https://hooks.example.invalid", { method: "POST" });',
        "      if (!res.ok) { retryMessageAsync(message); continue; }",
        "      message.ack();",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const unawaited = await scanQueue("r41-3-neg-unawaited", unawaitedSrc);
      expect(unawaited.consumer.per_message_ack).toBe(false);
      expect(unawaited.results).toMatchObject([{ status: "unknown" }]);
    });
  });
});
