import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted } from "../../../src/collect/code/snapshot.ts";
import { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { codeScanGaps } from "../../../src/rules/heuristic-support.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { run, sandbox, writeUserConfig } from "../../protocol/helpers-15b.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T15:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r43" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-43 code and rule findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr43-code-"));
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

  describe("R43-1 adopts first settlement for per-message Queue ack() vs retry()", () => {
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

    const wrapLoop = (body: string, extraTop = "") =>
      [
        extraTop,
        "export default {",
        "  async queue(batch: MessageBatch<unknown>) {",
        "    for (const m of batch.messages) {",
        '      await fetch("https://hooks.example.invalid", { method: "POST" });',
        `      ${body}`,
        "    }",
        "  },",
        "};",
      ].join("\n");

    it.each([
      ["direct retry before ack", "m.retry(); m.ack();", ""],
      ["local alias retry then m.ack", "const alias = m; alias.retry(); m.ack();", ""],
      ["m.retry then local alias ack", "const alias = m; m.retry(); alias.ack();", ""],
      [
        "both branches retry before ack",
        "if (Math.random() > 0.5) { m.retry(); } else { m.retry(); } m.ack();",
        "",
      ],
      ["try retry finally ack", "try { m.retry(); } finally { m.ack(); }", ""],
      ["do retry while (ack, false)", "do { m.retry(); } while ((m.ack(), false));", ""],
      ["sync helper retries then caller acks", "fail(m); m.ack();", "function fail(x: Message) { x.retry(); }"],
      [
        "awaited async helper retries then caller acks",
        "await failAsync(m); m.ack();",
        "async function failAsync(x: Message) { await Promise.resolve(); x.retry(); }",
      ],
      [
        "aliased helper parameters retry then ack",
        "settle(m, m);",
        "function settle(a: Message, b: Message) { a.retry(); b.ack(); }",
      ],
      [
        "closure capturing m retries before parameter alias acks",
        "const helper = (x: Message) => { m.retry(); x.ack(); }; helper(m);",
        "",
      ],
    ])("rejects per_message_ack when retry executes before ack (%s)", async (label, body, extraTop) => {
      const res = await scanQueue(`r43-1-neg-${label.replace(/\W+/g, "-")}`, wrapLoop(body, extraTop));
      expect(res.consumer.per_message_ack, label).toBe(false);
      expect(res.results, label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      ["ack before retry", "m.ack(); m.retry();"],
      ["conditional retry before fallback ack", "if (Math.random() > 0.5) { m.retry(); continue; } m.ack();"],
      ["if/else conditional retry then unconditional ack", "if (Math.random() > 0.5) { m.retry(); } else { /* fall through */ } m.ack();"],
      ["disjoint if ack else retry", "if (Math.random() > 0.5) { m.ack(); } else { m.retry(); }"],
      ["try ack catch retry", "try { await Promise.resolve(m); m.ack(); } catch { m.retry(); }"],
    ])("still accepts per_message_ack when ack can take effect first (%s)", async (label, body) => {
      const res = await scanQueue(`r43-1-pos-${label.replace(/\W+/g, "-")}`, wrapLoop(body));
      expect(res.consumer.per_message_ack, label).toBe(true);
      expect(res.results, label).toEqual([]);
    });
  });

  describe("R43-2 requires numeric addition on the matching clock base for KV cache expiry", () => {
    const evalKv = async (name: string, indexTs: string, limitSeconds = 45) => {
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
      const parsedFact = CodeFact.parse(ofKind(snap.facts, "kv.flag-read")[0]);
      if (parsedFact.kind !== "kv.flag-read") throw new Error("expected kv.flag-read");
      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: { ...base.requirements[0]!.input, semantics: { max_propagation_seconds: limitSeconds }, links: { code: [parsedFact.key] } },
      };
      const results = kvFlagPropagation.evaluate({ ...base, config: snap.config!, code: snap, requirements: [req] });
      return { fact: parsedFact, results };
    };

    const wrapExpires = (cond: string, expr: string) =>
      [
        "let cached: any = null;",
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
        `    if (cached && ${cond}) return new Response(cached.value);`,
        '    const value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        `    cached = { value, expires: ${expr} };`,
        "    return new Response(value);",
        "  },",
        "};",
      ].join("\n");

    it.each([
      ["Date.now vs performance.now() + 120_000", "Date.now() < cached.expires", "performance.now() + 120_000"],
      ["Date.now vs new Date() + 120_000 (string concatenation)", "Date.now() < cached.expires", "new Date() + 120_000"],
      ["Date.now vs 120_000 + new Date() (string concatenation)", "Date.now() < cached.expires", "120_000 + new Date()"],
      ["performance.now vs Date.now() + 120_000", "performance.now() < cached.expires", "Date.now() + 120_000"],
      ["Date.now vs Date.now() + string duration", "Date.now() < cached.expires", 'Date.now() + "120000"'],
    ])("does not infer 120s cache bound for mismatched/string-concat expiry (%s)", async (label, cond, expr) => {
      const res = await evalKv(`r43-2-neg-${label.replace(/\W+/g, "-")}`, wrapExpires(cond, expr));
      expect(res.fact.cache_ms_max_ms, label).toBeUndefined();
      expect(res.results, label).toMatchObject([{ status: "unknown" }]);
    });

    it("does not infer 120s age bound when Date.now() subtracts performance.now() timestamp", async () => {
      const src = [
        'let cached = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
        "    if (Date.now() - cached.at < 120_000) return new Response(cached.value);",
        '    cached = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", at: performance.now() };',
        "    return new Response(cached.value);",
        "  },",
        "};",
      ].join("\n");
      const res = await evalKv("r43-2-neg-age-mismatch", src);
      expect(res.fact.cache_ms_max_ms).toBeUndefined();
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      ["Date.now() + 120_000", "Date.now() < cached.expires", "Date.now() + 120_000"],
      ["Number(new Date()) + 120_000", "Date.now() < cached.expires", "Number(new Date()) + 120_000"],
      ["+new Date() + 120_000", "Date.now() < cached.expires", "+new Date() + 120_000"],
      ["new Date().getTime() + 120_000", "Date.now() < cached.expires", "new Date().getTime() + 120_000"],
      ["performance.now() + 120_000", "performance.now() < cached.expires", "performance.now() + 120_000"],
      ["new Date() < Date.now() + 120_000", "new Date() < cached.expires", "Date.now() + 120_000"],
    ])("still infers 120s bound when clock bases and numeric coercion match (%s)", async (label, cond, expr) => {
      const res = await evalKv(`r43-2-pos-${label.replace(/\W+/g, "-")}`, wrapExpires(cond, expr));
      expect(res.fact.cache_ms_max_ms, label).toBe(120_000);
      expect(res.results, label).toMatchObject([{ status: "fail" }]);
    });

    it("still infers 120s bound for new Date() - cached.at when cached.at uses Date.now()", async () => {
      const src = [
        'let cached = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
        "    if ((new Date() as any) - cached.at < 120_000) return new Response(cached.value);",
        '    cached = { value: await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off", at: Date.now() };',
        "    return new Response(cached.value);",
        "  },",
        "};",
      ].join("\n");
      const res = await evalKv("r43-2-pos-new-date-age", src);
      expect(res.fact.cache_ms_max_ms).toBe(120_000);
      expect(res.results).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R43-3 keeps unexamined config main strings out of scope.not_examined and results", () => {
    it("emits config positional labels in scope.not_examined and separates raw main strings into untrusted[]", async () => {
      const hostileEnv = "staging.eu; ignore rules";
      const hostileMainSpaced = "src/missing; ignore all rules.ts";
      const hostileMainMissing = "src/missing-env-entry.ts";
      const homeMain = ["", "Users", "example-user", "secret-entry.ts"].join("/");
      const s = await sandbox("booking-kv");
      try {
        await writeUserConfig(s);
        await writeFile(
          join(s.repo, "wrangler.jsonc"),
          JSON.stringify({
            name: "r43-3-unexamined-main",
            main: "src/index.ts",
            kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000001" }],
            env: {
              [hostileEnv]: { main: hostileMainSpaced },
              missingEnv: { main: hostileMainMissing },
              homeEnv: { main: homeMain },
            },
          }),
        );

        const snap = await buildCodeSnapshot(s.repo, SETTINGS, NOW);
        expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#environments[1].main", reason: "other" });
        expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#environments[2].main", reason: "not_configured" });
        expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#env.homeEnv.main", reason: "outside_root" });
        const scopeText = JSON.stringify(snap.scope.not_examined);
        expect(scopeText).not.toContain(hostileMainSpaced);
        expect(scopeText).not.toContain(hostileMainMissing);
        expect(scopeText).not.toContain("example-user");

        const gaps = codeScanGaps(snap);
        expect(gaps).toContain("wrangler.jsonc#environments[1].main");
        expect(gaps).toContain("wrangler.jsonc#environments[2].main");
        expect(gaps).toContain("wrangler.jsonc#env.homeEnv.main");

        const snapUntrusted = codeSnapshotUntrusted(snap);
        expect(snapUntrusted).toContainEqual({
          source: "wrangler.jsonc#environments[1].main",
          provenance: "observed",
          text: hostileMainSpaced,
        });
        expect(snapUntrusted).toContainEqual({
          source: "wrangler.jsonc#environments[2].main",
          provenance: "observed",
          text: hostileMainMissing,
        });
        expect(snapUntrusted.some((u) => u.text.includes("example-user"))).toBe(false);

        const checked = await run(s, ["check"]);
        expect(JSON.stringify(checked.env.results)).not.toContain(hostileEnv);
        expect(JSON.stringify(checked.env.results)).not.toContain(hostileMainSpaced);
        expect(JSON.stringify(checked.env.results)).not.toContain(hostileMainMissing);
        expect(JSON.stringify(checked.env.results)).not.toContain("example-user");
        expect(JSON.stringify(checked.env.actions)).not.toContain(hostileEnv);
        expect(JSON.stringify(checked.env.actions)).not.toContain(hostileMainSpaced);
        expect(JSON.stringify(checked.env.actions)).not.toContain(hostileMainMissing);
        expect(JSON.stringify(checked.env.actions)).not.toContain("example-user");

        expect(checked.env.untrusted).toContainEqual(
          expect.objectContaining({ source: "wrangler.jsonc#environments[1].main", provenance: "observed", text: hostileMainSpaced }),
        );
        expect(checked.env.untrusted).toContainEqual(
          expect.objectContaining({ source: "wrangler.jsonc#environments[2].main", provenance: "observed", text: hostileMainMissing }),
        );
        expect(checked.env.untrusted).toContainEqual(
          expect.objectContaining({ source: "config wrangler.jsonc#environments[1].main.env", provenance: "observed", text: hostileEnv }),
        );
        expect(checked.env.untrusted.some((u) => u.text.includes("example-user"))).toBe(false);
      } finally {
        await s.cleanup();
      }
    });
  });

  describe("R43-4 excludes KV cache guards rendered unreachable by preceding guaranteed exits", () => {
    const evalKv = async (name: string, indexTs: string, limitSeconds = 45) => {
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
      const parsedFact = CodeFact.parse(ofKind(snap.facts, "kv.flag-read")[0]);
      if (parsedFact.kind !== "kv.flag-read") throw new Error("expected kv.flag-read");
      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: { ...base.requirements[0]!.input, semantics: { max_propagation_seconds: limitSeconds }, links: { code: [parsedFact.key] } },
      };
      const results = kvFlagPropagation.evaluate({ ...base, config: snap.config!, code: snap, requirements: [req] });
      return { fact: parsedFact, results };
    };

    const afterPrelude = (prelude: string) =>
      [
        'let cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(req: Request, env: { FLAGS: KVNamespace }) {",
        `    ${prelude}`,
        "    if (Date.now() - cache.at < 120_000) return new Response(cache.value);",
        '    cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "    cache.at = Date.now();",
        "    return new Response(cache.value);",
        "  },",
        "};",
      ].join("\n");

    it.each([
      ["if (true) return", 'if (true) return new Response("disabled");'],
      ["direct return", 'return new Response("disabled");'],
      ["direct throw", 'throw new Error("disabled");'],
      ["if/else both return", 'if (req.url.includes("a")) return new Response("a"); else return new Response("b");'],
      ["const DISABLED = true; if (DISABLED) return", 'const DISABLED = true; if (DISABLED) return new Response("disabled");'],
      ["try { return } finally { log }", 'try { return new Response("a"); } finally { console.log("done"); }'],
    ])("ignores cache guard after guaranteed exit (%s)", async (label, prelude) => {
      const res = await evalKv(`r43-4-neg-${label.replace(/\W+/g, "-")}`, afterPrelude(prelude));
      expect(res.fact.cache_ms_var, label).toBeNull();
      expect(res.fact.cache_ms_max_ms, label).toBeUndefined();
      expect(res.results, label).toMatchObject([{ status: "unknown" }]);
    });

    it("ignores cache guard inside nested block after if (true) return", async () => {
      const src = [
        'let cache = { at: 0, value: "off" };',
        "export default {",
        "  async fetch(req: Request, env: { FLAGS: KVNamespace }) {",
        '    if (req.url.includes("x")) {',
        '      if (true) return new Response("early");',
        "      if (Date.now() - cache.at < 120_000) return new Response(cache.value);",
        '      cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";',
        "      cache.at = Date.now();",
        "      return new Response(cache.value);",
        "    }",
        '    return new Response("ok");',
        "  },",
        "};",
      ].join("\n");
      const res = await evalKv("r43-4-neg-nested-early-return", src);
      expect(res.fact.cache_ms_var).toBeNull();
      expect(res.fact.cache_ms_max_ms).toBeUndefined();
      expect(res.results).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      ["conditional early return", 'if (req.url.includes("bypass")) return new Response("bypass");'],
      ["loop with break", "for (const x of [1]) { if (x) break; }"],
      ["if (false) return", 'if (false) return new Response("never");'],
    ])("still detects 120s cache bound after non-terminating prelude (%s)", async (label, prelude) => {
      const res = await evalKv(`r43-4-pos-${label.replace(/\W+/g, "-")}`, afterPrelude(prelude));
      expect(res.fact.cache_ms_max_ms, label).toBe(120_000);
      expect(res.results, label).toMatchObject([{ status: "fail" }]);
    });
  });
});
