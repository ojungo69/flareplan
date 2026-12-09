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

const NOW = "2026-12-09T13:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r40" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-40 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr40-code-"));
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

  describe("R40-1 binds a cache guard to a KV flag read only when the read result is stored in that cache", () => {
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

    it("Codex repro: ignores an unrelated banner cache guard before an uncached KV flag read", async () => {
      const src = [
        'let bannerCache = { at: 0, html: "banner" };',
        "export default {",
        "  async fetch(req: Request, env: { FLAGS: KVNamespace; BANNER_CACHE_MS?: string }) {",
        '    const isBanner = req.url.endsWith("/banner");',
        "    if (isBanner && Date.now() - bannerCache.at < Number(env.BANNER_CACHE_MS)) {",
        "      return new Response(bannerCache.html);",
        "    }",
        "    if (isBanner) {",
        '      bannerCache = { at: Date.now(), html: "fresh" };',
        "      return new Response(bannerCache.html);",
        "    }",
        '    const flag = await env.FLAGS.get("kill_switch", { cacheTtl: 30 });',
        "    return new Response(String(flag));",
        "  },",
        "};",
      ].join("\n");

      const res = await evalKv("codex-r40-1-banner", src, { BANNER_CACHE_MS: "120000" }, 45);
      expect(res.fact.cache_ms_var).toBeNull();
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });

    it("ignores preceding cache guards when the flag read writes only an unreturned property, is overwritten, or controls branching only", async () => {
      const unrelatedPropSrc = [
        'let cache = { at: 0, value: "off", note: "" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    const flag = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        '    cache = { at: Date.now(), value: "static", note: flag };',
        "    return new Response(flag);",
        "  },",
        "};",
      ].join("\n");
      const unrelatedProp = await evalKv("r40-1-unrelated-prop", unrelatedPropSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(unrelatedProp.fact.cache_ms_var).toBeNull();
      expect(unrelatedProp.results).toMatchObject([{ status: "unknown" }]);

      const overwrittenVarSrc = [
        'let cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    let flag = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        '    flag = "static";',
        "    cache = { at: Date.now(), value: flag };",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const overwrittenVar = await evalKv("r40-1-overwritten", overwrittenVarSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(overwrittenVar.fact.cache_ms_var).toBeNull();
      expect(overwrittenVar.results).toMatchObject([{ status: "unknown" }]);

      const controlOnlySrc = [
        'let bannerCache = { at: 0, value: "banner" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; BANNER_CACHE_MS?: string }) {",
        "    if (Date.now() - bannerCache.at < Number(env.BANNER_CACHE_MS)) return new Response(bannerCache.value);",
        '    const flag = await env.FLAGS.get("kill_switch", { cacheTtl: 30 });',
        '    if (flag === "refresh") bannerCache = { at: Date.now(), value: "updated" };',
        "    return new Response(String(flag));",
        "  },",
        "};",
      ].join("\n");
      const controlOnly = await evalKv("r40-1-control-only", controlOnlySrc, { BANNER_CACHE_MS: "120000" }, 45);
      expect(controlOnly.fact.cache_ms_var).toBeNull();
      expect(controlOnly.results).toMatchObject([{ status: "unknown" }]);
    });

    it("positive controls: attaches guard when KV read flows into guarded cache directly, via transform/Object.assign/helpers, or skipping closer unrelated guard", async () => {
      const directInlineSrc = [
        'let cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (cache && Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    cache = { at: Date.now(), value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off" };',
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const directInline = await evalKv("r40-1-pos-direct", directInlineSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(directInline.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(directInline.results).toMatchObject([{ status: "fail" }]);

      const propTransformSrc = [
        'const cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    const raw = await env.FLAGS.get("kill_switch", { cacheTtl: 30 });',
        '    cache.value = String(raw === "on");',
        "    cache.at = Date.now();",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const propTransform = await evalKv("r40-1-pos-transform", propTransformSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(propTransform.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(propTransform.results).toMatchObject([{ status: "fail" }]);

      const assignSrc = [
        'const cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    const raw = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    Object.assign(cache, { value: raw, at: Date.now() });",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const assignRes = await evalKv("r40-1-pos-assign", assignSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(assignRes.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(assignRes.results).toMatchObject([{ status: "fail" }]);

      const helperStoreSrc = [
        'let cache = { at: 0, value: "off" };',
        "function storeCache(v: string) { cache = { at: Date.now(), value: v }; }",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    const raw = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    storeCache(raw);",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const helperStore = await evalKv("r40-1-pos-helper", helperStoreSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(helperStore.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(helperStore.results).toMatchObject([{ status: "fail" }]);

      const methodStoreSrc = [
        "const cache = {",
        "  at: 0,",
        '  value: "off",',
        "  update(v: string) { this.value = v; this.at = Date.now(); },",
        "};",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) return new Response(cache.value);",
        '    const raw = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    cache.update(raw);",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const methodStore = await evalKv("r40-1-pos-method", methodStoreSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(methodStore.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(methodStore.results).toMatchObject([{ status: "fail" }]);

      const multiGuardSrc = [
        'let flagCache = { at: 0, value: "off" };',
        'const bannerCache = { at: 0, html: "banner" };',
        "export default {",
        "  async fetch(req: Request, env: { FLAGS: KVNamespace; FLAG_CACHE_MS?: string; BANNER_CACHE_MS?: string }) {",
        "    if (Date.now() - flagCache.at < Number(env.FLAG_CACHE_MS)) return new Response(flagCache.value);",
        '    if (req.url.endsWith("/banner") && Date.now() - bannerCache.at < Number(env.BANNER_CACHE_MS)) return new Response(bannerCache.html);',
        '    const raw = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    flagCache = { at: Date.now(), value: raw };",
        "    return new Response(raw);",
        "  },",
        "};",
      ].join("\n");
      const multiGuard = await evalKv(
        "r40-1-pos-multi-guard",
        multiGuardSrc,
        { FLAG_CACHE_MS: "120000", BANNER_CACHE_MS: "5000" },
        45,
      );
      expect(multiGuard.fact.cache_ms_var).toBe("FLAG_CACHE_MS");
      expect(multiGuard.results).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R40-2 tracks method-call cache mutations and avoids fixed caps when idle mutation is unconfirmed", () => {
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

    it("Codex repro: ignores sliding idle cap when hit branch calls same-file obj.touch()", async () => {
      const src = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "const obj = { touch() { cache.lastHitAt = Date.now(); } };",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      obj.touch();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");

      const res = await evalKv("codex-r40-2-obj-touch", src, { APP_CACHE_MS: "120000" }, 45);
      expect(res.fact.cache_ms_var).toBe("APP_CACHE_MS");
      expect(res.fact.cache_ms_max_ms).toBeUndefined();
      expect(res.results).toMatchObject([{ status: "fail" }]);
    });

    it("tracks this.lastHitAt updates via object literal method, class instance method, static method, and nested helper", async () => {
      const objThisSrc = [
        "const cache = {",
        '  value: "off",',
        "  createdAt: 0,",
        "  lastHitAt: 0,",
        "  touch() { this.lastHitAt = Date.now(); },",
        "};",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        "      const now = Date.now();",
        '      cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "      cache.createdAt = now;",
        "      cache.lastHitAt = now;",
        "    } else {",
        "      cache.touch();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("r40-2-obj-this", objThisSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);

      const classInstSrc = [
        "class FlagCache {",
        '  value = "off";',
        "  createdAt = 0;",
        "  lastHitAt = 0;",
        "  touch() { this.lastHitAt = Date.now(); }",
        "}",
        "const cache = new FlagCache();",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        "      const now = Date.now();",
        '      cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "      cache.createdAt = now;",
        "      cache.lastHitAt = now;",
        "    } else {",
        "      cache.touch();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("r40-2-class-inst", classInstSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);

      const staticMethodSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "class Helper {",
        "  static touch() { cache.lastHitAt = Date.now(); }",
        "}",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      Helper.touch();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("r40-2-static-method", staticMethodSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);

      const nestedMethodSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "const helpers = { cache: { touch(c: typeof cache) { c.lastHitAt = Date.now(); } } };",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      helpers.cache.touch(cache);",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      expect((await evalKv("r40-2-nested-method", nestedMethodSrc, { APP_CACHE_MS: "120000" }, 45)).results).toMatchObject([{ status: "fail" }]);
    });

    it("does not treat a secondary bound as a fixed cap when hit-branch mutation is opaque, dynamic, or conditional", async () => {
      const subOpaque = join(dir, "r40-2-opaque-call");
      await writeFiles(subOpaque, {
        "wrangler.jsonc": JSON.stringify({
          name: "r40-2-opaque-call",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          vars: { APP_CACHE_MS: "120000" },
        }),
        "src/touch.ts": "export function externalTouch(c: { lastHitAt: number }) { c.lastHitAt = Date.now(); }\n",
        "src/index.ts": [
          'import { externalTouch } from "./touch.ts";',
          'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
          "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
          '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
          "    } else {",
          "      externalTouch(cache);",
          "      return new Response(cache.value);",
          "    }",
          "    return new Response(cache.value);",
          "  },",
          "};",
        ].join("\n"),
      });
      const opaqueSnap = await buildCodeSnapshot(subOpaque, SETTINGS, NOW);
      const opaqueFact = CodeFact.parse(ofKind(opaqueSnap.facts, "kv.flag-read")[0]);
      if (opaqueFact.kind !== "kv.flag-read") throw new Error("expected kv.flag-read");
      expect(opaqueFact.cache_ms_var).toBeNull();
      expect(opaqueFact.cache_ms_max_ms).toBeUndefined();
      const baseModel = heuristicModel("flag-short");
      const opaqueReq = {
        ...baseModel.requirements[0]!,
        input: { ...baseModel.requirements[0]!.input, semantics: { max_propagation_seconds: 45 }, links: { code: [opaqueFact.key] } },
      };
      expect(kvFlagPropagation.evaluate({ ...baseModel, config: opaqueSnap.config!, code: opaqueSnap, requirements: [opaqueReq] })).toMatchObject([
        { status: "unknown" },
      ]);

      const dynPropSrc = [
        'let cache: Record<string, any> = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        '    const k = req.headers.get("x-key") ?? "lastHitAt";',
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache[k] = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const dynProp = await evalKv("r40-2-dyn-prop", dynPropSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(dynProp.fact.cache_ms_var).toBeNull();
      expect(dynProp.fact.cache_ms_max_ms).toBeUndefined();
      expect(dynProp.results).toMatchObject([{ status: "unknown" }]);

      const condTouchSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "function maybeTouch(c: typeof cache, cond: boolean) { if (cond) c.lastHitAt = Date.now(); }",
        "export default {",
        "  async fetch(req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        '      maybeTouch(cache, req.headers.has("x-touch"));',
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const condTouch = await evalKv("r40-2-cond-touch", condTouchSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(condTouch.fact.cache_ms_var).toBeNull();
      expect(condTouch.fact.cache_ms_max_ms).toBeUndefined();
      expect(condTouch.results).toMatchObject([{ status: "unknown" }]);
    });

    it("positive/negative controls: keeps fixed cap for confirmed noop/non-mutating hit branch and keeps single-field var despite external calls", async () => {
      const noopSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "const obj = { noop() { return cache.value; } };",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      obj.noop();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const noopAt45 = await evalKv("r40-2-noop-45", noopSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(noopAt45.fact).toMatchObject({ cache_ms_var: "APP_CACHE_MS", cache_ms_max_ms: 1000 });
      expect(noopAt45.results).toMatchObject([{ status: "unknown" }]);
      expect((await evalKv("r40-2-noop-30", noopSrc, { APP_CACHE_MS: "120000" }, 30)).results).toMatchObject([{ status: "fail" }]);

      const trimSrc = [
        'let cache = { value: "off", createdAt: 0, lastHitAt: 0 };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
        "    if (Date.now() - cache.createdAt >= Number(env.APP_CACHE_MS) || Date.now() - cache.lastHitAt >= 1000) {",
        '      const now = Date.now(); cache = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", createdAt: now, lastHitAt: now };',
        "    } else {",
        "      cache.value.trim();",
        "      return new Response(cache.value);",
        "    }",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");
      const trimAt45 = await evalKv("r40-2-trim-45", trimSrc, { APP_CACHE_MS: "120000" }, 45);
      expect(trimAt45.fact).toMatchObject({ cache_ms_var: "APP_CACHE_MS", cache_ms_max_ms: 1000 });
      expect(trimAt45.results).toMatchObject([{ status: "unknown" }]);
      expect((await evalKv("r40-2-trim-30", trimSrc, { APP_CACHE_MS: "120000" }, 30)).results).toMatchObject([{ status: "fail" }]);

      const singleFieldSub = join(dir, "r40-2-single-field-external");
      await writeFiles(singleFieldSub, {
        "wrangler.jsonc": JSON.stringify({
          name: "r40-2-single-field-external",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          vars: { APP_CACHE_MS: "120000" },
        }),
        "src/log.ts": "export function externalLog(_v: unknown) {}\n",
        "src/index.ts": [
          'import { externalLog } from "./log.ts";',
          'let cache = { at: 0, value: "off" };',
          "export default {",
          "  async fetch(_req: Request, env: { FLAGS: KVNamespace; APP_CACHE_MS?: string }) {",
          "    if (Date.now() - cache.at < Number(env.APP_CACHE_MS)) {",
          "      externalLog(cache);",
          "      return new Response(cache.value);",
          "    }",
          '    cache = { at: Date.now(), value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off" };',
          "    return new Response(cache.value);",
          "  },",
          "};",
        ].join("\n"),
      });
      const singleSnap = await buildCodeSnapshot(singleFieldSub, SETTINGS, NOW);
      const singleFact = CodeFact.parse(ofKind(singleSnap.facts, "kv.flag-read")[0]);
      if (singleFact.kind !== "kv.flag-read") throw new Error("expected kv.flag-read");
      expect(singleFact.cache_ms_var).toBe("APP_CACHE_MS");
      const baseModel = heuristicModel("flag-short");
      const singleReq = {
        ...baseModel.requirements[0]!,
        input: { ...baseModel.requirements[0]!.input, semantics: { max_propagation_seconds: 45 }, links: { code: [singleFact.key] } },
      };
      expect(kvFlagPropagation.evaluate({ ...baseModel, config: singleSnap.config!, code: singleSnap, requirements: [singleReq] })).toMatchObject([
        { status: "fail" },
      ]);
    });
  });

  describe("R40-3 propagates catch context into helper functions so helper m.retry() inside catch is counted", () => {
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

    it("Codex repro: recognizes retryMessage(m) inside catch after ack() in try", async () => {
      const src = [
        "function retryMessage(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      try { await env.KV.put(m.id, "1"); m.ack(); } catch { retryMessage(m); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const res = await scanQueue("r40-3-repro", src);
      expect(res.consumer.per_message_ack).toBe(true);
      expect(res.results).toEqual([]);
    });

    it("recognizes chained helpers, awaited async helper, and closure helper calling retry() from catch", async () => {
      const chainedSrc = [
        "function retryMessage(m: Message) { m.retry(); }",
        "function handleErr(m: Message) { retryMessage(m); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      try { await env.KV.put(m.id, "1"); m.ack(); } catch { handleErr(m); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const chained = await scanQueue("r40-3-chained", chainedSrc);
      expect(chained.consumer.per_message_ack).toBe(true);
      expect(chained.results).toEqual([]);

      const asyncHelperSrc = [
        "async function retryMessageAsync(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      try { await env.KV.put(m.id, "1"); m.ack(); } catch { await retryMessageAsync(m); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const asyncRes = await scanQueue("r40-3-async-awaited", asyncHelperSrc);
      expect(asyncRes.consumer.per_message_ack).toBe(true);
      expect(asyncRes.results).toEqual([]);

      const closureSrc = [
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        "      const retryClosure = () => { m.retry(); };",
        '      try { await env.KV.put(m.id, "1"); m.ack(); } catch { retryClosure(); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const closureRes = await scanQueue("r40-3-closure", closureSrc);
      expect(closureRes.consumer.per_message_ack).toBe(true);
      expect(closureRes.results).toEqual([]);
    });

    it("negative controls: rejects helper retry() outside catch, unawaited async helper, retry-only loops, and conditional retry", async () => {
      const outsideCatchSrc = [
        "function retryMessage(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      await env.KV.put(m.id, "1");',
        "      retryMessage(m);",
        "    }",
        "  },",
        "};",
      ].join("\n");
      const outside = await scanQueue("r40-3-outside", outsideCatchSrc);
      expect(outside.consumer.per_message_ack).toBe(false);
      expect(outside.results).toMatchObject([{ status: "unknown" }]);

      const unawaitedAsyncSrc = [
        "async function retryMessageAsync(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      try { await env.KV.put(m.id, "1"); m.ack(); } catch { retryMessageAsync(m); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const unawaited = await scanQueue("r40-3-unawaited", unawaitedAsyncSrc);
      expect(unawaited.consumer.per_message_ack).toBe(false);
      expect(unawaited.results).toMatchObject([{ status: "unknown" }]);

      const retryOnlySrc = [
        "function retryMessage(m: Message) { m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
        "    for (const m of batch.messages) {",
        '      try { await env.KV.put(m.id, "1"); throw new Error("fail"); } catch { retryMessage(m); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const retryOnly = await scanQueue("r40-3-retry-only", retryOnlySrc);
      expect(retryOnly.consumer.per_message_ack).toBe(false);
      expect(retryOnly.results).toMatchObject([{ status: "unknown" }]);

      const conditionalRetrySrc = [
        "function maybeRetry(m: Message, ok: boolean) { if (ok) m.retry(); }",
        "export default {",
        "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, cond: boolean) {",
        "    for (const m of batch.messages) {",
        '      try { await env.KV.put(m.id, "1"); m.ack(); } catch { maybeRetry(m, cond); }',
        "    }",
        "  },",
        "};",
      ].join("\n");
      const conditional = await scanQueue("r40-3-conditional", conditionalRetrySrc);
      expect(conditional.consumer.per_message_ack).toBe(false);
      expect(conditional.results).toMatchObject([{ status: "unknown" }]);
    });
  });
});
