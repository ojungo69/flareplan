import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed, configMainUntrusted } from "../../../src/rules/binding-declared-vs-used.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T12:30:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r39" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-39 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr39-code-"));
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

  describe("R39-1 distinguishes sliding hit-timestamp timeouts from same-origin absolute cache caps", () => {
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

    it("Codex repro: ignores sliding idle cap when hit branch updates lastHitAt", async () => {
      const src = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache.lastHitAt = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");

      const res = await evalKv("codex-r39-repro", src, { APP_CACHE_MS: "120000" }, 45);
      expect(res.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(res.fact.cache_ms_max_ms).toBeUndefined();
      expect(res.results).toMatchObject([{ status: "fail" }]);
    });

    it("detects sliding idle timeout in direct if-hit, helper mutation, and spread replacement forms", async () => {
      const directSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (cache && Date.now() - cache.createdAt < Number(env.APP_CACHE_MS) && Date.now() - cache.lastHitAt < 1000) {",
        "      cache.lastHitAt = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        '    const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("sliding-direct", directSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);

      const helperSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "function touch(c: typeof cache) { c.lastHitAt = Date.now(); }",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      touch(cache);",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("sliding-helper", helperSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);

      const spreadSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache = { ...cache, lastHitAt: Date.now() };",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("sliding-spread", spreadSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);
    });

    it("checks sliding env var positivity and enforces negative controls", async () => {
      const envIdleSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string; IDLE_CACHE_MS?: string }, dynamicIdle = 500) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= Number(env.IDLE_CACHE_MS)) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache.lastHitAt = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("sliding-env-pos", envIdleSrc, { APP_CACHE_MS: "120000", IDLE_CACHE_MS: "1000" }, 45)).results).toMatchObject([{ status: "fail" }]);
      expect((await evalKv("sliding-env-zero", envIdleSrc, { APP_CACHE_MS: "120000", IDLE_CACHE_MS: "0" }, 45)).results).toMatchObject([{ status: "unknown" }]);
      expect((await evalKv("sliding-env-unset", envIdleSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "unknown" }]);

      const nonSlidingSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("non-sliding-two-fields", nonSlidingSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "unknown" }]);

      const zeroIdleSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 0) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache.lastHitAt = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("zero-idle-cap", zeroIdleSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "unknown" }]);

      const dynIdleSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }, dynamicIdle = 500) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= dynamicIdle) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache.lastHitAt = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("dyn-idle-cap", dynIdleSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "unknown" }]);

      const sameOriginShortCapSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.createdAt >= 1000 || Date.now() - cache.lastHitAt >= 500) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache.lastHitAt = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("same-origin-short-cap", sameOriginShortCapSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R39-2 handles rejecting async IIFEs at await points instead of synchronous call sites", () => {
    const scanQueue = async (name: string, loopBody: string) => {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          queues: { consumers: [{ queue: "jobs" }] },
        }),
        "src/index.ts": [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          `      ${loopBody}`,
          "    }",
          "  },",
          "};",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
      const m = heuristicModel("notify-queue");
      const req = { ...m.requirements[0]!, input: { ...m.requirements[0]!.input, links: { code: [consumer.key] } } };
      return { consumer, results: queuesBatchRedelivery.evaluate({ ...m, config: snap.config!, code: snap, requirements: [req] }) };
    };

    it.each([
      ["saved promise awaited inside try/catch then acked", 'const p = (async () => { throw new Error("boom"); })(); try { await p; } catch {} m.ack();'],
      ["direct async IIFE with .catch() then acked", 'await (async () => { throw new Error("boom"); })().catch(() => {}); m.ack();'],
      ["saved promise rejecting inside try with ack in catch", 'const p = (async () => { throw new Error("boom"); })(); try { await p; } catch { m.ack(); }'],
      [
        "async IIFE throwing inside default parameter then awaited in try/catch",
        'const p = (async (x = (() => { throw new Error("boom"); })()) => x)(); try { await p; } catch {} m.ack();',
      ],
    ])("marks per_message_ack true for %s", async (label, body) => {
      const res = await scanQueue(`async-iife-ok-${label.replace(/\W+/g, "-")}`, body);
      expect(res.consumer.per_message_ack).toBe(true);
      expect(res.results).toEqual([]);
    });

    it.each([
      ["uncaught await of saved rejecting async IIFE", 'const p = (async () => { throw new Error("boom"); })(); await p; m.ack();'],
      ["uncaught direct await of rejecting async IIFE", 'await (async () => { throw new Error("boom"); })(); m.ack();'],
      ["ack positioned after rejecting await inside try", 'const p = (async () => { throw new Error("boom"); })(); try { await p; m.ack(); } catch {}'],
      ["synchronous IIFE throw before ack", '(() => { throw new Error("boom"); })(); m.ack();'],
    ])("keeps per_message_ack false and flags batch-redelivery for %s", async (label, body) => {
      const res = await scanQueue(`async-iife-bad-${label.replace(/\W+/g, "-")}`, body);
      expect(res.consumer.per_message_ack).toBe(false);
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R39-4 preserves inherited vs own main provenance in binding.declared-vs-used and configMainUntrusted", () => {
    it("points inherited unexamined main evidence, params, and untrusted metadata to top-level main while keeping own env.main distinct", async () => {
      const sub = join(dir, "inherited-vs-own-main");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "inherited-vs-own-main",
          main: "src/missing.ts",
          env: {
            staging: {},
            production: { main: "src/missing-prod.ts" },
          },
        }),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const envs = snap.config!.environments;
      expect(envs[0]!.main_inherited).toBeUndefined();
      expect(envs[1]!.main_inherited).toBe(true);
      expect(envs[2]!.main_inherited).toBeUndefined();

      const m = detModel({ config: snap.config!, code: snap });
      const results = bindingDeclaredVsUsed.evaluate(m);

      const defMain = results.find((r) => r.subject === "default.main");
      const stagingMain = results.find((r) => r.subject === "environments[1].main");
      const prodMain = results.find((r) => r.subject === "environments[2].main");

      expect(defMain).toMatchObject({
        subject: "default.main",
        status: "unknown",
        evidence: [{ type: "config", file: "wrangler.jsonc", path: "main" }],
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "config_unexamined_main", params: { binding: "main", env_index: 0, config_path: "main" } }) })],
      });

      expect(stagingMain).toMatchObject({
        subject: "environments[1].main",
        status: "unknown",
        evidence: [{ type: "config", file: "wrangler.jsonc", path: "main" }],
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "config_unexamined_main", params: { binding: "main", env_index: 1, config_path: "main" } }) })],
      });
      expect(configMainUntrusted(m, stagingMain!.actions)).toEqual([
        { source: "config wrangler.jsonc#environments[1].main.wrangler_path", provenance: "observed", text: "main" },
        { source: "config wrangler.jsonc#environments[1].main.env", provenance: "observed", text: "staging" },
        { source: "config wrangler.jsonc#environments[1].main.main", provenance: "observed", text: "src/missing.ts" },
      ]);

      expect(prodMain).toMatchObject({
        subject: "environments[2].main",
        status: "unknown",
        evidence: [{ type: "config", file: "wrangler.jsonc", path: "environments[2].main" }],
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "config_unexamined_main", params: { binding: "main", env_index: 2, config_path: "environments[2].main" } }) })],
      });
      expect(configMainUntrusted(m, prodMain!.actions)).toEqual([
        { source: "config wrangler.jsonc#environments[2].main.wrangler_path", provenance: "observed", text: "env.production.main" },
        { source: "config wrangler.jsonc#environments[2].main.env", provenance: "observed", text: "production" },
        { source: "config wrangler.jsonc#environments[2].main.main", provenance: "observed", text: "src/missing-prod.ts" },
      ]);
    });
  });
});
