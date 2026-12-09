import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T14:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r47" });

describe("Codex round-47 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr47-"));
    await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify({
      name: "codex-r47",
      main: "index.ts",
      kv_namespaces: [
        { binding: "KV", id: "00000000000000000000000000000001" },
        { binding: "FLAGS", id: "00000000000000000000000000000002" },
      ],
      queues: { consumers: [{ queue: "jobs" }] },
    }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function scan(source: string) {
    await writeFile(join(dir, "index.ts"), source);
    return buildCodeSnapshot(dir, SETTINGS, NOW);
  }

  describe("R47-1 checks each allSettled callback's rejection paths", () => {
    const put = 'await env.KV.put(m.id, "1");';
    const safe = `try { ${put} m.ack(); } catch { m.retry(); }`;
    const safeHelper = `async function handleSafe(m, env) { ${safe} }`;

    async function expectSettlement(callback: string, acked: boolean, helpers = "") {
      const code = await scan(`
        ${helpers}
        export default {
          async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {
            await Promise.allSettled(batch.messages.map(${callback}));
          },
        };
      `);
      const consumer = code.facts.find((f) => f.kind === "queue.consumer")!;
      expect(consumer.side_effects).toContain("kv_write");
      expect(consumer.per_message_ack).toBe(acked);
      const model = heuristicModel("notify-queue");
      const req = model.requirements[0]!;
      const requirements = [{ ...req, input: { ...req.input, links: { code: [consumer.key] } } }];
      const results = queuesBatchRedelivery.evaluate({ ...model, config: code.config, code, requirements });
      expect(results.map((r) => r.status)).toEqual(acked ? [] : ["unknown"]);
    }

    it.each([
      ["an unhandled rejected write", `${put} m.ack();`],
      ["a throw after a side effect", `${put} if (m.body) throw 1; m.ack();`],
      ["an unknown helper before ack", `${put} await notify(m); m.ack();`],
      ["an empty catch", `try { ${put} m.ack(); } catch {}`],
      ["a rethrow before settlement", `try { ${put} m.ack(); } catch (e) { throw e; }`],
      ["logging before retry", `try { ${put} m.ack(); } catch (e) { logError(e); m.retry(); }`],
      ["only retries in finally", `try { ${put} } finally { m.retry(); }`],
    ])("leaves settlement unknown for %s", async (_label, body) => {
      await expectSettlement(`async (m) => { ${body} }`, false);
    });

    it("checks the rejection of an async helper returned by a synchronous callback", async () => {
      await expectSettlement(
        "(m) => handleUnsafe(m, env)",
        false,
        `async function handleUnsafe(m, env) { ${put} m.ack(); }`,
      );
    });

    it("accounts for a synchronous throw before allSettled can run", async () => {
      await expectSettlement(
        "(m) => { mayThrowSync(m); return handleSafe(m, env); }",
        false,
        `${safeHelper} function mayThrowSync(m) { if (m.body) throw 1; }`,
      );
    });

    it.each([
      ["retry in catch", safe],
      ["retry before rethrowing", `try { ${put} m.ack(); } catch (e) { m.retry(); throw e; }`],
      ["ack in finally", `try { ${put} } finally { m.ack(); }`],
      ["retry before logging", `try { ${put} m.ack(); } catch (e) { m.retry(); logError(e); }`],
    ])("recognizes settlement through %s", async (_label, body) => {
      await expectSettlement(`async (m) => { ${body} }`, true);
    });

    it("recognizes settlement in a safe async helper returned by a synchronous callback", async () => {
      await expectSettlement("(m) => handleSafe(m, env)", true, safeHelper);
    });
  });

  describe("R47-2 uses reachable KV cache writes", () => {
    const cache = 'let cache = { expires: 0, at: 0, value: "off" };';
    const expiry = "cache.expires = Date.now() + 120_000";
    const expiryGuard = "Date.now() < cache.expires";
    const ageGuard = "Date.now() - cache.at < 120_000";

    async function expectBound(refresh: string, bound: number | undefined, guard = expiryGuard, extra = "") {
      const code = await scan(`
        ${cache}
        ${extra}
        export default {
          async fetch(_req: Request, env: { FLAGS: KVNamespace }) {
            if (${guard}) return new Response(cache.value);
            const value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
            ${refresh}
            return new Response(value);
          },
        };
      `);
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(fact.cache_ttl_seconds).toBe(30);
      expect(fact.cache_ms_max_ms).toBe(bound);
      expect(fact.cache_ms_var).toBeNull();
      const model = heuristicModel("flag-short");
      const req = model.requirements[0]!;
      const requirements = [{
        ...req,
        input: { ...req.input, semantics: { max_propagation_seconds: 45 }, links: { code: [fact.key] } },
      }];
      const results = kvFlagPropagation.evaluate({ ...model, config: code.config, code, requirements });
      expect(results.map((r) => r.status)).toEqual([bound === undefined ? "unknown" : "fail"]);
    }

    it.each([
      ["a false if branch", `if (false) { ${expiry}; }`],
      ["a false constant", `const ENABLED = false; if (ENABLED) { ${expiry}; }`],
      ["an unreachable else", `if (true) {} else { ${expiry}; }`],
      ["after returning from the refresh block", `{ return; ${expiry}; }`],
      ["a false while body", `while (false) { ${expiry}; }`],
      ["a false for body and update", `for (; false; ${expiry}) { ${expiry}; }`],
      ["a false logical and", `false && (${expiry});`],
      ["a true logical or", `true || (${expiry});`],
      ["an unreachable conditional arm", `true ? null : (${expiry});`],
      ["a non-nullish left operand", `1 ?? (${expiry});`],
      ["a non-nullish empty string", `"" ?? (${expiry});`],
      ["a false logical-and assignment", `let enabled = false; enabled &&= (${expiry});`],
      ["a true logical-or assignment", `let enabled = true; enabled ||= (${expiry});`],
      ["a non-nullish assignment target", `let enabled = 0; enabled ??= (${expiry});`],
      ["after breaking from a switch case", `switch (value) { default: break; ${expiry}; }`],
      ["a dead whole-cache replacement", "if (false) { cache = { expires: Date.now() + 120_000, value }; }"],
      ["a dead Object.assign", "if (false) { Object.assign(cache, { expires: Date.now() + 120_000, value }); }"],
    ])("leaves expiry unknown when the only write is in %s", async (_label, write) => {
      await expectBound(`cache.value = value; ${write}`, undefined);
    });

    it.each([
      ["an unreachable helper call", "if (false) setExpiry(cache);", "function setExpiry(c) { c.expires = Date.now() + 120_000; }"],
      ["a false helper argument", "setExpiry(cache, false);", "function setExpiry(c, enabled) { if (enabled) c.expires = Date.now() + 120_000; }"],
      ["after returning from a helper", "setExpiry();", `function setExpiry() { return; ${expiry}; }`],
      ["a dead top-level branch", "", `if (false) { ${expiry}; }`],
    ])("leaves expiry unknown for %s", async (_label, call, extra) => {
      await expectBound(`cache.value = value; ${call}`, undefined, expiryGuard, extra);
    });

    it.each([
      ["a dead branch", "if (false) { cache.at = Date.now(); }", ""],
      ["an uncalled exported helper", "", "export function warm() { cache.at = Date.now(); }"],
    ])("leaves the age bound unknown when the clock is only written in %s", async (_label, write, extra) => {
      await expectBound(`cache.value = value; ${write}`, undefined, ageGuard, extra);
    });

    it.each([
      "cache.value = value;",
      "Object.assign(cache, { value });",
    ])("leaves the expiry unknown when only an unreachable %s stores the flag", async (store) => {
      await expectBound(`${expiry}; if (false) { ${store} }`, undefined);
    });

    it("keeps a reachable expiry despite dead writes and opaque calls", async () => {
      await expectBound(
        `cache.value = value; ${expiry}; if (false) { cache.expires = 0; } if (false) externalMutate(cache);`,
        120_000,
        expiryGuard,
        'if (false) { cache = { expires: 0, at: 0, value: "off" }; Object.assign(cache, { expires: 0 }); }',
      );
    });

    it("keeps the age bound despite a dead write from a different clock", async () => {
      await expectBound(
        "cache.value = value; cache.at = Date.now(); if (false) { cache.at = performance.now(); }",
        120_000,
        ageGuard,
      );
    });

    it("separates reachable writes in different helper call frames", async () => {
      await expectBound(
        "cache.value = value; setExpiry(cache, false); setExpiry(cache, true);",
        120_000,
        expiryGuard,
        "function setExpiry(c, enabled) { if (enabled) { c.expires = Date.now() + 120_000; } }",
      );
    });

    it("accounts for a mismatched clock written by an exported helper", async () => {
      await expectBound(
        "cache.value = value; cache.at = Date.now();",
        undefined,
        ageGuard,
        "export function warm() { cache.at = performance.now(); }",
      );
    });
  });

  it("R47-3 scans a large handler with thousands of non-guard conditionals in under five seconds", async () => {
    const branches = Array.from({ length: 9_800 }, (_, i) => `    if (route === "r${i}") { out = "v${i}"; }`);
    const source = [
      "export default {",
      "  async fetch(req: Request, env: { FLAGS: KVNamespace }) {",
      "    const route = new URL(req.url).pathname;",
      '    let out = "";',
      ...branches,
      '    const flag = await env.FLAGS.get("kill_switch", { cacheTtl: 30 });',
      "    return new Response(flag ?? out);",
      "  },",
      "};",
    ].join("\n");
    await writeFile(join(dir, "index.ts"), source);
    const start = performance.now();
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const elapsed = performance.now() - start;
    expect(code.scope.not_examined.filter((entry) => entry.item === "index.ts")).toEqual([]);
    expect(code.facts.find((f) => f.kind === "kv.flag-read")?.cache_ttl_seconds).toBe(30);
    expect(elapsed).toBeLessThan(5_000);
  }, 10_000);
});
