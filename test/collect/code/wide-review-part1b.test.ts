import { describe, expect, it } from "vitest";
import { analyzeFile } from "../../../src/collect/code/analyze.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";

const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) => facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

const scan = (text: string, kinds: Record<string, "kv" | "d1" | "queue_producer" | "r2" | "durable_object"> = { FLAGS: "kv", KV: "kv", DB: "d1" }) => {
  const r = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, kinds);
  if (!r.ok) throw new Error("parse failed");
  return r;
};

describe("wide-review Commit 1b: KV and Queue fixes", () => {
  it("OCR-10 extracts app cache TTL from the false branch of an ordered comparison", () => {
    const r = scan(`
      let cache = { at: 0, value: null };
      export default {
        async fetch(req, env) {
          if (Date.now() - cache.at >= Number(env.FLAG_CACHE_MS)) {
            cache = { at: Date.now(), value: await env.FLAGS.get("kill_switch") };
          } else {
            return new Response(cache.value);
          }
          return new Response(cache.value);
        }
      };
    `);
    expect(ofKind(r.facts, "kv.flag-read")[0]?.cache_ms_var).toBe("FLAG_CACHE_MS");
  });

  it("OCR-14/CR-11 rejects new Date(arg) and shadowed Date/performance as clock reads", () => {
    const fixedDate = scan(`
      let cache = { at: 0, value: null };
      async function readFlag(env: Env) {
        if (new Date(0) - cache.at < Number(env.FLAG_CACHE_MS)) return cache.value;
        return await env.FLAGS.get("kill_switch");
      }
    `);
    expect(ofKind(fixedDate.facts, "kv.flag-read")[0]?.cache_ms_var).toBeNull();

    const shadowed = scan(`
      let cache = { at: 0, value: null };
      const Date = { now: () => 0 };
      async function readFlag(env: Env) {
        if (Date.now() - cache.at < Number(env.FLAG_CACHE_MS)) return cache.value;
        return await env.FLAGS.get("kill_switch");
      }
    `);
    expect(ofKind(shadowed.facts, "kv.flag-read")[0]?.cache_ms_var).toBeNull();
  });

  it("CB-2 leaves KV cacheTtl unknown when mutated via an alias of the options object", () => {
    const r = scan(`
      export default {
        async fetch(req, env) {
          const opts = { cacheTtl: 120 };
          const alias = opts;
          alias.cacheTtl = 30;
          return new Response(await env.FLAGS.get("kill_switch", opts));
        }
      };
    `);
    expect(ofKind(r.facts, "kv.flag-read")[0]?.cache_ttl_seconds).toBeNull();

    const r2 = scan(`
      export default {
        async fetch(req, env) {
          const opts = { cacheTtl: 120 };
          const alias = opts;
          opts.cacheTtl = 30;
          return new Response(await env.FLAGS.get("kill_switch", alias));
        }
      };
    `);
    expect(ofKind(r2.facts, "kv.flag-read")[0]?.cache_ttl_seconds).toBeNull();
  });

  it("CR-26 leaves KV cacheTtl unknown after delete opts.cacheTtl", () => {
    const r = scan(`
      export default {
        async fetch(req, env) {
          const opts = { cacheTtl: 60 };
          delete opts.cacheTtl;
          return new Response(await env.FLAGS.get("kill_switch", opts));
        }
      };
    `);
    expect(ofKind(r.facts, "kv.flag-read")[0]?.cache_ttl_seconds).toBeNull();
  });

  it("CR-24 evaluates parseInt on static literals rather than returning the raw argument", () => {
    const r = scan(`
      export default {
        async fetch(req, env) {
          return new Response(await env.FLAGS.get("kill_switch", { cacheTtl: parseInt(60.9, 10) }));
        }
      };
    `);
    expect(ofKind(r.facts, "kv.flag-read")[0]?.cache_ttl_seconds).toBe(60);
  });

  it("CR-27 passes undefined for object-pattern index 0 on RETURNING results", () => {
    const r = scan(`
      export default {
        async queue(batch, env) {
          for (const m of batch.messages) {
            const res = await env.DB.prepare("INSERT OR IGNORE INTO seen(id) VALUES (?) RETURNING id").bind(m.id).run();
            const { results: { 0: row } } = res;
            if (row === 0) continue;
            await fetch("https://example.com/hook", { method: "POST" });
          }
        }
      };
    `);
    const q = ofKind(r.facts, "queue.consumer")[0];
    expect(q?.dedup_signals).not.toContain("dedup_key_before_effect");
    expect(q?.dedup_signals).not.toContain("on_conflict");
  });

  it("CR-18 marks forEach(async ...) partial and does not certify per_message_ack", () => {
    const r = scan(`
      export default {
        async queue(batch, env) {
          batch.messages.forEach(async (m) => {
            await env.KV.put(m.id, "1");
            m.ack();
          });
        }
      };
    `);
    const q = ofKind(r.facts, "queue.consumer")[0];
    expect(q?.side_effects).toContain("kv_write");
    expect(q?.complete).toBe(false);
    expect(q?.per_message_ack).toBe(false);
  });

  it("CR-14 rejects case-variant duplicate Idempotency-Key headers", () => {
    const r = scan(`
      export default {
        async queue(batch, env) {
          for (const m of batch.messages) {
            await fetch("https://example.com/hook", {
              method: "POST",
              headers: { "Idempotency-Key": String(batch.messages.length), "idempotency-key": m.id },
            });
          }
        }
      };
    `);
    const q = ofKind(r.facts, "queue.consumer")[0];
    expect(q?.dedup_signals).not.toContain("idempotency_header");
  });

  it("CR-13 recognizes helper ack called inside the message loop with the loop message", () => {
    const r = scan(`
      function acknowledge(msg) { msg.ack(); }
      export default {
        async queue(batch, env) {
          for (const m of batch.messages) {
            await env.KV.put(m.id, "1");
            acknowledge(m);
          }
        }
      };
    `);
    expect(ofKind(r.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
  });
});
