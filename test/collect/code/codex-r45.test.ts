import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { NOW } from "../../protocol/helpers-15b.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

describe("Round 45 Queue and KV analysis", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-r45-"));
    await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify({
      name: "round-45",
      main: "index.ts",
      queues: { consumers: [{ queue: "jobs" }] },
      kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
    }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function scan(source: string) {
    await writeFile(join(dir, "index.ts"), source);
    return buildCodeSnapshot(dir, ProjectSettings.parse({ project: "round-45" }), NOW);
  }

  const asyncRetry = "async function failAfterRetry(m) { m.retry(); throw new Error('boom'); }";

  it.each([
    ["async helper throws", asyncRetry, "await failAfterRetry(m);", "ack", false],
    ["async helper awaits", "async function f(m) { m.retry(); await fetch('https://example.invalid'); }", "await f(m);", "ack", false],
    ["async wrapper awaits", asyncRetry + "async function f(m) { await failAfterRetry(m); }", "await f(m);", "ack", false],
    ["async wrapper returns", asyncRetry + "async function f(m) { return failAfterRetry(m); }", "await f(m);", "ack", false],
    ["sync wrapper returns", asyncRetry + "function f(m) { return failAfterRetry(m); }", "await f(m);", "ack", false],
    ["sync helper throws", "function f(m) { m.retry(); throw new Error('boom'); }", "f(m);", "ack", false],
    ["async IIFE", "", "await (async () => { m.retry(); throw new Error('boom'); })();", "ack", false],
    ["sync IIFE", "", "(() => { m.retry(); throw new Error('boom'); })();", "ack", false],
    ["sequence", "", "(m.retry(), await fetch('https://example.invalid'));", "ack", false],
    ["assignment target", "", "const local = { value: 0 }; (m.retry(), local).value = await Promise.reject(1);", "ack", false],
    ["arrow wrapper returns a sequence", asyncRetry + "const f = (m) => (0, failAfterRetry(m));", "await f(m);", "ack", false],
    ["conditional rejection", asyncRetry, "await (m === null ? failAfterRetry(m) : failAfterRetry(m));", "ack", false],
    ["logical rejection", asyncRetry, "await (true && failAfterRetry(m));", "ack", false],
    ["optional call rejection", asyncRetry, "await failAfterRetry?.(m);", "ack", false],
    ["default parameter throws", "function stop() { throw 1; } async function f(m, value = (m.retry(), stop())) {}", "await f(m);", "ack", false],
    ["finally falls through", asyncRetry + "function f(m) { try { return failAfterRetry(m); } finally { void 0; } }", "await f(m);", "ack", false],
    ["finally can override rejection", asyncRetry + "function f(m) { try { return failAfterRetry(m); } finally { if (m.body) return 1; } }", "await f(m);", "ack", false],
    ["switch returns a rejection", asyncRetry + "function f(m) { switch (m) { default: return failAfterRetry(m); } }", "await f(m);", "ack", false],
    ["loop returns a rejection", asyncRetry + "function f(m) { while (true) { return failAfterRetry(m); } }", "await f(m);", "ack", false],
    ["ack before rejection", "async function f(m) { m.ack(); throw new Error('boom'); }", "await f(m);", "retry", true],
    ["throw before retry", "async function f(m) { throw new Error('boom'); m.retry(); }", "await f(m);", "ack", true],
    ["only one helper branch retries", "async function f(m) { if (m.body) { m.retry(); throw new Error('boom'); } m.ack(); }", "await f(m);", "ack", true],
    ["only one caller branch retries", asyncRetry, "if (m.body) await failAfterRetry(m); else m.ack();", "ack", true],
    ["sync wrapper returns a literal", "function f() { return 1; }", "await f(); m.ack();", null, true],
    ["arrow wrapper returns a non-thenable", "const f = () => ({ value: 1 });", "await f(); m.ack();", null, true],
    ["discarded Promise", "async function f(m) { await Promise.resolve(); m.retry(); throw 1; }", "f(m); m.ack();", "retry", true],
    ["finally overrides rejection with a literal", asyncRetry + "function f(m) { try { return failAfterRetry(m); } finally { return 1; } }", "await f(m); m.ack();", "retry", true],
  ] as const)("tracks Queue settlement for %s", async (_label, helper, body, catchMethod, acked) => {
    const code = await scan(`
      ${helper}
      export default {
        async queue(batch: MessageBatch<unknown>) {
          for (const m of batch.messages) {
            await fetch("https://hooks.example.invalid", { method: "POST" });
            try { ${body} } catch { ${catchMethod ? `m.${catchMethod}();` : ""} }
          }
        },
      };
    `);
    const consumer = code.facts.find((f) => f.kind === "queue.consumer");
    expect(consumer?.per_message_ack).toBe(acked);
    const results = queuesBatchRedelivery.evaluate({ ...heuristicModel("notify-queue"), config: code.config, code });
    expect(results.map((r) => r.status)).toEqual(acked ? [] : ["unknown"]);
  });

  const expiryGuard = "Date.now() < cache.expires";
  const ageGuard = "Date.now() - cache.at < 120_000";
  const setExpiry = "cache.expires = Date.now() + 120_000;";
  const setAge = "cache.at = Date.now();";

  it.each([
    ["compound subtraction", expiryGuard, setExpiry, "cache.expires -= 119_000;", undefined],
    ["compound addition", expiryGuard, setExpiry, "cache.expires += 1_000;", undefined],
    ["update", expiryGuard, setExpiry, "cache.expires--;", undefined],
    ["delete", expiryGuard, setExpiry, "delete cache.expires;", undefined],
    ["computed write", expiryGuard, setExpiry, 'const key = req.headers.get("k") ?? "expires"; cache[key] = Date.now() + 1_000;', undefined],
    ["destructuring", expiryGuard, setExpiry, "({ x: cache.expires } = { x: Date.now() + 1_000 });", undefined],
    ["for of target", expiryGuard, setExpiry, "for (cache.expires of [Date.now() + 1_000]) {}", undefined],
    ["for in target", expiryGuard, setExpiry, "for (cache.expires in { short: 1 }) {}", undefined],
    ["reassigned alias", expiryGuard, setExpiry, "let alias = cache; alias.expires -= 1; alias = { ...cache };", undefined],
    ["assign", expiryGuard, setExpiry, "Object.assign(cache, { expires: Date.now() + 1_000 });", undefined],
    ["assign with a non-literal source", expiryGuard, setExpiry, "const patch = { expires: Date.now() + 1_000 }; Object.assign(cache, patch);", undefined],
    ["defineProperty", expiryGuard, setExpiry, 'Object.defineProperty(cache, "expires", { value: Date.now() + 1_000 });', undefined],
    ["defineProperties", expiryGuard, setExpiry, "Object.defineProperties(cache, { expires: { value: Date.now() + 1_000 } });", undefined],
    ["Reflect.set", expiryGuard, setExpiry, 'Reflect.set(cache, "expires", Date.now() + 1_000);', undefined],
    ["Reflect.set with a dynamic key", expiryGuard, setExpiry, 'Reflect.set(cache, req.headers.get("k") ?? "expires", 0);', undefined],
    ["Reflect.deleteProperty", expiryGuard, setExpiry, 'Reflect.deleteProperty(cache, "expires");', undefined],
    ["shifted age", ageGuard, setAge, "cache.at -= 119_000;", undefined],
    ["shifted clock write", ageGuard, "", "cache.at = Date.now() - 119_000;", undefined],
    ["assign with a mismatched clock", ageGuard, "", "Object.assign(cache, { at: performance.now() });", undefined],
    ["whole cache compound assignment", ageGuard, setAge, 'cache ??= { at: 0, expires: 0, value: "off", hits: 0 };', undefined],
    ["whole cache destructuring", ageGuard, setAge, "({ cache } = { cache });", undefined],
    ["expiry sibling update", expiryGuard, setExpiry, "cache.hits += 1;", 120_000],
    ["expiry sibling assign", expiryGuard, setExpiry, "Object.assign(cache, { hits: 1 });", 120_000],
    ["expiry sibling definition", expiryGuard, setExpiry, 'Object.defineProperty(cache, "value", { value: "on" });', 120_000],
    ["age sibling update", ageGuard, setAge, "cache.hits += 1;", 120_000],
    ["stable alias sibling update", expiryGuard, setExpiry, "const alias = cache; alias.hits += 1;", 120_000],
    ["nested dynamic clock write", "Date.now() < cache.clock.expires", "cache.clock.expires = Date.now() + 120_000;", "cache.clock[req.url] = 1;", undefined, true],
    ["reassigned sub-object alias", "Date.now() < cache.clock.expires", "cache.clock.expires = Date.now() + 120_000;", 'let alias = cache.clock; if (req.headers.has("swap")) alias = { ...cache.clock }; alias.expires -= 1;', undefined, true],
    ["dynamic write inside a sibling", "Date.now() < cache.clock.expires", "cache.clock.expires = Date.now() + 120_000;", "cache.stats[req.url] = 1;", 120_000, true],
    ["shadowed builtin", expiryGuard, setExpiry, "const Object = { assign() {} }; Object.assign(cache, {});", 120_000],
    ["read-only helper", expiryGuard, setExpiry, "function read(entry) { return entry.value; } read(cache);", 120_000],
  ] as const)("uses supported cache bounds after %s", async (_label, guard, clock, mutation, bound, nested?: boolean) => {
    const slot = nested ? "cache.clock.value" : "cache.value";
    const code = await scan(`
      let cache = { at: 0, expires: 0, value: "off", hits: 0, clock: { expires: 0, value: "off" }, stats: {} };
      export default {
        async fetch(req: Request, env: { FLAGS: KVNamespace }) {
          if (${guard}) return new Response(${slot});
          ${slot} = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
          ${clock}
          ${mutation}
          return new Response(${slot});
        },
      };
    `);
    const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
    expect(fact?.cache_ttl_seconds).toBe(30);
    expect(fact?.cache_ms_max_ms).toBe(bound);
    const model = heuristicModel("flag-short");
    const requirement = model.requirements[0]!;
    const requirements = [{ ...requirement, input: {
      ...requirement.input,
      semantics: { max_propagation_seconds: 45 },
      links: { code: [fact.key] },
    } }];
    const results = kvFlagPropagation.evaluate({ ...model, config: code.config, code, requirements });
    expect(results.map((r) => r.status)).toEqual([bound === undefined ? "unknown" : "fail"]);
  });
});
