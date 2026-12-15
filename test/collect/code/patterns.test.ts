// The Worker patterns run in-process here (the child only wraps analyzeFile in stdin/stdout).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { analyzeFile } from "../../../src/collect/code/analyze.ts";
import type { BindingKinds } from "../../../src/collect/code/scan.ts";
import { CodeFact } from "../../../src/core/schema/code.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { queuesIdempotency } from "../../../src/rules/queues-idempotency.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const fixture = (p: string) => readFileSync(new URL(`../../../fixtures/workers/${p}`, import.meta.url), "utf8");
const scan = (text: string, kinds: BindingKinds = {}, path = "src/index.ts") => {
  const r = analyzeFile({ path, text, lang: "ts" }, kinds);
  expect(r.ok).toBe(true);
  // Every fact must survive the snapshot schema, or the whole snapshot would be thrown away.
  z.array(CodeFact).parse(r.facts);
  return r;
};
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) => facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("env.use", () => {
  it("reads the source keys of an assignment pattern without inferring the target's later value", () => {
    const code = `export default { fetch(req, env) {
      let value;
      ({ KV: value } = env);
      ({ OTHER: value } = req);
      return value.get("k");
    } };`;
    const r = scan(code, { KV: "kv" });
    expect(ofKind(r.facts, "env.use").map((f) => f.binding)).toEqual(["KV"]);
    expect(ofKind(r.facts, "kv.op")).toEqual([]);
  });

  it("keeps the location of a computed read distinct from a write", () => {
    const r = scan("export function f(env: Env, k) {\n env[k] = 0;\n return env[k];\n}");
    expect(r.notExamined?.filter((n) => n.reason === "unresolved_binding_read")).toEqual([
      { item: "src/index.ts:3", reason: "unresolved_binding_read" },
    ]);
  });

  it.each([
    ["a nested helper", "function get(e) { return e.K; }", "get(env)"],
    ["a nested helper shadowing a typed one", "const get = (e) => e.K;", "get(env)"],
    ["a rewritten typed helper", "get = e => e.K;", "get(env)"],
    ["a shifted parameter after a spread", "", "get(...rest, env)"],
  ])("reports the env handed to %s without trusting an unrelated parameter", (_, setup, call) => {
    const r = scan(`function get(e: Env, second: Env) { return e; }
      export default { fetch(r, env) { ${setup} return ${call}; } };`);
    expect(r.notExamined).toContainEqual({ item: "src/index.ts:2", reason: "unresolved_binding_read" });
  });
  it("finds env.X, destructuring, a handler's env under any name, this.env and c.env; one fact per binding and file", () => {
    const { facts } = scan(`
      export default {
        async fetch(req, bindings) {
          const { AUTH, DB: db } = env;
          await bindings.KV.get("a");
          return env.KV.get("b");
        },
      };
      export class Room extends DurableObject {
        run() { return this.env.ROOMS; }
      }
      app.get("/", (c) => c.env.HONO);
      const build = process.env.NODE_ENV + import.meta.env.MODE;
    `);
    const uses = ofKind(facts, "env.use");
    expect(uses.map((f) => [f.key, f.fn])).toEqual([
      ["env.use:src/index.ts#AUTH", "fetch"],
      ["env.use:src/index.ts#DB", "fetch"],
      ["env.use:src/index.ts#HONO", "<module>"],
      ["env.use:src/index.ts#KV", "fetch"],
      ["env.use:src/index.ts#ROOMS", "Room.run"],
    ]);
    expect(uses.find((f) => f.binding === "KV")?.loc).toEqual({ file: "src/index.ts", line: 5, column: 25 });
  });

  it("treats a parameter typed Env or *Env as the env, whatever its name", () => {
    const { facts } = scan("export async function claim(bindings: BookingEnv, slot: string) { return bindings.BOOKINGS.get(slot); }\nexport function f({ KV }: Env) { return KV.list(); }\n", {
      BOOKINGS: "kv",
      KV: "kv",
    });
    expect(facts.map((f) => f.key)).toEqual(["env.use:src/index.ts#BOOKINGS", "env.use:src/index.ts#KV", "kv.op:src/index.ts#claim", "kv.op:src/index.ts#f"]);
  });

  // `book(e)` called as `book(env)` from another file: `e` is not known as the env here, so its D1 calls give no facts.
  it.each([
    ["a parameter", 'export async function book(e, slot) {\n  return e.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run();\n}\n'],
    ["a destructured parameter", 'export async function book({ DB }, slot) {\n  return DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run();\n}\n'],
    ["a field of a class that keeps the env under another name", 'export class Booking { constructor(e) { this.e = e; }\n  book(slot) { return this.e.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run(); } }\n'],
    ["a parameter property", 'export class Booking { constructor(private readonly bindings: Bindings) {}\n  book(slot) { return this.bindings.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run(); } }\n'],
    ["a member of a parameter", 'export async function book(opts, slot) {\n  return opts.env2.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run();\n}\n'],
  ])("reports a configured binding read off %s it does not take for the env", (_, text) => {
    const r = scan(text, { DB: "d1" }, "src/book.ts");
    expect(ofKind(r.facts, "d1.statement")).toEqual([]);
    expect(r.notExamined).toEqual([{ item: expect.stringMatching(/^src\/book\.ts:[12]$/), reason: "other" }]);
  });

  it("does not report a binding read off the env, or a member that names no binding", () => {
    const r = scan('export async function book(env: Env, slot, row) {\n  console.log(row.name, row.slot);\n  return env.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run();\n}\n', { DB: "d1" });
    expect(ofKind(r.facts, "d1.statement")).toHaveLength(1);
    expect(r.notExamined).toEqual([]);
  });

  it.each([
    ["this.env", 'export class Booking { constructor(env) { this.env = env; }\n  book(slot) { return this.env.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run(); } }\n'],
    ["c.env", 'app.post("/b", (c) => c.env.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(1).run());\n'],
    ["a deeper .env", 'export async function book(x, slot) {\n  return x.ctx.env.DB.prepare("INSERT INTO b (slot) VALUES (?)").bind(slot).run();\n}\n'],
    ["process.env and import.meta.env, which hold no bindings", 'export function f() {\n  return [process.env.DB, import.meta.env.DB];\n}\n'],
  ])("does not report a binding read off %s", (_, text) => {
    const r = scan(text, { DB: "d1" });
    expect(r.notExamined).toEqual([]);
  });

  it("reports a binding handed to other code: its calls there are not seen", () => {
    const r = scan("export async function f(env: Env, slot) {\n  return claim(env.BOOKINGS, slot);\n}\n", { BOOKINGS: "kv" });
    expect(ofKind(r.facts, "kv.op")).toEqual([]);
    expect(r.notExamined).toEqual([{ item: "src/index.ts:2", reason: "other" }]);
  });

  it.each([
    ["through a conditional", "save(c ? env.KV : env.KV2);"],
    ["through a logical fallback", "save(env.KV ?? env.KV2);"],
    ["in an array", "saveAll([env.KV]);"],
    ["spread from an array", "saveAll(...[env.KV]);"],
    ["returned through a conditional", "return c ? env.KV : null;"],
  ])("reports a binding handed to other code %s", (_, body) => {
    const r = scan(`export async function f(env: Env, c) {\n  ${body}\n}\n`, { KV: "kv", KV2: "kv" });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts:2", reason: "other" });
  });

  // A workspace package that receives the env uses its bindings where the scanner cannot see.
  it.each([
    ["a named import", 'import { book } from "@acme/booking";', "return book(env, req);"],
    ["a member of a namespace import", 'import * as svc from "booking-lib";', "return svc.book(req, env);"],
    ["a class from a package", 'import { Booking } from "@acme/booking";', "return new Booking(env).run(req);"],
    ["an object holding it", 'import { book } from "@acme/booking";', "return book({ env, req });"],
    ["this.env", 'import { book } from "@acme/booking";', "return book(this.env, req);"],
  ])("reports the env handed to a package through %s", (_, imports, body) => {
    const r = scan(`${imports}\nexport default {\n  async fetch(req, env) {\n    ${body}\n  },\n};\n`);
    expect(r.notExamined).toEqual([{ item: "src/index.ts:4", reason: "unresolved_binding_read" }]);
  });

  // The callee's binding calls on `e` are not seen (ast.ts envTyped shortcut), so the hand-off is reported instead.
  it("reports the env handed to a same-file function whose parameter is not seen as the env", () => {
    const text = (params: string) => `async function claim(${params}) {\n  return null;\n}\nexport default { async fetch(req, env) { return claim(env, "a"); } };\n`;
    expect(scan(text("e, slot")).notExamined).toEqual([{ item: "src/index.ts:4", reason: "unresolved_binding_read" }]);
    expect(scan(text("env, slot")).notExamined).toEqual([{ item: "src/index.ts:4", reason: "unresolved_binding_read" }]);
    expect(scan(text("e: Env, slot")).notExamined).toEqual([]);
    expect(scan(text("this: Env, e, slot")).notExamined).toEqual([{ item: "src/index.ts:4", reason: "unresolved_binding_read" }]);
    expect(scan(text("this: void, e: Env, slot")).notExamined).toEqual([]);
    expect(scan(text("{ KV }, slot")).notExamined).toEqual([{ item: "src/index.ts:4", reason: "unresolved_binding_read" }]);
  });

  it("defers only a relative call to the walker, skipping a typed local and a platform constructor", () => {
    const r = scan(
      'import { book } from "./booking";\nimport { DurableObject } from "cloudflare:workers";\nfunction local(env: Env) { return env; }\nexport default { async fetch(req, env) { local(env); return book(env, req); } };\nexport class Room extends DurableObject { constructor(ctx, env) { super(ctx, env); } }\n',
    );
    expect(r.envCalls).toEqual([{ spec: "./booking", imported: "book", index: 0, item: "src/index.ts:4" }]);
    expect(r.notExamined).toEqual([]);
  });

  it("does not report a binding only tested by a conditional", () => {
    expect(scan("export function f(env: Env) { return env.KV ? 1 : 0; }\n", { KV: "kv" }).notExamined).toEqual([]);
  });

  it("accounts for a handler's erased this without confusing request properties with env bindings", () => {
    const r = scan("export default { fetch(this: void, r, e) { return r.url + e.K; } };");
    expect(ofKind(r.facts, "env.use").map((f) => f.binding)).toEqual(["K"]);
  });

  it("does not treat platform calls or a conditional test as handing off the env", () => {
    const r = scan(`import { withEnv } from "cloudflare:workers";
      import { get } from "./helper";
      export default { async fetch(r, env) {
        withEnv(env, () => null);
        return get(env ? { ctx: r } : {});
      } };`);
    expect(r.envCalls).toBeUndefined();
    expect(r.notExamined).toEqual([]);
  });

  // Pins the shortcut in ast.ts envTyped: an untyped env under another name is not followed; its binding reads are reported.
  it("does not see the env in an untyped parameter under another name (known limit), and reports where its bindings are read", () => {
    const r = scan("export async function claim(e, slot) {\n  const v = await e.KV.get(slot);\n  if (!v) await e.KV.put(slot, '1');\n}\n", { KV: "kv" });
    expect(r.facts).toEqual([]);
    expect(r.notExamined).toEqual([
      { item: "src/index.ts:2", reason: "other" },
      { item: "src/index.ts:3", reason: "other" },
    ]);
  });

  it("reports env[name] with a computed name instead of guessing", () => {
    const r = scan("export function f(env: Env, name) { return env[name]; }\n");
    expect(ofKind(r.facts, "env.use")).toEqual([]);
    expect(r.notExamined).toEqual([{ item: "src/index.ts:1", reason: "unresolved_binding_read" }]);
  });
});

describe("KV", () => {
  it("finds kv.read-then-write in claimSlot of booking-kv", () => {
    const { facts } = scan(fixture("booking-kv/src/booking.ts"), { BOOKINGS: "kv" }, "src/booking.ts");
    expect(ofKind(facts, "kv.read-then-write")).toEqual([
      {
        kind: "kv.read-then-write",
        key: "kv.read-then-write:src/booking.ts#claimSlot",
        binding: "BOOKINGS",
        key_expr: "key",
        fn: "claimSlot",
        get_loc: { file: "src/booking.ts", line: 8, column: 23 },
        put_loc: { file: "src/booking.ts", line: 10, column: 8 },
      },
    ]);
  });

  it("does not pair a read and a write of different keys", () => {
    const { facts } = scan("export async function f(env: Env, a, b) { if (!(await env.KV.get(a))) await env.KV.put(b, '1'); }\n", { KV: "kv" });
    expect(ofKind(facts, "kv.op").map((f) => f.op)).toEqual(["get", "put"]);
    expect(ofKind(facts, "kv.read-then-write")).toEqual([]);
  });

  it("tells apart keys whose strings differ only in whitespace, but not a key split over lines", () => {
    const strings = scan('export async function f(env: Env, id) { if (!(await env.KV.get("user  1"))) await env.KV.put("user 1", "x"); if (!(await env.KV.get(`a  ${id}`))) await env.KV.put(`a ${id}`, "y"); }', { KV: "kv" });
    expect(ofKind(strings.facts, "kv.read-then-write")).toEqual([]);
    const lines = scan('export async function f(env: Env, id) { if (!(await env.KV.get("slot:" +\n    id))) await env.KV.put("slot:" + id, "x"); }', { KV: "kv" });
    expect(ofKind(lines.facts, "kv.read-then-write").map((f) => f.key_expr)).toEqual(['"slot:" + id']);
  });

  it("keeps KV ops only on bindings the config types as KV; an R2 get above does not shift KV keys", () => {
    const body = "export async function f(env: Env) { await env.FILES.get('a'); await env.UNTYPED.get('b'); return env.KV.get('c'); }\n";
    const r = scan(body, { KV: "kv", FILES: "r2" });
    expect(ofKind(r.facts, "kv.op").map((f) => [f.key, f.binding])).toEqual([["kv.op:src/index.ts#f", "KV"]]);
    expect(r.notExamined).toEqual([{ item: "src/index.ts#UNTYPED", reason: "unknown_binding_kind" }]);
  });

  it("finds a kill switch read with the cache time var the function reads", () => {
    const { facts } = scan(
      [
        "export default {",
        "  async fetch(request, env) {",
        "    const cacheMs = Number(env.KILL_SWITCH_CACHE_MS);",
        '    const killed = await env.CONFIG.get("checkout", { cacheTtl: cacheMs / 1000 });',
        '    const theme = await env.CONFIG.get("theme");',
        "    return new Response(killed ?? theme);",
        "  },",
        "};",
      ].join("\n"),
      { CONFIG: "kv", KILL_SWITCH_CACHE_MS: "var" },
    );
    expect(ofKind(facts, "kv.flag-read")).toEqual([
      {
        kind: "kv.flag-read",
        key: "kv.flag-read:src/index.ts#fetch",
        binding: "CONFIG",
        key_expr: '"checkout"',
        fn: "fetch",
        cache_ms_var: null,
        cache_ttl_ms_var: "KILL_SWITCH_CACHE_MS",
        loc: { file: "src/index.ts", line: 4, column: 25 },
      },
    ]);
  });

  // An unrelated TTL elsewhere would add its time to the 60 s floor and could turn the rule into a wrong fail.
  it("does not take a cache time var that another function reads", () => {
    const { facts } = scan('export async function session(env: Env) { return Number(env.SESSION_TTL); }\nexport async function gate(env: Env) { return env.FEATURE_FLAGS.get("checkout"); }\n', {
      FEATURE_FLAGS: "kv",
      SESSION_TTL: "var",
    });
    expect(ofKind(facts, "kv.flag-read").map((f) => [f.fn, f.cache_ms_var])).toEqual([["gate", null]]);
  });

  it("treats every read of a namespace named like a flag store as a flag read", () => {
    const { facts } = scan('export async function f(env: Env) { const enabled = await env.FEATURE_FLAGS.get("new-checkout"); return enabled === "on"; }\n', {
      FEATURE_FLAGS: "kv",
    });
    expect(ofKind(facts, "kv.flag-read").map((f) => [f.binding, f.key_expr, f.cache_ms_var])).toEqual([["FEATURE_FLAGS", '"new-checkout"', null]]);
  });
});

describe("queue consumer", () => {
  it("notify-queue: fetch in the message loop, no per-message ack, no dedup signal", () => {
    const { facts } = scan(fixture("notify-queue/src/index.ts"), { NOTIFY_QUEUE: "queue_producer", WEBHOOK_URL: "var", API_TOKEN: "var" });
    expect(ofKind(facts, "queue.consumer")).toEqual([
      {
        kind: "queue.consumer",
        key: "queue.consumer:src/index.ts#queue",
        fn: "queue",
        side_effects: ["external_fetch"],
        per_message_ack: false,
        dedup_signals: [],
        complete: true,
        loc: { file: "src/index.ts", line: 20, column: 8 },
      },
    ]);
    expect(ofKind(facts, "queue.produce").map((f) => f.key)).toEqual(["queue.produce:src/index.ts#fetch"]);
  });

  it("tells a consumer it could not follow apart from one with no side effects", () => {
    const none = scan("export default { async queue(batch) { for (const m of batch.messages) { console.log(m.id); m.ack(); } } };");
    expect(ofKind(none.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: true });
    expect(none.notExamined).toEqual([]);
    const hidden = scan('import { deliver } from "./deliver";\nexport default { async queue(batch, env) { for (const m of batch.messages) { await deliver(m, env); m.ack(); } } };');
    expect(ofKind(hidden.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: false });
    expect(hidden.notExamined).toEqual([
      { item: "src/index.ts#queue", reason: "other" },
      { item: "src/index.ts:2", reason: "other" },
    ]);
  });

  it.each([
    ["an imported handler", 'import { handleQueue } from "./consumer";\nexport default { async fetch() { return new Response(); }, queue: handleQueue };'],
    ["a member of another object", 'import { worker } from "./worker";\nexport default { queue: worker.queue };'],
  ])("still gives %s a consumer fact, marked incomplete", (_, text) => {
    const r = scan(text);
    expect(ofKind(r.facts, "queue.consumer")).toEqual([
      {
        kind: "queue.consumer",
        key: "queue.consumer:src/index.ts#queue",
        fn: "queue",
        side_effects: [],
        per_message_ack: false,
        dedup_signals: [],
        complete: false,
        loc: expect.objectContaining({ file: "src/index.ts", line: 2 }),
      },
    ]);
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("the snapshot schema still accepts a consumer fact without `complete` (older records)", () => {
    const old = { kind: "queue.consumer", key: "queue.consumer:src/index.ts#queue", fn: "queue", side_effects: [], per_message_ack: false, dedup_signals: [] };
    expect(CodeFact.parse({ ...old, loc: { file: "src/index.ts", line: 1, column: 0 } })).not.toHaveProperty("complete");
  });

  it("a dedup row written with ON CONFLICT DO NOTHING before fetch is a dedup signal; acks are seen", () => {
    const { facts } = scan(
      `export default {
        async queue(batch, env) {
          for (const msg of batch.messages) {
            const { meta } = await env.DB.prepare("INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING").bind(msg.body.id).run();
            if (meta.changes === 0) { msg.ack(); continue; }
            await fetch("https://hooks.example.invalid", { method: "POST", headers: { "Idempotency-Key": msg.body.id } });
            msg.ack();
          }
        },
      };`,
      { DB: "d1" },
    );
    expect(ofKind(facts, "queue.consumer")[0]).toMatchObject({
      side_effects: ["external_fetch", "d1_write"],
      per_message_ack: true,
      dedup_signals: ["dedup_key_before_effect", "on_conflict", "idempotency_header"],
      complete: true,
    });
  });

  // Each of these still repeats the fetch when a message comes twice: none is a sign of deduplication.
  it.each([
    ["an unchecked ON CONFLICT DO NOTHING before the fetch", "await env.DB.prepare('INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING').bind(m.body.id).run(); await fetch(URL);"],
    ["an unchecked INSERT OR IGNORE before the fetch", "await env.DB.prepare('INSERT OR IGNORE INTO sent (id) VALUES (?)').bind(m.body.id).run(); await fetch(URL);"],
    ["an upsert after the fetch", "await fetch(URL); await env.DB.prepare('INSERT INTO sent (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET at = 1').bind(m.body.id).run();"],
    ["a checked DO NOTHING after the fetch", "await fetch(URL); const r = await env.DB.prepare('INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING').bind(m.body.id).run(); if (r.meta.changes === 0) return;"],
    ["a checked upsert before the fetch", "const r = await env.DB.prepare('INSERT OR REPLACE INTO sent (id) VALUES (?)').bind(m.body.id).run(); if (r.meta.changes === 0) continue; await fetch(URL);"],
    ["a DO NOTHING run before the fetch but checked after it", "const r = await env.DB.prepare('INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING').bind(m.body.id).run(); await fetch(URL); if (r.meta.changes === 0) console.log('dup');"],
    ["a DO NOTHING whose destructured result is checked after the fetch", "const { meta } = await env.DB.prepare('INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING').bind(m.body.id).run(); await fetch(URL); if (meta.changes === 0) console.log('dup');"],
  ])("gives no dedup signal for %s", (_, body) => {
    const r = scan(`const URL = "https://hooks.example.invalid";\nexport default { async queue(batch, env) { for (const m of batch.messages) { ${body} } } };`, { DB: "d1" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: [], complete: true });
  });

  // What the unfollowed call does is not seen, so the insert may guard nothing: no signal on a partial consumer.
  it.each([
    ["an unchecked INSERT OR IGNORE", "await env.DB.prepare('INSERT OR IGNORE INTO seen (id) VALUES (?)').bind(m.body.id).run();"],
    ["a checked INSERT OR IGNORE", "const r = await env.DB.prepare('INSERT OR IGNORE INTO seen (id) VALUES (?)').bind(m.body.id).run(); if (r.meta.changes === 0) continue;"],
  ])("gives no dedup signal for %s followed by imported code", (_, body) => {
    const r = scan(`import { notify } from "./notify";\nexport default { async queue(batch, env) { for (const m of batch.messages) { ${body} await notify(m); } } };`, { DB: "d1" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["d1_write"], dedup_signals: [], complete: false });
  });

  // Code not examined that runs before the claim may repeat its effects on a duplicate: the claim guards only what follows it.
  const CLAIM = "const r = await env.DB.prepare('INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING').bind(m.body.id).run(); if (r.meta.changes === 0) continue;";
  it.each([
    ["after code it does not examine", `await notify(m); ${CLAIM} await fetch(URL);`, []],
    ["before code it does not examine", `${CLAIM} await notify(m); await fetch(URL);`, ["dedup_key_before_effect", "on_conflict"]],
  ])("counts a claim run %s only when it comes first", (_, body, signals) => {
    const r = scan(
      `import { notify } from "./notify";
      const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) { for (const m of batch.messages) { ${body} m.ack(); } } };`,
      { DB: "d1" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: signals, complete: false });
  });

  // The name of the header alone is no sign that a request sends it: the scanner counts it only where a header is set.
  it.each([
    ["read from a response", false, 'const res = await fetch(URL, { method: "POST", body: JSON.stringify(m.body) }); console.log(res.headers.get("Idempotency-Key"));'],
    ["read from the message", true, 'await fetch(URL, { method: "POST", body: JSON.stringify(m.body), headers: { "X-Id": m.body.headers["idempotency-key"] } });'],
    ["kept in a const that no request sends", true, 'const H = "Idempotency-Key"; await fetch(URL, { method: "POST", body: JSON.stringify(m.body) });'],
    ["destructured from the message's headers", true, 'const { "Idempotency-Key": k } = m.body.headers; await fetch(URL, { method: "POST", body: JSON.stringify({ k }) });'],
    ["as a key of an object only logged", true, 'console.log({ "Idempotency-Key": m.body.key }); await fetch(URL, { method: "POST", body: JSON.stringify(m.body) });'],
    ["as a key of an object kept in a const no request sends", true, 'const extra = { "Idempotency-Key": m.body.key }; await fetch(URL, { method: "POST", body: JSON.stringify(m.body) });'],
    ["given to set() on a Map", false, 'const seen = new Map(); seen.set("Idempotency-Key", m.body.key); await fetch(URL, { method: "POST", body: JSON.stringify(m.body) });'],
    ["set on a response's headers", false, 'const res = await fetch(URL, { method: "POST", body: JSON.stringify(m.body) }); res.headers.set("Idempotency-Key", m.body.key);'],
  ])("gives no idempotency_header signal for the header's name %s", (_, complete, body) => {
    const r = scan(`const URL = "https://hooks.example.invalid";\nexport default { async queue(batch, env) { for (const m of batch.messages) { ${body} m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], dedup_signals: [], complete });
  });

  // Review Focus 2: each header object kept in a const is followed to where it goes; looking for its readers in the
  // whole block for each one takes seconds per thousand.
  it("tells where many header objects go without searching the block for each", () => {
    const consts = Array.from({ length: 5000 }, (_, i) => `const h${i} = { "Idempotency-Key": m.body.id + ${i} }; console.log(h${i});`).join("\n");
    const r = scan(`const URL = "https://hooks.example.invalid";\nexport default { async queue(batch, env) { for (const m of batch.messages) {\n${consts}\nawait fetch(URL, { method: "POST" }); m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], dedup_signals: [], complete: true });
  });

  it.each([
    ["a key of a header object", true, 'await fetch(URL, { method: "POST", headers: { "Idempotency-Key": m.body.key } });'],
    ["Headers.set()", false, 'const h = new Headers(); h.set("Idempotency-Key", m.body.key); await fetch(URL, { method: "POST", headers: h });'],
    ["Headers.append()", false, 'const h = new Headers(); h.append("idempotency-key", m.body.key); await fetch(URL, { method: "POST", headers: h });'],
    ["a key of a header object kept in a const", true, 'const headers = { "Idempotency-Key": m.body.key }; await fetch(URL, { method: "POST", headers });'],
    ["a key of the headers of a Request", false, 'await fetch(new Request(URL, { method: "POST", headers: { "Idempotency-Key": m.body.key } }));'],
    ["a key of an object given to new Headers()", false, 'await fetch(URL, { method: "POST", headers: new Headers({ "Idempotency-Key": m.body.key }) });'],
    ["set() on the headers of a Request", false, 'const req = new Request(URL, { method: "POST" }); req.headers.set("Idempotency-Key", m.body.key); await fetch(req);'],
  ])("gives the idempotency_header signal for the header set as %s", (_, complete, body) => {
    const r = scan(`const URL = "https://hooks.example.invalid";\nexport default { async queue(batch, env) { for (const m of batch.messages) { ${body} m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], dedup_signals: ["idempotency_header"], complete });
  });

  it("counts resuming an R2 multipart upload as an R2 write, as creating one is", () => {
    const r = scan(
      "export default { async queue(batch, env) { for (const m of batch.messages) { const up = env.FILES.resumeMultipartUpload(m.body.key, m.body.uploadId); await up.uploadPart(m.body.part, m.body.data); } } };",
      { FILES: "r2" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["r2_write"], per_message_ack: false, complete: true });
  });

  it("counts ON CONFLICT DO NOTHING when such inserts are all the consumer does", () => {
    const r = scan("export default { async queue(batch, env) { for (const m of batch.messages) await env.DB.prepare('INSERT OR IGNORE INTO seen (id) VALUES (?)').bind(m.body.id).run(); } };", {
      DB: "d1",
    });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["d1_write"], dedup_signals: ["on_conflict"] });
  });

  it("an ack in a loop of its own, after the effects, is not a per-message ack", () => {
    const r = scan(`export default {
      async queue(batch, env) {
        for (const m of batch.messages) await fetch("https://hooks.example.invalid", { body: String(m.id) });
        batch.messages.forEach((m) => m.ack());
      },
    };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: false, complete: true });
  });

  // SQL that is not a literal SELECT may write; it counts as a write, as exec() does.
  it.each([
    ["SQL kept in a const", "const sql = 'INSERT INTO sent (id) VALUES (?)'; await env.DB.prepare(sql).bind(m.id).run();", true],
    ["a template with a substitution", "await env.DB.prepare(`INSERT INTO ${TABLE} (id) VALUES (?)`).bind(m.id).run();", true],
    ["a CTE write", "await env.DB.prepare('WITH v AS (SELECT ? AS id) INSERT INTO sent (id) SELECT id FROM v').bind(m.id).run();", false],
  ])("counts D1 SQL it cannot classify (%s) as a write in a consumer", (_, body, reported) => {
    const r = scan(`const TABLE = "sent";\nexport default { async queue(batch, env) { for (const m of batch.messages) { ${body} m.ack(); } } };`, { DB: "d1" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["d1_write"], per_message_ack: true, complete: true });
    expect(r.notExamined).toEqual(reported ? [{ item: "src/index.ts:2", reason: "orm_or_dynamic_sql" }] : []);
  });

  it("a literal SELECT in a consumer is a read, not a side effect", () => {
    const r = scan("export default { async queue(batch, env) { for (const m of batch.messages) { await env.DB.prepare('SELECT 1 FROM sent WHERE id = ?').bind(m.id).first(); m.ack(); } } };", {
      DB: "d1",
    });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: true });
  });

  it("follows same-file helpers, and reports a call into imported code", () => {
    const r = scan(
      `import { notify } from "./notify";
      async function send(env: Env, m) { await env.OUT.send(m.body); }
      export default {
        async queue(batch, env) {
          await Promise.allSettled(batch.messages.map(async (m) => { await send(env, m); await notify(m); if (m.id) m.ack(); }));
        },
      };`,
      { OUT: "queue_producer" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], per_message_ack: false, dedup_signals: ["message_id_check"], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("follows this.method() in a class-based entrypoint; a member call on an import counts as not followed", () => {
    const r = scan(
      `import * as mail from "./mail";
      export default class extends WorkerEntrypoint {
        async queue(batch) { for (const m of batch.messages) { await this.deliver(m); await mail.log(m); } }
        async deliver(m) { await this.env.FILES.put(m.id, m.body); }
      }`,
      { FILES: "r2" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ key: "queue.consumer:src/index.ts#queue", side_effects: ["r2_write"], per_message_ack: false, complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("follows this.method() to a sibling of an object-literal export, and a method of a same-file object", () => {
    const sibling = scan(`export default {
      async queue(batch, env) { for (const m of batch.messages) { await this.process(m, env); m.ack(); } },
      async process(m, env) { await fetch("https://hooks.example.invalid", { method: "POST", body: JSON.stringify(m.body) }); },
    };`);
    expect(ofKind(sibling.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
    expect(sibling.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
    const helper = scan(`const svc = { async handle(m, env: Env) { await env.OUT.send(m.body); }, log: (m) => console.log(m.id) };
    export default { async queue(batch, env) { for (const m of batch.messages) { await svc.handle(m, env); svc.log(m); } } };`, {
      OUT: "queue_producer",
    });
    expect(ofKind(helper.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], complete: false });
    expect(helper.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it.each([
    ["handle.call(this, m, env)", "for (const m of batch.messages) await handle.call(this, m, env);"],
    ["handle.apply(this, [m, env])", "for (const m of batch.messages) await handle.apply(this, [m, env]);"],
    ["a callback: map(handle)", "await Promise.all(batch.messages.map(handle));"],
    ["a bound callback: forEach(handle.bind(null))", "batch.messages.forEach(handle.bind(null));"],
    ["an object holding it: { handle }", "for (const m of batch.messages) await svc.handle(m, env);"],
    ["an object holding it: { run: handle }", "for (const m of batch.messages) await svc.run(m, env);"],
    ["a local holding it: map(h)", "const h = handle; await Promise.all(batch.messages.map(h));"],
    ["a local holding a bound copy: forEach(h)", "const h = handle.bind(null); batch.messages.forEach(h);"],
    ["a function declared in the consumer then passed to an unexamined iterator", "function inner(m) { return handle(m, env); } runBatch(inner);"],
    ["a top-level alias: map(send)", "await Promise.all(batch.messages.map(send));"],
    ["an alias of an alias: map(again)", "await Promise.all(batch.messages.map(again));"],
    ["a local holding a conditional: forEach(h)", "const h = env.FAST ? handle : ack; batch.messages.forEach(h);"],
    ["a local holding a fallback: forEach(h)", "const h = handle ?? ack; batch.messages.forEach(h);"],
    ["a local alias bound: forEach(h.bind(null))", "const h = handle; batch.messages.forEach(h.bind(null));"],
    ["a conditional local handed to a same-file runner", "const h = env.FAST ? handle : ack; each(batch.messages, h);"],
  ])("finds effects of a same-file function reached through %s in a partial scan", (_, body) => {
    const r = scan(`async function handle(m, env) { await fetch("https://hooks.example.invalid", { body: String(m.id) }); }
      function ack(m) { m.ack(); }
      function each(list, cb) { list.forEach(cb); }
      const svc = { handle, run: handle };
      const send = handle;
      const again = send;
      export default { async queue(batch, env) { ${body} } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("follows a local helper passed to the batch's own forEach", () => {
    const r = scan(`async function handle(m, env) { await fetch("https://hooks.example.invalid", { body: String(m.id) }); }
      export default { async queue(batch, env) {
        function inner(m) { return handle(m, env); }
        batch.messages.forEach(inner);
      } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: true });
  });

  // Each of these hides what the call does: the consumer is reported, never shown as free of side effects.
  it.each([
    ["an imported class and a call on its instance", `import { Notifier } from "./notifier";
      export default { async queue(batch, env) { const n = new Notifier(env); for (const m of batch.messages) await n.send(m.body); } };`],
    ["this.method() that is not there", "export default { async queue(batch, env) { for (const m of batch.messages) await this.deliver(m, env); } };"],
    ["a service binding, whose effects are not modelled", "export default { async queue(batch, env) { for (const m of batch.messages) await env.AUTH.fetch(m.body.url); } };"],
    ["a client made by an unknown function", "export default { async queue(batch, env) { const client = makeClient(); for (const m of batch.messages) await client.post(m.body); } };"],
    ["a field of the class", `export default class extends WorkerEntrypoint {
      async queue(batch) { for (const m of batch.messages) await this.mailer.send(m.body); }
    }`],
    ["a module loaded with import()", 'export default { async queue(batch, env) { const mod = await import("./mailer"); for (const m of batch.messages) await mod.send(m.body); } };'],
    ["an imported template tag", `import { sql } from "./db";
      export default { async queue(batch, env) { for (const m of batch.messages) await sql\`INSERT INTO sent VALUES (\${m.id})\`; } };`],
  ])("reports a consumer that reaches %s", (_, text) => {
    const r = scan(text, { OUT: "queue_producer", AUTH: "service" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it.each([
    ["a direct call", "for (const m of batch.messages) await save(env, m);", true],
    ["a bound callback", "batch.messages.forEach(save.bind(null, env));", false],
  ])("detects queue sends when %s passes the Worker env to a helper", (_, body, complete) => {
    const r = scan(`async function save(e, m) { await e.OUT.send(m.body); }
      export default { async queue(batch, env) { ${body} } };`, { OUT: "queue_producer" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], complete });
    if (!complete) expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // A function from code not examined, handed to a call that runs it: the call is seen, what it runs is not.
  it.each([
    ["map(importedFn)", "await Promise.all(batch.messages.map(deliver));"],
    ["forEach(importedFn)", "batch.messages.forEach(deliver);"],
    [".then(importedFn)", "for (const m of batch.messages) await Promise.resolve(m).then(deliver);"],
    ["setTimeout(importedFn, 0, m)", "for (const m of batch.messages) setTimeout(deliver, 0, m);"],
    ["Reflect.apply(importedFn, null, [m])", "for (const m of batch.messages) Reflect.apply(deliver, null, [m]);"],
    ["new Promise(importedFn)", "await new Promise(deliver);"],
    ["map(ns.fn)", "await Promise.all(batch.messages.map(mail.send));"],
    ["forEach(undeclared)", "batch.messages.forEach(handler);"],
    ["a spread of imported functions", "for (const m of batch.messages) Reflect.apply(...handlers);"],
    ["one side of a conditional", "batch.messages.forEach(env.FAST ? deliver : ack);"],
    ["one side of a fallback", "await Promise.all(batch.messages.map(deliver ?? ack));"],
  ])("reports a consumer that hands messages to code it does not examine: %s", (_, body) => {
    const r = scan(`import { deliver, handlers } from "./deliver";\nimport * as mail from "./mail";\nfunction ack(m) { m.ack(); }\nexport default { async queue(batch, env) { ${body} } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // A binding's result is not the binding: what is handed to `.then()` on it still runs, and batch() runs statements.
  it.each([
    ["a KV read's then()", "for (const m of batch.messages) await env.KV.get(m.body.key).then(deliver);"],
    ["a D1 read's then()", 'for (const m of batch.messages) await env.DB.prepare("SELECT 1 FROM sent WHERE id = ?").bind(m.body.id).first().then(deliver);'],
    ["a batch of a statement from code not examined", "for (const m of batch.messages) await env.DB.batch([audit]);"],
    ["a var's replace(), a string method that runs a function", "for (const m of batch.messages) console.log(env.PREFIX.replace(/x/g, deliver));"],
  ])("still reports code it does not examine handed through %s", (_, body) => {
    const r = scan(`import { deliver, audit } from "./deliver";\nexport default { async queue(batch, env) { ${body} } };`, { KV: "kv", DB: "d1", PREFIX: "var" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // What a same-file function returns may be code not examined; the consumer then is partial, never "no side effects".
  it.each([
    ["a function returning an import, handed to map", "function pick(env) { return deliver; }", "await Promise.all(batch.messages.map(pick(env)));"],
    ["a handler kept from a factory returning an import", "function makeHandler(env) { return deliver; }", "const handle = makeHandler(env); await Promise.all(batch.messages.map(handle));"],
    ["a client returned by a getter", "function getMailer() { return mailer; }", "for (const m of batch.messages) await getMailer().send(m.body);"],
    ["the env returned under another name", "function getEnv(env) { return env; }", "const e = getEnv(env); for (const m of batch.messages) await e.OUT.send(m.body);"],
    ["a binding returned by a helper", "function db(env) { return env.DB; }", 'for (const m of batch.messages) await db(env).prepare("INSERT INTO sent (id) VALUES (?)").bind(m.body.id).run();'],
    ["a local closure returning an import", "", "const pick = () => deliver; await Promise.all(batch.messages.map(pick()));"],
    ["a function written in place returning an import", "", "await Promise.all(batch.messages.map((() => deliver)()));"],
    ["a same-file function handed back by a factory", "function send(m) { return fetch(URL, { body: String(m.body) }); }\nfunction makeHandler() { return send; }", "await Promise.all(batch.messages.map(makeHandler()));"],
    ["a factory returning a closure over an import", "function makeHandler(env) { return (m) => deliver(m, env); }", "await Promise.all(batch.messages.map(makeHandler(env)));"],
    ["a same-file handler that calls an import", "function handle(m) { return deliver(m); }", "await Promise.all(batch.messages.map(handle));"],
    ["a handler picked and called at once", "function handlerFor(t) { return deliver; }", "for (const m of batch.messages) await handlerFor(m.body.type)(m);"],
    ["a handler picked, kept and called", "function handlerFor(t) { return deliver; }", "for (const m of batch.messages) { const h = handlerFor(m.body.type); await h(m); }"],
    // Followed once, from its first call: the second call's import is not what that visit saw.
    ["an import given to a same-file runner already followed", "function run(f, m) { return f(m); }\nfunction ack(m) { m.ack(); }", "for (const m of batch.messages) { run(ack, m); run(deliver, m); }"],
  ])("reports a consumer that reaches %s", (_, top, body) => {
    const r = scan(`import { deliver, mailer } from "./deliver";\nconst URL = "https://hooks.example.invalid";\n${top}\nexport default { async queue(batch, env) { ${body} } };`, {
      OUT: "queue_producer",
      DB: "d1",
    });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // A function kept in a container, or a name set again after its declaration, is not followed where it runs: the
  // consumer is partial, never "no side effects", whether that function is a same-file one or an import.
  it.each([
    ["an options object handed to a same-file runner", "function processBatch(batch, opts) { for (const m of batch.messages) opts.onMessage(m); }", "processBatch(batch, { onMessage: handle });"],
    ["a handler table handed to a same-file dispatcher", "function dispatch(h, m) { return h.email(m); }", "for (const m of batch.messages) await dispatch({ email: handle, sms: ack }, m);"],
    ["a top-level list of handlers, mapped", "const CHANNELS = [handle, ack];", "for (const m of batch.messages) await Promise.all(CHANNELS.map((send) => send(m)));"],
    ["an array literal of handlers", "", "for (const m of batch.messages) [handle, ack].forEach((f) => f(m));"],
    ["Object.values() of a handler table", "const H = { email: handle, slack: ack };", "for (const m of batch.messages) await Promise.all(Object.values(H).map((h) => h(m)));"],
    ["Object.values() of arrows written at the top level", "const H = { email: (m) => deliver(m) };", "for (const m of batch.messages) await Promise.all(Object.values(H).map((h) => h(m)));"],
    ["a reduce over a list of steps", "const steps = [handle, ack];", "for (const m of batch.messages) await steps.reduce((p, step) => p.then(() => step(m)), Promise.resolve());"],
    ["a module-level let set again", "let d = (m) => 1;\nd = deliver;", "for (const m of batch.messages) await d(m);"],
    ["a local let set again", "", "let d = (m) => 1; d = deliver; for (const m of batch.messages) await d(m);"],
    ["a local set again, then handed over", "", "let d = ack; d = deliver; batch.messages.forEach(d);"],
    ["a member set on a top-level object", "const handlers = {};\nhandlers.email = deliver;", "for (const m of batch.messages) await handlers.email(m);"],
    ["a member set on a local object", "", "const handlers = {}; handlers.email = handle; for (const m of batch.messages) await handlers.email(m);"],
    ["a method of a same-file object replaced", "const svc = { send: handle };\nsvc.send = deliver;", "for (const m of batch.messages) await svc.send(m);"],
    ["an object getter returning an import", "const svc = { get send() { return deliver; } };", "for (const m of batch.messages) await svc.send(m);"],
    ["a property defined on an object", 'const h = {};\nObject.defineProperty(h, "send", { get() { return deliver; } });', "for (const m of batch.messages) await h.send(m);"],
    ["a helper that writes a handler into the object it is given", "function setup(o) { o.onDone = deliver; }", "const o = {}; setup(o); for (const m of batch.messages) await o.onDone(m);"],
    ["a local holding a conditional, one side an import", "", "const h = env.FAST ? deliver : ack; batch.messages.forEach(h);"],
    ["a function returning one of two handlers", "function pick(env) { return env.FAST ? handle : ack; }", "await Promise.all(batch.messages.map(pick(env)));"],
    ["a conditional kept in an array literal", "", "for (const m of batch.messages) [env.FAST ? handle : ack].forEach((f) => f(m));"],
    ["a top-level alias kept in an array literal", "const send = handle;", "for (const m of batch.messages) [send].forEach((f) => f(m));"],
    ["a local set again to one of two handlers", "", "let d = ack; d = env.FAST ? handle : ack; batch.messages.forEach(d);"],
    ["a bound conditional, one side an import", "", "batch.messages.forEach((env.FAST ? deliver : ack).bind(null));"],
    ["a helper that defines a getter on the object it is given", 'function setup(t) { Object.defineProperty(t, "send", { get: () => deliver }); }', "const o = {}; setup(o); for (const m of batch.messages) await o.send(m);"],
    ["a function stored in a Map", "", 'const map = new Map([["email", handle]]); for (const m of batch.messages) map.forEach((f) => f(m));'],
    ["a callback whose parameter defaults to an import", "function run(m, f = deliver) { return f(m); }", "for (const m of batch.messages) setTimeout(run, 0, m);"],
    ["a sibling getter called as a method", "", "for (const m of batch.messages) await this.send(m); }, get send() { return deliver;"],
  ])("reports a consumer that reaches code through %s", (_, top, body) => {
    const r = scan(
      `import { deliver } from "./deliver";\nconst URL = "https://hooks.example.invalid";\nasync function handle(m) { await fetch(URL, { body: String(m.body) }); }\nfunction ack(m) { m.ack(); }\n${top}\nexport default { async queue(batch, env) { ${body} } };`,
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // A same-file function called in several places runs where each call runs it, with what each call gives it.
  it("places a helper's effects at each call, so an ack in the loop that calls it again counts", () => {
    const r = scan(`const URL = "https://hooks.example.invalid";
      async function post(body) { await fetch(URL, { method: "POST", body: JSON.stringify(body) }); }
      export default { async queue(batch, env) { await post({ size: batch.messages.length }); for (const m of batch.messages) { await post(m.body); m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
  });

  it("places code a helper does not show at each call, so an ack in the loop that calls it again counts", () => {
    const r = scan(`import { notify } from "./notify";
      async function tell(m) { await notify(m); }
      export default { async queue(batch, env) { await tell(batch.messages[0]); for (const m of batch.messages) { await tell(m); m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], per_message_ack: true, complete: false });
  });

  it("follows a helper again when a later call gives it a binding where the first gave a local", () => {
    const r = scan(
      "async function save(store, m) { await store.put(m.id, m.body); }\nexport default { async queue(batch, env) { const local = new Map(); for (const m of batch.messages) { await save(local, m); await save(env.FILES, m); m.ack(); } } };",
      { FILES: "r2" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("retains effects of a handler in a consumer with rewrites and unlisted methods", () => {
    const r = scan(`const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) {
        const result = { sent: [], count: 0 };
        let res = null;
        let n = 0;
        const H = { email: async (m) => { await fetch(URL, { body: String(m.body) }); } };
        for (const m of batch.messages) {
          res = await fetch(URL);
          await res.json();
          await H.email(m);
          result.sent.push(m.id);
          result.count += 1;
          result.last = m.id;
          n++;
          m.ack();
        }
        console.log(result.sent.join(","), n.toFixed(0));
      } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // Review Focus 2: each local names the one before it twice, so an unmemoised walk takes 2^26 steps (about half a minute).
  it("tells whether a long chain of locals is known without exponential work", () => {
    const chain = Array.from({ length: 26 }, (_, i) => `const a${i + 1} = ${i % 2 ? `a${i} || a${i}` : `env.FAST ? a${i} : a${i}`};`).join(" ");
    const r = scan(`export default { async queue(batch, env) { const a0 = batch.messages; ${chain} for (const m of a26) m.ack(); a26.forEach((m) => m.retry()); await Promise.resolve(a26); } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: false });
  });

  // Each helper calls the next one twice: placing every call's nodes again at each call would take 2^26 steps.
  it("places the effects of helpers that call each other many times without exponential work", () => {
    const helpers = Array.from({ length: 26 }, (_, i) =>
      i === 25 ? 'async function h25(m) { await fetch("https://hooks.example.invalid", { body: String(m.id) }); }' : `async function h${i}(m) { await h${i + 1}(m); await h${i + 1}(m); }`,
    ).join("\n");
    const r = scan(`${helpers}\nexport default { async queue(batch, env) { for (const m of batch.messages) { await h0(m); m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
  });

  it("places a function's effects at each call of a function that calls it, through mutual recursion", () => {
    const r = scan(`const URL = "https://hooks.example.invalid";
      async function a(m) { await fetch(URL); await b(m); }
      async function b(m) { if (m.body.again) await a(m); }
      export default { async queue(batch, env) { await a(batch.messages[0]); for (const m of batch.messages) { await b(m); m.ack(); } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
  });

  it("retains known effects when the consumer uses a factory and response methods", () => {
    const r = scan(`const URL = "https://hooks.example.invalid";
      async function post(m) { const res = await fetch(URL, { body: String(m.body) }); return res; }
      function send(m) { return fetch(URL, { body: String(m.body) }); }
      function makeHandler(env) { return (m) => send(m); }
      export default { async queue(batch, env) {
        await Promise.all(batch.messages.map(makeHandler(env)));
        for (const m of batch.messages) { const r = await post(m); await r.json(); m.ack(); }
      } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("follows same-file callbacks on either side of a conditional or a fallback", () => {
    for (const pick of ["env.FAST ? send : ack", "send ?? ack"]) {
      const r = scan(`async function send(m) { await fetch("https://hooks.example.invalid", { body: String(m.body) }); }\nfunction ack(m) { m.ack(); }\nexport default { async queue(batch, env) { await Promise.all(batch.messages.map(${pick})); } };`);
      expect(ofKind(r.facts, "queue.consumer")[0], pick).toMatchObject({ side_effects: ["external_fetch"], complete: false });
    }
  });

  it("reports an unlisted encoder and a statement from elsewhere run in a batch", () => {
    const seen = scan(
      `const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) {
        const enc = new TextEncoder();
        for (const m of batch.messages) { const key = enc.encode(env.SIGNING_KEY); console.log(env.KV); await fetch(URL, { body: key }); m.ack(); }
      } };`,
      { KV: "kv" },
    );
    expect(ofKind(seen.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: false });
    const batched = scan('import { audit } from "./audit";\nexport default { async queue(batch, env) { for (const m of batch.messages) { await env.DB.batch([audit]); m.ack(); } } };', { DB: "d1" });
    expect(ofKind(batched.facts, "queue.consumer")[0]).toMatchObject({ complete: false });
  });

  // A statement prepared once and run per message: where it runs places it, not where it is prepared.
  it.each([
    ["literal SQL", 'const insert = env.DB.prepare("INSERT INTO sent (id) VALUES (?)");'],
    ["SQL kept in a const", 'const sql = "INSERT INTO sent (id) VALUES (?)"; const insert = env.DB.prepare(sql);'],
  ])("acks per message a statement prepared before the loop and run in it (%s)", (_, prepare) => {
    const r = scan(`export default { async queue(batch, env) {\n${prepare}\nfor (const m of batch.messages) { await insert.bind(m.id).run(); m.ack(); }\n} };`, { DB: "d1" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["d1_write"], per_message_ack: true, complete: true });
  });

  it.each([
    ["run after the fetch: no sign of deduplication", "await fetch(URL); const r = await claim.bind(m.body.id).run(); if (r.meta.changes === 0) continue;", []],
    ["run before the fetch: a claim", "const r = await claim.bind(m.body.id).run(); if (r.meta.changes === 0) continue; await fetch(URL);", ["dedup_key_before_effect", "on_conflict"]],
  ])("places a claim prepared before the loop where it runs, %s", (_, body, signals) => {
    const r = scan(
      `const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) {
        const claim = env.DB.prepare("INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING");
        for (const m of batch.messages) { ${body} m.ack(); }
      } };`,
      { DB: "d1" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: signals, complete: true });
  });

  // The claim's `changes` decides only through the variable that still holds its result, or one copy of it.
  it.each([
    ["a result variable set again by another run", false, "let r = await claim.bind(m.body.id).run(); r = await env.DB.prepare('UPDATE stats SET n = n + 1').run(); if (r.meta.changes === 0) continue;", []],
    ["a result variable declared again", false, "var r = await claim.bind(m.body.id).run(); var r = await env.DB.prepare('UPDATE stats SET n = n + 1').run(); if (r.meta.changes === 0) continue;", []],
    ["changes copied to a const", true, "const r = await claim.bind(m.body.id).run(); const n = r.meta.changes; if (n === 0) continue;", ["dedup_key_before_effect", "on_conflict"]],
    ["a test of changes kept in a const", true, "const r = await claim.bind(m.body.id).run(); const dup = r.meta.changes === 0; if (dup) continue;", ["dedup_key_before_effect", "on_conflict"]],
  ])("reads a claim's check through %s", (_, complete, body, signals) => {
    const r = scan(
      `const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) {
        const claim = env.DB.prepare("INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING");
        for (const m of batch.messages) { ${body} await fetch(URL); m.ack(); }
      } };`,
      { DB: "d1" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: signals, complete });
  });

  // An imported constant passed as data leaves the claim first. An unlisted constructor before it is unseen.
  const DEDUP = "INSERT INTO sent (id, status) VALUES (?, ?) ON CONFLICT DO NOTHING";
  it.each([
    ["an imported constant bound inline", true, "", `const r = await env.DB.prepare("${DEDUP}").bind(m.body.id, STATUS).run();`],
    ["an imported constant bound to a statement prepared before the loop", true, `const claim = env.DB.prepare("${DEDUP}");`, "const r = await claim.bind(m.body.id, STATUS).run();"],
    ["undefined handed to JSON.stringify before the claim", true, "", `console.log(JSON.stringify(m.body, undefined, 2)); const r = await env.DB.prepare("${DEDUP}").bind(m.body.id, "sent").run();`],
    ["an unlisted new Request() before the claim", false, "", `console.log(STATUS, String(STATUS), new Request(STATUS)); const r = await env.DB.prepare("${DEDUP}").bind(m.body.id, "sent").run();`],
  ])("orders a claim and any unseen code with %s", (_, complete, before, claim) => {
    for (const head of ['import { STATUS } from "./status";', 'const STATUS = "https://status.example.invalid";']) {
      const r = scan(
        `${head}
        const URL = "https://hooks.example.invalid";
        export default { async queue(batch, env) {
          ${before}
          for (const m of batch.messages) { ${claim} if (r.meta.changes === 0) continue; await fetch(URL); m.ack(); }
        } };`,
        { DB: "d1" },
      );
      expect(ofKind(r.facts, "queue.consumer")[0], head).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: complete ? ["dedup_key_before_effect", "on_conflict"] : [], complete });
      if (complete) expect(r.notExamined, head).toEqual([]);
      else expect(r.notExamined, head).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
    }
  });

  it("retains fetch effects and acks in a partial consumer with general method calls", () => {
    const r = scan(
      `export default {
        async queue(batch, env, ctx) {
          const seen = [];
          for (const m of batch.messages) {
            try {
              const res = await fetch(env.WEBHOOK_URL, { method: "POST", body: JSON.stringify(m.body) });
              const data = await res.json();
              for (const item of data.items) seen.push(item.id.trim());
              const { tags } = m.body;
              tags.map((t) => t.toLowerCase()).forEach((t) => console.log(t));
              const top = tags.filter((t) => t).map((t) => t.trim()).sort().slice(0, 3).concat([]).reverse().join(",").trim().toLowerCase();
              console.log(String.raw\`\${top}\`);
              await new Promise((resolve) => { setTimeout(resolve, 10); resolve(); });
              m.ack();
            } catch (e) {
              console.error(e.message.slice(0, 50));
              m.retry({ delaySeconds: 10 });
            }
          }
          ctx.waitUntil(Promise.resolve(seen.length));
          if (seen.length === 0) batch.retryAll();
          const url = new URL(env.WEBHOOK_URL);
          url.searchParams.set("n", String(seen.length));
        },
      };`,
      { WEBHOOK_URL: "var" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // Recognised effects stay visible alongside calls outside the allowlist.
  it("retains effects through a factory or with a module-level TextEncoder and reports the unseen calls", () => {
    const factory = 'function createClient(u) { return { post: (b) => fetch(u, { method: "POST", body: b }) }; }';
    const inside = scan(`${factory}\nexport default { async queue(batch, env) { const webhook = createClient("https://hooks.example.invalid"); for (const m of batch.messages) await webhook.post(m.body); } };`);
    expect(ofKind(inside.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: false });
    const encoder = scan("const enc = new TextEncoder();\nexport default { async queue(batch, env) { for (const m of batch.messages) { await env.Q.send(enc.encode(m.body)); m.ack(); } } };", { Q: "queue_producer" });
    expect(ofKind(encoder.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], per_message_ack: true, complete: false });
  });

  // The scan retains possible effects of a factory but leaves calls through its result unknown.
  it.each([
    ["a client whose method a factory keeps in a local", 'function createClient(u) { const post = (b) => fetch(u, { method: "POST", body: b }); return { post }; }', 'const webhook = createClient("https://hooks.example.invalid"); for (const m of batch.messages) await webhook.post(m.body);'],
    ["a handler a factory keeps in a local", 'function send(m) { return fetch("https://hooks.example.invalid", { body: String(m.body) }); }\nfunction makeHandler(env) { const handle = (m) => send(m); return handle; }', "await Promise.all(batch.messages.map(makeHandler(env)));"],
  ])("follows %s and hands back", (_, top, body) => {
    const r = scan(`${top}\nexport default { async queue(batch, env) { ${body} } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  // Controls for names told as the env or a binding (test/rules/heuristic.test.ts): given or set from the env, they stay so.
  it("follows a helper whose env parameter is given the env, and binding aliases made from the env", () => {
    const r = scan(
      "async function send(env: Env, m) { await env.Q.send(m.body); }\nexport default { async queue(batch, e) { const { Q } = e; const q = e.Q; for (const m of batch.messages) { await send(e, m); await Q.send(m.body); await q.send(m.body); m.ack(); } } };",
      { Q: "queue_producer" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], per_message_ack: true, complete: true });
  });

  it("counts exec() in a consumer as a D1 write, and reports its SQL as not examined", () => {
    const r = scan('export default { async queue(batch, env) { for (const m of batch.messages) { await env.DB.exec("INSERT INTO log VALUES (1)"); m.ack(); } } };', {
      DB: "d1",
    });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["d1_write"], per_message_ack: true, complete: true });
    expect(r.notExamined).toEqual([{ item: "src/index.ts:1", reason: "orm_or_dynamic_sql" }]);
  });
});

describe("D1", () => {
  const d1 = (body: string) => scan(`export async function reserve(env: Env, slot, user) {\n${body}\n}\n`, { DB: "d1" });

  it("a SELECT then an INSERT on the same table is a check-then-act with no mitigation", () => {
    const { facts } = d1(`
      const taken = await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first();
      if (taken) return false;
      await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();
      return true;`);
    expect(ofKind(facts, "d1.check-then-act")).toEqual([
      {
        kind: "d1.check-then-act",
        key: "d1.check-then-act:src/index.ts#reserve",
        binding: "DB",
        table: "slots",
        fn: "reserve",
        select_loc: { file: "src/index.ts", line: 3, column: 26 },
        write_loc: { file: "src/index.ts", line: 5, column: 12 },
        mitigations: [],
        same_value_columns: ["id"],
      },
    ]);
  });

  it("a conditional UPDATE whose meta.changes is checked carries both mitigations", () => {
    const { facts } = d1(`
      const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();
      if (row?.booked_by) return false;
      const result = await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL").bind(user, slot).run();
      return result.meta.changes === 1;`);
    expect(ofKind(facts, "d1.check-then-act")[0]?.mitigations).toEqual(["conditional_where", "checks_changes"]);
  });

  it("an IS NULL test on a column the UPDATE does not set is not a conditional write", () => {
    const { facts } = d1(`
      const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();
      if (row?.booked_by) return false;
      await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ? AND deleted_at IS NULL").bind(user, slot).run();
      return true;`);
    expect(ofKind(facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);
  });

  it("batch() is not a mitigation", () => {
    const { facts } = d1(`
      const row = await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first();
      if (row) return false;
      const insert = env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)");
      await env.DB.batch([insert.bind(slot, user), env.DB.prepare("UPDATE stats SET n = n + 1")]);
      return true;`);
    expect(ofKind(facts, "d1.statement").map((s) => [s.op, s.table, s.in_batch])).toEqual([
      ["select", "slots", false],
      ["insert", "slots", true],
      ["update", "stats", true],
    ]);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  it("booking-d1 claimSlot is one conditional UPDATE … RETURNING and no check-then-act", () => {
    const { facts } = scan(fixture("booking-d1/src/booking.ts"), { DB: "d1" }, "src/booking.ts");
    expect(ofKind(facts, "d1.statement")).toEqual([
      {
        kind: "d1.statement",
        key: "d1.statement:src/booking.ts#claimSlot",
        binding: "DB",
        sql: "UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL RETURNING id",
        op: "update",
        table: "slots",
        conditional: true,
        checks_changes: true,
        returning: true,
        in_batch: false,
        fn: "claimSlot",
        loc: { file: "src/booking.ts", line: 7, column: 20 },
      },
    ]);
    expect(ofKind(facts, "d1.check-then-act")).toEqual([]);
  });

  it(".first() counts as a check only on a statement with RETURNING", () => {
    const { facts } = d1(`
      const row = await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first();
      if (row) return false;
      const done = await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).first();
      return done !== null;`);
    expect(ofKind(facts, "d1.statement").map((s) => [s.op, s.checks_changes])).toEqual([
      ["select", false],
      ["update", false],
    ]);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  // The last writer silently replaces the first winner: the race itself, not a mitigation (spec §9.3).
  it.each([
    "INSERT OR REPLACE INTO slots (id, booked_by) VALUES (?, ?) RETURNING id",
    "REPLACE INTO slots (id, booked_by) VALUES (?, ?) RETURNING id",
    "INSERT INTO slots (id, booked_by) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET booked_by = excluded.booked_by RETURNING id",
  ])("an INSERT that overwrites (%s) has no mitigation, whatever the code checks", (write) => {
    const { facts } = d1(`
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;
      const won = await env.DB.prepare("${write}").bind(slot, user).first();
      return won !== null;`);
    expect(ofKind(facts, "d1.statement")[1]?.checks_changes).toBe(true);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  it("INSERT OR IGNORE / DO NOTHING is on_conflict only when the code checks whether it won", () => {
    const claim = (write: string, check: string) =>
      ofKind(
        d1(`
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;
      const r = await env.DB.prepare("${write}").bind(slot, user).run();
      return ${check};`).facts,
        "d1.check-then-act",
      ).map((f) => f.mitigations);
    expect(claim("INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?)", "true")).toEqual([[]]);
    expect(claim("INSERT INTO slots (id, booked_by) VALUES (?, ?) ON CONFLICT DO NOTHING", "true")).toEqual([[]]);
    expect(claim("INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?)", "r.meta.changes === 1")).toEqual([["checks_changes", "on_conflict"]]);
  });

  // Without a condition, `changes` is 1 and RETURNING gives the row to every racer.
  it("a write that tests nothing beyond its key is no mitigation, even with RETURNING or a changes check", () => {
    const { facts } = d1(`
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;
      const a = await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ? RETURNING id").bind(user, slot).first();
      const c = await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();
      return a !== null && c.meta.changes === 1;`);
    expect(ofKind(facts, "d1.statement").map((s) => [s.op, s.conditional, s.checks_changes])).toEqual([
      ["select", false, false],
      ["update", false, true],
      ["insert", false, true],
    ]);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[], []]);
  });

  // `WHERE date = ? AND time = ?` names one row by a composite key; it tests nothing about the row's state.
  it("an UPDATE is conditional on IS [NOT] NULL or a test of a column it sets, not on a bare AND", () => {
    const { facts } = d1(`
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE date = ? AND time = ?").bind(slot, slot).first()) return false;
      const r = await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE date = ? AND time = ?").bind(user, slot, slot).run();
      await env.DB.prepare("UPDATE stock SET qty = qty - 1 WHERE id = ? AND qty > 0").bind(slot).run();
      await env.DB.prepare("UPDATE slots SET booked_by = NULL WHERE id = ? AND booked_by IS NOT NULL").bind(slot).run();
      await env.DB.prepare("DELETE FROM holds WHERE slot = ? AND user = ?").bind(slot, user).run();
      return r.meta.changes === 1;`);
    expect(ofKind(facts, "d1.statement").map((s) => [s.op, s.table, s.conditional])).toEqual([
      ["select", "slots", false],
      ["update", "slots", false],
      ["update", "stock", true],
      ["update", "slots", true],
      ["delete", "holds", false],
    ]);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[], ["conditional_where"]]);
  });

  // Preparing once and binding per use is common D1 style: the order of the runs decides, not that of the prepares.
  it("pairs a check and a write in the order they run, not the order they are prepared", () => {
    const pairs = (first: string, second: string) =>
      ofKind(
        d1(`
      const insert = env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)");
      const check = env.DB.prepare("SELECT 1 FROM slots WHERE id = ?");
      ${first}
      ${second}
      return true;`).facts,
        "d1.check-then-act",
      );
    const select = "if (await check.bind(slot).first()) return false;";
    const write = "await insert.bind(slot, user).run();";
    expect(pairs(select, write)).toEqual([
      expect.objectContaining({ table: "slots", select_loc: expect.objectContaining({ line: 4 }), write_loc: expect.objectContaining({ line: 3 }), mitigations: [] }),
    ]);
    expect(pairs(write, select)).toEqual([]);
  });

  // Each run counts: a statement run before the check and again after it races on the second run.
  it("pairs a check with a write run after it, even when the write also ran before the check", () => {
    const { facts } = d1(`
      const insert = env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)");
      const check = env.DB.prepare("SELECT 1 FROM slots WHERE id = ?");
      await insert.bind(slot, user).run();
      if (await check.bind(slot).first()) return false;
      await insert.bind(slot, user).run();
      return true;`);
    expect(ofKind(facts, "d1.check-then-act")).toEqual([
      expect.objectContaining({ table: "slots", select_loc: expect.objectContaining({ line: 4 }), write_loc: expect.objectContaining({ line: 3 }), mitigations: [] }),
    ]);
  });

  // batch() runs its statements in order and is no mitigation (spec §9.3): a SELECT listed before a write still pairs.
  it("pairs a SELECT and a write run by the same batch()", () => {
    const { facts } = d1(`
      await env.DB.batch([env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot), env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user)]);`);
    expect(ofKind(facts, "d1.check-then-act").map((f) => [f.table, f.mitigations])).toEqual([["slots", []]]);
  });

  // The order the batch lists them decides, whichever statement was prepared first.
  it("orders statements run by one batch() as the batch lists them, not as they are prepared", () => {
    const insert = 'const insert = env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)");';
    const check = 'const check = env.DB.prepare("SELECT 1 FROM slots WHERE id = ?");';
    for (const prepared of [`${insert}\n${check}`, `${check}\n${insert}`]) {
      const pairs = (list: string) => ofKind(d1(`${prepared}\nawait env.DB.batch([${list}]);\nreturn true;`).facts, "d1.check-then-act");
      expect(pairs("check.bind(slot), insert.bind(slot, user)"), prepared).toEqual([expect.objectContaining({ table: "slots", mitigations: [] })]);
      expect(pairs("insert.bind(slot, user), check.bind(slot)"), prepared).toEqual([]);
    }
  });

  it("takes a changes check as a mitigation only when the runs after the check are checked", () => {
    const { facts } = d1(`
      const claim = env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL");
      const check = env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?");
      const first = await claim.bind(user, slot).run();
      if (first.meta.changes === 1) return true;
      if ((await check.bind(slot).first())?.booked_by) return false;
      await claim.bind(user, slot).run();
      return true;`);
    expect(ofKind(facts, "d1.statement").find((s) => s.op === "update")?.checks_changes).toBe(true);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([["conditional_where"]]);
  });

  it("matches a kept statement to its runs in the same function or a callback in it, not to a same-named one elsewhere", () => {
    const { facts } = scan(
      [
        "export async function f(env: Env, slot) {",
        '  const stmt = env.DB.prepare("UPDATE slots SET n = 1 WHERE id = ? AND n IS NULL");',
        "  return Promise.all([slot].map(async function run(s) { const r = await stmt.bind(s).run(); return r.meta.changes; }));",
        "}",
        "export async function g(env: Env, slot) {",
        '  const stmt = env.DB.prepare("UPDATE slots SET n = 2 WHERE id = ?");',
        "  await env.DB.batch([stmt.bind(slot)]);",
        "}",
        "export async function h(env: Env, slot) {",
        '  const stmt = env.DB.prepare("UPDATE slots SET n = 3 WHERE id = ?");',
        "  await stmt.bind(slot).run();",
        "}",
      ].join("\n"),
      { DB: "d1" },
    );
    expect(ofKind(facts, "d1.statement").map((s) => [s.fn, s.checks_changes, s.in_batch])).toEqual([
      ["f", true, false],
      ["g", false, true],
      ["h", false, false],
    ]);
  });

  it("reads a D1 session handle, stored or inline, like the binding itself", () => {
    const r = d1(`
      const db = env.DB.withSession("first-primary");
      const row = await db.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first();
      if (row) return false;
      await env.DB.withSession().prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();
      return true;`);
    expect(ofKind(r.facts, "d1.statement").map((s) => [s.binding, s.op, s.table])).toEqual([
      ["DB", "select", "slots"],
      ["DB", "insert", "slots"],
    ]);
    expect(ofKind(r.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
    expect(r.notExamined).toEqual([]);
  });

  it("reports a session handle that leaves the function, and SQL run through exec()", () => {
    const r = scan(
      [
        "export class Repo {",
        "  constructor(env: Env) { this.db = env.DB.withSession(); }",
        "  open(env: Env) { return env.DB.withSession(); }",
        "  load(env: Env, id) { return find(env.DB.withSession(), id); }",
        '  wipe(env: Env) { return env.DB.exec("DELETE FROM slots"); }',
        "}",
      ].join("\n"),
      { DB: "d1" },
    );
    expect(ofKind(r.facts, "d1.statement")).toEqual([]);
    expect(r.notExamined).toEqual([
      { item: "src/index.ts:5", reason: "orm_or_dynamic_sql" },
      { item: "src/index.ts:2", reason: "orm_or_dynamic_sql" },
      { item: "src/index.ts:3", reason: "orm_or_dynamic_sql" },
      { item: "src/index.ts:4", reason: "orm_or_dynamic_sql" },
    ]);
  });

  it("SQL it cannot see (built strings, an ORM) is reported, not dropped silently", () => {
    const r = scan("export function f(env: Env, t) {\n  drizzle(env.DB);\n  return env.DB.prepare(`SELECT * FROM ${t}`).all();\n}\n", { DB: "d1" });
    expect(ofKind(r.facts, "d1.statement")).toEqual([]);
    expect(r.notExamined).toEqual([
      { item: "src/index.ts:3", reason: "orm_or_dynamic_sql" },
      { item: "src/index.ts:2", reason: "orm_or_dynamic_sql" },
    ]);
  });

  // `deleted_at IS NULL` stays true for every racer, and a WHERE inside a string is text: neither picks one winner.
  it("an UPDATE is not conditional on IS NULL of a column it does not set, nor on a WHERE inside a string", () => {
    const { facts } = d1(`
      if (await env.DB.prepare("SELECT owner FROM slots WHERE id = ?").bind(slot).first()) return false;
      const r = await env.DB.prepare("UPDATE slots SET owner = ? WHERE id = ? AND deleted_at IS NULL").bind(user, slot).run();
      await env.DB.prepare("UPDATE slots SET status = 'taken', note = 'set where status changed' WHERE id = ?").bind(slot).run();
      await env.DB.prepare("UPDATE slots SET note = 'only where owner is null', owner = ? WHERE id = ?").bind(user, slot).run();
      return r.meta.changes === 1;`);
    expect(ofKind(facts, "d1.statement").map((s) => [s.op, s.conditional])).toEqual([
      ["select", false],
      ["update", false],
      ["update", false],
      ["update", false],
    ]);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[], [], []]);
  });

  // Logging `changes` decides nothing; a same-named variable of another callback is another variable.
  it("counts a changes read only where it decides something, and only on the variable the run's result is kept in", () => {
    const claim = (rest: string) =>
      ofKind(d1(`if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;\n${rest}`).facts, "d1.check-then-act").map((f) => f.mitigations);
    const insert = 'env.DB.prepare("INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user)';
    const won = ["checks_changes", "on_conflict"];
    expect(claim(`const r = await ${insert}.run(); console.log(r.meta.changes); return true;`)).toEqual([[]]);
    expect(claim(`const { meta } = await ${insert}.run(); console.log(meta.changes); return true;`)).toEqual([[]]);
    expect(claim(`const { meta: { changes } } = await ${insert}.run(); console.log(changes); return true;`)).toEqual([[]]);
    expect(claim(`console.log((await ${insert}.run()).meta.changes); return true;`)).toEqual([[]]);
    expect(claim(`const r = await ${insert}.run(); await Promise.all([1].map(async () => { const r = await env.DB.prepare("UPDATE stats SET n = 1").run(); return r.meta.changes > 0; })); return true;`)).toEqual([[]]);
    expect(claim(`const r = await ${insert}.run(); if (r.meta.changes === 0) return false; return true;`)).toEqual([won]);
    expect(claim(`const { meta: { changes } } = await ${insert}.run(); return changes === 1;`)).toEqual([won]);
    expect(claim(`const { meta } = await ${insert}.run(); return !meta.changes ? false : true;`)).toEqual([won]);
    expect(claim(`return (await ${insert}.run()).meta.changes > 0;`)).toEqual([won]);
  });

  it("RETURNING is no mitigation when the row it returns is not used", () => {
    const { facts } = d1(`
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;
      await env.DB.prepare("INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?) RETURNING id").bind(slot, user).run();
      return true;`);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  describe("where a run's result decides something", () => {
    const claim = (rest: string) =>
      ofKind(d1(`if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;\n${rest}`).facts, "d1.check-then-act").map((f) => f.mitigations);
    const insert = 'env.DB.prepare("INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user)';
    const returning = 'env.DB.prepare("INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?) RETURNING id").bind(slot, user)';
    const won = ["checks_changes", "on_conflict"];
    const row = ["checks_changes", "returning", "on_conflict"];
    const stats = 'await env.DB.prepare("UPDATE stats SET n = n + 1").run()';

    // The read must see this run's result, not a later run's kept in the same variable.
    it("credits a changes check only while the variable still holds that run's result", () => {
      expect(claim(`let r = await ${insert}.run(); r = ${stats}; if (r.meta.changes === 0) return false; return true;`)).toEqual([[]]);
      expect(claim(`var r = await ${insert}.run(); var r = ${stats}; if (r.meta.changes === 0) return false; return true;`)).toEqual([[]]);
      expect(claim(`let r = await ${insert}.run(); if (r.meta.changes === 0) return false; return true;`)).toEqual([won]);
    });

    it("follows changes, or a test of it, kept once in a variable that is never set again", () => {
      expect(claim(`const r = await ${insert}.run(); const n = r.meta.changes; if (n === 0) return false; return true;`)).toEqual([won]);
      expect(claim(`const r = await ${insert}.run(); const { changes } = r.meta; if (changes === 0) return false; return true;`)).toEqual([won]);
      expect(claim(`const r = await ${insert}.run(); const ok = r.meta.changes === 1; if (!ok) return false; return true;`)).toEqual([won]);
      expect(claim(`const r = await ${insert}.run(); let n = r.meta.changes; n = 1; if (n === 0) return false; return true;`)).toEqual([[]]);
    });

    // A comparison or `||` passes the value on; only where that value goes decides.
    it("counts a comparison or a logical only where its own value decides something", () => {
      expect(claim(`const r = await ${insert}.run(); console.log("won", r.meta.changes > 0); return true;`)).toEqual([[]]);
      expect(claim(`const r = await ${insert}.run(); console.log(r.meta.changes || "none"); return true;`)).toEqual([[]]);
      expect(claim(`const r = await ${insert}.run(); const ok = r.meta.changes === 1; return true;`)).toEqual([[]]);
      expect(claim(`const r = await ${insert}.run(); r.meta.changes === 0 && fail(); return true;`)).toEqual([won]);
      expect(claim(`const r = await ${insert}.run(); return new Response(null, { status: r.meta.changes ? 201 : 409 });`)).toEqual([won]);
    });

    it.each([
      ["a log argument", 'console.log(r.meta.changes ? "new" : "dup");'],
      ["a log template", 'console.log(`claim ${r.meta.changes > 0 ? "won" : "lost"}`);'],
      ["a local used in a log", 'const label = r.meta.changes ? "new" : "dup"; console.log(label);'],
    ])("does not treat a ternary in %s as a changes check", (_, log) => {
      expect(claim(`const r = await ${insert}.run(); ${log} return new Response(null, { status: 201 });`)).toEqual([[]]);
    });

    // A response or an object returned to the caller carries the outcome on; one handed to other code does not.
    it("counts a value put in an object, an array or a call's arguments only where that is returned", () => {
      expect(claim(`const r = await ${insert}.run(); return { ok: r.meta.changes === 1 };`)).toEqual([won]);
      expect(claim(`const r = await ${insert}.run(); return Response.json({ ok: r.meta.changes > 0 });`)).toEqual([won]);
      expect(claim(`const r = await ${insert}.run(); const ok = r.meta.changes > 0; return Response.json({ ok });`)).toEqual([won]);
      expect(claim(`const r = await ${returning}.first(); return Response.json(r);`)).toEqual([row]);
      expect(claim(`const r = await ${insert}.run(); await log({ ok: r.meta.changes > 0 }); return true;`)).toEqual([[]]);
      expect(claim(`const r = await ${insert}.run(); setTimeout(() => console.log("won", r.meta.changes > 0)); return true;`)).toEqual([[]]);
    });

    it("credits a RETURNING row only where the row, or a member of it, decides something", () => {
      expect(claim(`const r = await ${returning}.first(); return true;`)).toEqual([[]]);
      expect(claim(`console.log(await ${returning}.first()); return true;`)).toEqual([[]]);
      expect(claim(`const r = await ${returning}.first(); console.log(r.id); return true;`)).toEqual([[]]);
      expect(claim(`const r = await ${returning}.first(); return r !== null;`)).toEqual([row]);
      expect(claim(`const r = await ${returning}.first(); if (r?.id) return true; return false;`)).toEqual([row]);
      expect(claim(`if (!(await ${returning}.first())?.id) return false; return true;`)).toEqual([row]);
      expect(claim(`return await ${returning}.first();`)).toEqual([row]);
    });

    // An array is always truthy: only its length or first row tells whether a row came back.
    it("credits the RETURNING rows of .all() where their length or first row decides something", () => {
      expect(claim(`const { results } = await ${returning}.all(); if (results.length === 0) return false; return true;`)).toEqual([row]);
      expect(claim(`const r = await ${returning}.all(); return r.results[0]?.id !== undefined;`)).toEqual([row]);
      expect(claim(`return (await ${returning}.all()).results.length > 0;`)).toEqual([row]);
      expect(claim(`const { results } = await ${returning}.all(); if (results) return true; return false;`)).toEqual([[]]);
      expect(claim(`const { results } = await ${returning}.all(); return true;`)).toEqual([[]]);
    });
  });

  // Both requests pass the check; each clears the key, then inserts: the second clear deletes the first one's row, so
  // both INSERTs succeed and both see `changes` 1.
  it.each([
    ["a checked INSERT OR IGNORE", "const r = await env.DB.prepare(\"INSERT OR IGNORE INTO slots (id, booked_by) VALUES (?, ?)\").bind(slot, user).run(); if (r.meta.changes === 0) return false;"],
    ["a checked INSERT … WHERE NOT EXISTS", "const r = await env.DB.prepare(\"INSERT INTO slots (id, booked_by) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM slots WHERE id = ?1)\").bind(slot, user).run(); if (r.meta.changes === 0) return false;"],
  ])("gives %s no mitigation when a DELETE runs between the check and it", (_, write) => {
    const pairs = (between: string) =>
      ofKind(d1(`if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;\n${between}\n${write}\nreturn true;`).facts, "d1.check-then-act")
        .filter((f) => f.write_loc.line === 4)
        .map((f) => [f.mitigations.length, f.same_value_columns ?? []]);
    expect(pairs('await env.DB.prepare("DELETE FROM slots WHERE id = ?").bind(slot).run();')).toEqual([[0, []]]);
    expect(pairs('await env.DB.prepare("UPDATE slots SET id = NULL WHERE id = ?").bind(slot).run();')).toEqual([[0, []]]);
    expect(pairs('await env.DB.prepare("UPDATE slots SET note = NULL WHERE id = ?").bind(slot).run();')[0]?.[0]).toBeGreaterThan(0);
  });

  // A variable set again may hold another statement at each read: its runs are not the first statement's.
  it("gives a statement kept in a variable set again no runs through that variable", () => {
    const pairs = (body: string) => ofKind(d1(body).facts, "d1.check-then-act");
    const runs = (decl: string, again: string) =>
      `${decl} s = env.DB.prepare("INSERT INTO slots (id) VALUES (?)");\nawait s.bind(slot).run();\n${again} = env.DB.prepare("SELECT 1 FROM slots WHERE id = ?");\nreturn await s.bind(slot).first();`;
    expect(pairs(runs("let", "s"))).toEqual([]);
    expect(pairs(runs("var", "var s"))).toEqual([]);
  });

  it("keeps two same-named statements of one function apart when different blocks declare them", () => {
    const { facts } = d1(`
      { const s = env.DB.prepare("UPDATE seats SET n = n - 1 WHERE id = 1"); await s.run(); }
      { const s = env.DB.prepare("SELECT n FROM seats WHERE id = 1"); return await s.first(); }`);
    expect(ofKind(facts, "d1.check-then-act")).toEqual([]);
  });

  // A UNIQUE constraint stops the second INSERT only on the key the check tested: the INSERT must bind that very value.
  it.each([
    ["the same parameter", "id = ?", "bind(slot)", "(id, booked_by) VALUES (?, ?)", "bind(slot, user)", ["id"]],
    ["numbered parameters in another order", "booked_by = ?2 AND id = ?1", "bind(slot, user)", "(booked_by, id) VALUES (?1, ?2)", "bind(user, slot)", ["booked_by", "id"]],
    ["a member of a const", "id = ?", "bind(body.slot)", "(id, booked_by) VALUES (?, ?)", "bind(body.slot, user)", ["id"]],
    ["the same number", "id = 7", "bind()", "(id, booked_by) VALUES (7, ?)", "bind(user)", ["id"]],
    ["another variable", "id = ?", "bind(slot)", "(id, booked_by) VALUES (?, ?)", "bind(user, slot)", []],
    ["a call, even the same one", "id = ?", "bind(crypto.randomUUID())", "(id, booked_by) VALUES (?, ?)", "bind(crypto.randomUUID(), user)", []],
    ["a variable set again between them", "id = ?", "bind(key)", "(id, booked_by) VALUES (?, ?)", "bind(key, user)", []],
    ["a column, not a value", "id = booked_by", "bind()", "(id, booked_by) VALUES (?, ?)", "bind(slot, slot)", []],
    ["too few arguments", "id = ? AND booked_by = ?", "bind(slot)", "(id, booked_by) VALUES (?, ?)", "bind(slot, user)", []],
    ["a spread", "id = ?", "bind(...[slot])", "(id, booked_by) VALUES (?, ?)", "bind(slot, user)", []],
    ["two rows", "id = ?", "bind(slot)", "(id, booked_by) VALUES (?, ?), (?, ?)", "bind(slot, user, slot, user)", []],
    ["no column list", "id = ?", "bind(slot)", "VALUES (?, ?)", "bind(slot, user)", []],
  ])("same_value_columns with %s", (_, where, checkBind, values, writeBind, expected) => {
    const { facts } = d1(`
      const body = JSON.parse(user);
      let key = slot;
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE ${where}").${checkBind}.first()) return false;
      key = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO slots ${values}").${writeBind}.run();
      return true;`);
    expect(ofKind(facts, "d1.check-then-act").map((f) => f.same_value_columns ?? [])).toEqual([expected]);
  });

  // `var` declared again in one scope sets the same variable again, and a `var` loop head sets it on every pass.
  it("takes a variable declared again, or a var loop variable, as set again", () => {
    const same = (body: string) => ofKind(d1(body).facts, "d1.check-then-act").map((f) => f.same_value_columns ?? []);
    const check = (v: string) => `if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(${v}).first()) return false;`;
    const write = (v: string) => `await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(${v}, user).run();`;
    expect(same(`var key = slot;\n${check("key")}\nvar key = crypto.randomUUID();\n${write("key")}`)).toEqual([[]]);
    expect(same(`${check("slot")}\n{ var slot = crypto.randomUUID(); }\n${write("slot")}`)).toEqual([[]]);
    expect(same(`for (var key of [slot, user]) ${check("key")}\n${write("key")}`)).toEqual([[]]);
    expect(same(`for (const s of [slot, user]) { var key = s; ${check("key")} }\n${write("key")}`)).toEqual([[]]);
    expect(same(`const key = slot;\n${check("key")}\n${write("key")}`)).toEqual([["id"]]);
  });

  // `const alias = body` names the same object: a member set through either name changes both.
  it("takes a member set through another name for its object as set again", () => {
    const same = (between: string) =>
      ofKind(
        d1(`const body = JSON.parse(user); const alias = body;
        if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(body.slot).first()) return false;
        ${between}
        await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(body.slot, user).run();`).facts,
        "d1.check-then-act",
      ).map((f) => f.same_value_columns ?? []);
    expect(same("alias.slot = crypto.randomUUID();")).toEqual([[]]);
    expect(same("let other; other = alias; other.slot = crypto.randomUUID();")).toEqual([[]]);
    expect(same("console.log(alias.slot);")).toEqual([["id"]]);
    // Kept as a member of another object, the value is not set; a bare variable changes only when it is set again.
    expect(same("const resp = {}; resp.data = body;")).toEqual([["id"]]);
    const bare = ofKind(
      d1(`const out = {}; out.id = slot;
      if (await env.DB.prepare("SELECT 1 FROM slots WHERE id = ?").bind(slot).first()) return false;
      await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();`).facts,
      "d1.check-then-act",
    ).map((f) => f.same_value_columns ?? []);
    expect(bare).toEqual([["id"]]);
  });
});

describe("handlers, classes, imports, keys", () => {
  it("finds handlers through a top-level object, Durable Object classes and imports to follow", () => {
    const r = scan(`
      import type { Env } from "./types";
      import { helper } from "./helper.js";
      export { Room } from "./room";
      const worker = {
        async fetch() { const m = await import("./lazy"); const n = await import(name); return fetch(m.url); },
        async scheduled() {},
      } satisfies ExportedHandler;
      export default worker;
      export class Counter extends DurableObject {
        constructor(ctx, env) { super(ctx, env); ctx.blockConcurrencyWhile(async () => {}); }
      }
    `);
    expect(r.facts.filter((f) => f.kind === "handler" || f.kind === "do.class" || f.kind === "fetch.external").map((f) => f.key)).toEqual([
      "do.class:src/index.ts#Counter",
      "fetch.external:src/index.ts#fetch",
      "handler:src/index.ts#fetch",
      "handler:src/index.ts#scheduled",
    ]);
    expect(ofKind(r.facts, "do.class")[0]?.uses_block_concurrency).toBe(true);
    expect(r.imports).toEqual(["./helper.js", "./room", "./lazy"]);
    expect(r.notExamined).toEqual([{ item: "src/index.ts:6", reason: "dynamic_import" }]);
  });

  const consumer = (text: string, kinds: BindingKinds = {}) => {
    const r = scan(text, kinds);
    return { handlers: ofKind(r.facts, "handler").map((f) => f.handler), consumer: ofKind(r.facts, "queue.consumer")[0], notExamined: r.notExamined };
  };
  const QUEUE = "async queue(batch, env) { for (const m of batch.messages) { await env.OUT.send(m.body); m.ack(); } }";

  it("finds the handlers of a default export wrapped by Sentry.withSentry(options, handler)", () => {
    const r = consumer(
      `import * as Sentry from "@sentry/cloudflare";
      export default Sentry.withSentry(
        (env) => ({ dsn: env.SENTRY_DSN, tracesSampleRate: 1.0 }),
        { async fetch(request, env) { return new Response("ok"); }, ${QUEUE} } satisfies ExportedHandler<Env>,
      );`,
      { OUT: "queue_producer" },
    );
    expect(r).toEqual({
      handlers: ["fetch", "queue"],
      consumer: expect.objectContaining({ key: "queue.consumer:src/index.ts#queue", side_effects: ["queue_send"], per_message_ack: true, complete: false }),
      notExamined: [
        { item: "src/index.ts#queue", reason: "other" },
        { item: "src/index.ts:2", reason: "other" },
      ],
    });
  });

  it("finds the handlers of instrument(handler, config) through top-level names, and of export { worker as default }", () => {
    const instrumented = consumer(
      `import { instrument } from "@microlabs/otel-cf-workers";
      const handler = { ${QUEUE} } satisfies ExportedHandler<Env>;
      const config = (env, trigger) => ({ exporter: { url: "https://otel.example.invalid" }, service: { name: "example-worker" } });
      export default instrument(handler, config);`,
      { OUT: "queue_producer" },
    );
    expect(instrumented).toMatchObject({ handlers: ["queue"], consumer: { side_effects: ["queue_send"], complete: false } });
    expect(instrumented.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
    // A tracing config's `fetch: { … }` is data, not a second fetch handler.
    const literalConfig = consumer(`const worker = { async fetch() { return new Response(); } };
      export default instrument(worker, { service: { name: "example-worker" }, fetch: { includeTraceContext: false } });`);
    expect(literalConfig).toMatchObject({ handlers: ["fetch"], notExamined: [] });
    const named = consumer(`const worker = { ${QUEUE} };\nexport { worker as default };`, { OUT: "queue_producer" });
    expect(named).toMatchObject({ handlers: ["queue"], consumer: { side_effects: ["queue_send"], complete: true }, notExamined: [] });
  });

  it("finds a handler held in a class field of a default-exported class", () => {
    const r = consumer(
      `export default class extends WorkerEntrypoint {
        queue = async (batch) => { for (const m of batch.messages) { await this.env.OUT.send(m.body); m.ack(); } };
        static fetch = () => new Response();
      }`,
      { OUT: "queue_producer" },
    );
    expect(r).toMatchObject({ handlers: ["queue"], consumer: { key: "queue.consumer:src/index.ts#queue", side_effects: ["queue_send"], complete: true }, notExamined: [] });
  });

  // Each of these may hold a queue handler the file does not show: never silently "no consumer".
  it.each([
    ["a wrapper around an imported handler", 'import { handler } from "./handler";\nexport default withTracing(handler);'],
    ["an app object made by new", 'import { Hono } from "hono";\nconst app = new Hono();\nexport default app;'],
    ["a member of another object", 'import { workers } from "./workers";\nexport default workers.main;'],
    ["a named import passed on", 'import { worker } from "./worker";\nexport default worker;'],
    ["a named re-export", 'export { worker as default } from "./worker";'],
    ["a spread into the handler object", 'import { base } from "./base";\nexport default { ...base, async fetch() { return new Response(); } };'],
    ["a wrapper given an imported handler and an options object", 'import { handler } from "./handler";\nexport default instrument(handler, { service: { name: "example-worker" } });'],
    ["an app made by new with options", 'import { Hono } from "hono";\nexport default new Hono({ strict: false });'],
    // One argument offering a handler does not make the others options: they may hold the queue handler.
    ["a wrapper given a handler object and a spread of an import", 'import { base } from "./base";\nexport default merge({ async fetch() { return new Response(); } }, { ...base });'],
    ["a wrapper given a handler object and an imported name", 'import { queueHandler } from "./queue";\nexport default combine({ async fetch() { return new Response(); } }, queueHandler);'],
    ["a wrapper given a handler object and a call's result", "export default combine({ async fetch() { return new Response(); } }, makeQueueHandler());"],
  ])("reports a default export whose handlers it cannot see: %s", (_, text) => {
    const r = consumer(text, { OUT: "queue_producer" });
    expect(r.consumer).toBeUndefined();
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#default", reason: "other" });
  });

  it("keeps a queue handler two wrapper arguments both offer as a consumer it could not follow", () => {
    const r = consumer(`export default merge({ ${QUEUE} }, { async queue(batch) {} });`, { OUT: "queue_producer" });
    expect(r.handlers).toEqual(["queue"]);
    expect(r.consumer).toMatchObject({ key: "queue.consumer:src/index.ts#queue", side_effects: [], complete: false });
    expect(r.notExamined).toEqual([
      { item: "src/index.ts#default", reason: "other" },
      { item: "src/index.ts:1", reason: "other" },
      { item: "src/index.ts#queue", reason: "other" },
    ]);
  });

  it.each([
    ["a default-exported helper function", "export default function slugify(s) { return s.toLowerCase(); }"],
    ["a default-exported literal", 'export default "example";'],
    ["the default export of a relative module, passed on", 'import worker from "./worker";\nexport default worker;'],
    ["a default re-export of a relative module", 'export { default } from "./worker";'],
  ])("does not report %s, which holds no handlers of this file", (_, text) => {
    expect(consumer(text).notExamined).toEqual([]);
  });

  it("keeps keys when lines are added above, and numbers repeats in source order", () => {
    const body = "export async function f(env: Env) { await env.KV.get('a'); await env.KV.get('b'); }\n";
    const keys = (text: string) => scan(text, { KV: "kv" }).facts.map((f) => f.key);
    expect(keys(body)).toEqual(["env.use:src/index.ts#KV", "kv.op:src/index.ts#f", "kv.op:src/index.ts#f~2"]);
    expect(keys(`// header\n\nexport const unrelated = 1;\n${body}`)).toEqual(keys(body));
  });

  it("gives ASCII keys to non-ASCII names and odd bindings, so the snapshot schema accepts them", () => {
    const { facts } = scan("export async function 予約(env: Env) { return [env['x y'], await env.KV.get('k')]; }\n", { KV: "kv" }, "src/予約.ts");
    expect(facts.map((f) => f.key)).toEqual([
      "env.use:src/予約.ts#KV",
      "env.use:src/予約.ts#x$u0020y",
      "kv.op:src/予約.ts#$u4e88$u7d04",
    ]);
    expect(ofKind(facts, "kv.op")[0]?.fn).toBe("予約");
  });

  it("collects string-typed Env members as secret candidates", () => {
    const r = scan("interface Env { A?: string; B: 'x' | 'y'; C; KV: KVNamespace; D: number }\ndeclare namespace Cloudflare { interface Env { E: string } }\n");
    expect(r.envMembers).toEqual(["A", "B", "C", "E"]);
  });

  it("keeps a branded string Env member as a secret candidate", () => {
    const r = scan("interface Env { API_KEY: string & { __brand: 'secret' }; PORT: number & { __brand: 'port' } }\n");
    expect(r.envMembers).toEqual(["API_KEY"]);
  });
});

describe("per-message ack with effects the scanner could not follow", () => {
  const consumer = (body: string) => analyzeFile({ path: "src/index.ts", text: `import { send } from "./send";\nexport default { async queue(batch, env) { ${body} } };`, lang: "ts" }, {}).facts.find((f) => f.kind === "queue.consumer");
  it("counts an ack in the loop that calls an imported helper", () => {
    expect(consumer("for (const m of batch.messages) { try { await send(m.body); m.ack(); } catch { m.retry(); } }")).toMatchObject({ side_effects: [], complete: false, per_message_ack: true });
  });
  it("does not count acks in a loop of their own after the processing loop", () => {
    expect(consumer("for (const m of batch.messages) await send(m.body); for (const m of batch.messages) m.ack();")).toMatchObject({ complete: false, per_message_ack: false });
  });
});

describe("kv.flag-read cache time read through a same-file helper", () => {
  const flag = (text: string) => scan(text, { FLAGS: "kv", KILL_SWITCH_CACHE_MS: "var", SESSION_TTL: "var" }).facts.find((f) => f.kind === "kv.flag-read");
  it("finds the var a directly called helper reads", () => {
    const text = `export function cacheMs(env: Env) { return Number.parseInt(env.KILL_SWITCH_CACHE_MS ?? "", 10); }
      let cached = null;
      export async function readSwitch(env: Env) {
        const ttl = cacheMs(env);
        if (cached && Date.now() - cached.at < ttl) return cached.value;
        const value = await env.FLAGS.get("control:kill-switch");
        cached = { at: Date.now(), value };
        return value;
      }`;
    expect(flag(text)).toMatchObject({ fn: "readSwitch", cache_ms_var: "KILL_SWITCH_CACHE_MS" });
  });
  it("still ignores a TTL read by a function the flag read never calls", () => {
    const text = 'export function session(env: Env) { return Number(env.SESSION_TTL); }\nexport async function readSwitch(env: Env) { return env.FLAGS.get("control:kill-switch"); }';
    expect(flag(text)).toMatchObject({ fn: "readSwitch", cache_ms_var: null });
  });
  // Hono-style routes are anonymous callbacks that all belong to `<module>`: one route's TTL says nothing about another's.
  it("takes the cache time var from the flag read's own route, never another anonymous route", () => {
    const session = 'app.get("/session", (c) => c.json({ ttl: Number(c.env.SESSION_TTL) }));';
    expect(flag(`${session}\napp.get("/checkout", async (c) => c.json(await c.env.FLAGS.get("checkout")));`)).toMatchObject({ cache_ms_var: null });
    const own = 'app.get("/checkout", async (c) => { const ms = Number(c.env.KILL_SWITCH_CACHE_MS); return c.json(await c.env.FLAGS.get("checkout", { cacheTtl: ms / 1000 })); });';
    expect(flag(`${session}\n${own}`)).toMatchObject({ cache_ms_var: null, cache_ttl_ms_var: "KILL_SWITCH_CACHE_MS" });
    // An unseen memo helper may return a value unrelated to its callback.
    const memo = 'export async function readSwitch(env: Env) { const ttl = await memo(() => Number(env.KILL_SWITCH_CACHE_MS)); return env.FLAGS.get("control:kill-switch", { cacheTtl: ttl / 1000 }); }';
    const memoFlag = flag(memo);
    expect(memoFlag).toMatchObject({ fn: "readSwitch", cache_ms_var: null });
    expect(memoFlag).not.toHaveProperty("cache_ttl_ms_var");
  });
});

// Only a var that sets how long the flag is cached counts: one read for anything else would add its time to the 60 s
// floor and could turn the rule into a wrong fail.
describe("kv.flag-read cache time only from a var that feeds the flag's cache", () => {
  const flag = (text: string) =>
    scan(text, { FLAGS: "kv", KILL_SWITCH_CACHE_MS: "var", SESSION_TTL: "var", UPSTREAM_TIMEOUT_MS: "var" }).facts.find((f) => f.kind === "kv.flag-read");
  it.each([
    ["a timeout for another request", 'const t = Number(env.UPSTREAM_TIMEOUT_MS); const v = await env.FLAGS.get("kill-switch"); return fetch("https://upstream.example.invalid", { signal: AbortSignal.timeout(t) });'],
    ["a deadline that throws before the read", 'const started = Date.now(); if (Date.now() - started > Number(env.UPSTREAM_TIMEOUT_MS)) throw new Error("late"); return env.FLAGS.get("kill-switch");'],
    ["a timeout compared with the clock after the read", 'const start = Date.now(); const v = await env.FLAGS.get("kill-switch"); if (Date.now() - start > Number(env.UPSTREAM_TIMEOUT_MS)) console.log("slow"); return v;'],
    ["a session lifetime", 'const off = await env.FLAGS.get("kill-switch"); if (off) return null; return { expires: Date.now() + Number(env.SESSION_TTL) };'],
  ])("does not take a var the flag read's function reads for %s", (_, body) => {
    expect(flag(`export async function readSwitch(env: Env) { ${body} }`)).toMatchObject({ cache_ms_var: null });
  });

  it.each([
    ["destructured from the env into the read's options", 'export async function readSwitch(env: Env) { const { FLAGS, KILL_SWITCH_CACHE_MS } = env; return FLAGS.get("kill-switch", { cacheTtl: Number(KILL_SWITCH_CACHE_MS) / 1000 }); }', { cache_ms_var: null, cache_ttl_ms_var: "KILL_SWITCH_CACHE_MS" }],
    ["in a handler's env pattern, into the read's options", 'export default { async fetch(req, { FLAGS, KILL_SWITCH_CACHE_MS }) { return new Response(await FLAGS.get("kill-switch", { cacheTtl: Number(KILL_SWITCH_CACHE_MS) / 1000 })); } };', { cache_ms_var: null, cache_ttl_ms_var: "KILL_SWITCH_CACHE_MS" }],
    [
      "destructured under another name, compared with the clock",
      'let cached = null;\nexport async function readSwitch(env: Env) { const { KILL_SWITCH_CACHE_MS: ttl } = env; if (cached && Date.now() - cached.at < Number(ttl)) return cached.v; const v = await env.FLAGS.get("kill-switch"); cached = { at: Date.now(), v }; return v; }',
      { cache_ms_var: "KILL_SWITCH_CACHE_MS" },
    ],
  ])("takes a var %s", (_, text, cache) => {
    expect(flag(text)).toMatchObject(cache);
  });

  it("takes the cache time from a helper that tests whether to return the cached flag", () => {
    const text = `let cached = null;
      function fresh(env: Env) { return cached !== null && Date.now() - cached.at < Number(env.KILL_SWITCH_CACHE_MS); }
      export async function readSwitch(env: Env) {
        if (fresh(env)) return cached.v;
        const v = await env.FLAGS.get("kill-switch"); cached = { at: Date.now(), v }; return v;
      }`;
    expect(flag(text)).toMatchObject({ cache_ms_var: "KILL_SWITCH_CACHE_MS" });
  });

  // Review Focus 2: each read comes after a clock comparison that calls a long helper. Working out what each comparison
  // reaches again for every read after it takes seconds per hundred reads.
  it("finds each flag read's cache time without redoing work for every read", () => {
    const helper = `function cacheMs(env: Env) { let x = Number(env.KILL_SWITCH_CACHE_MS);\n${Array.from({ length: 400 }, (_, i) => `  x = x + ${i};`).join("\n")}\n  return x; }`;
    const body = Array.from({ length: 400 }, (_, i) => `  if (cached && Date.now() - cached.at < cacheMs(env)) return cached.value;\n  const v${i} = await env.FLAGS.get("flag${i}");\n  cached = { at: Date.now(), value: v${i} };`).join("\n");
    const flags = ofKind(scan(`let cached = null;\n${helper}\nexport async function readAll(env: Env) {\n${body}\n  return 1; }`, { FLAGS: "kv", KILL_SWITCH_CACHE_MS: "var" }).facts, "kv.flag-read");
    expect(flags).toHaveLength(400);
    expect(flags.every((f) => f.cache_ms_var === "KILL_SWITCH_CACHE_MS")).toBe(true);
  });

  it("takes the var an in-memory cache's expiry is made from, compared with the clock before the read", () => {
    const text = `let cached = null;
      export async function readSwitch(env: Env) {
        if (cached && cached.until > Date.now()) return cached.value;
        const value = await env.FLAGS.get("kill-switch");
        cached = { value, until: Date.now() + Number(env.KILL_SWITCH_CACHE_MS) };
        return value;
      }`;
    expect(flag(text)).toMatchObject({ cache_ms_var: "KILL_SWITCH_CACHE_MS" });
  });

  describe("cache-hit mutation conditionality and linear scaling", () => {
    const multiFieldFlag = (hitBody: string) =>
      scan(
        `let cached: { at: number; hardAt: number; value: string } | null = null;
        export async function readSwitch(env: Env, cond: boolean, mode: string) {
          if (
            cached &&
            Date.now() - cached.at < Number(env.KILL_SWITCH_CACHE_MS) &&
            Date.now() - cached.hardAt < Number(env.MAX_CACHE_MS)
          ) {
            ${hitBody}
          }
          const value = await env.FLAGS.get("kill-switch");
          cached = { at: Date.now(), hardAt: Date.now(), value };
          return value;
        }`,
        { FLAGS: "kv", KILL_SWITCH_CACHE_MS: "var", MAX_CACHE_MS: "var" },
      ).facts.find((f) => f.kind === "kv.flag-read");

    it("treats a cache-hit mutation after if (cond) return as conditional", () => {
      const fact = multiFieldFlag(`
        if (cond) return cached.value;
        cached.at = Date.now();
        return cached.value;
      `);
      expect(fact).toMatchObject({ cache_ms_var: null });
    });

    it("treats a cache-hit mutation after throw as conditional", () => {
      const fact = multiFieldFlag(`
        if (cond) throw new Error("abort");
        cached.at = Date.now();
        return cached.value;
      `);
      expect(fact).toMatchObject({ cache_ms_var: null });
    });

    it("does not treat a return or throw inside a nested function as an early exit of the cache-hit block", () => {
      const fact = multiFieldFlag(`
        const helper = (x: boolean) => {
          if (x) return 1;
          throw new Error("nested");
        };
        const other = function (x: boolean) {
          if (x) return 2;
        };
        cached.at = Date.now();
        return cached.value;
      `);
      expect(fact).toMatchObject({
        cache_ms_var: "MAX_CACHE_MS",
        cache_ms_nonzero_vars: ["KILL_SWITCH_CACHE_MS"],
      });
    });

    it("handles SwitchCase blocks and SwitchCase.test without misclassifying conditional mutations", () => {
      const fact = multiFieldFlag(`
        switch (mode) {
          case "a":
            if (cond) return cached.value;
            cached.at = Date.now();
            return cached.value;
          case (cached.at = Date.now(), "b"):
            return cached.value;
          default:
            return cached.value;
        }
      `);
      expect(fact).toMatchObject({ cache_ms_var: null });
    });

    it("scales linearly on 200-statement and 400-statement cache-hit blocks", () => {
      const buildBlock = (stmtCount: number) => {
        const padding = Array.from(
          { length: stmtCount },
          (_, i) => `const v${i} = (cond ? ${i} : ${i + 1}) + ${i};`,
        ).join("\n");
        return `let cached: { at: number; hardAt: number; value: string } | null = null;
        export async function readSwitch(env: Env, cond: boolean) {
          if (
            cached &&
            Date.now() - cached.at < Number(env.KILL_SWITCH_CACHE_MS) &&
            Date.now() - cached.hardAt < Number(env.MAX_CACHE_MS)
          ) {
            ${padding}
            cached.at = Date.now();
            return cached.value;
          }
          const value = await env.FLAGS.get("kill-switch");
          cached = { at: Date.now(), hardAt: Date.now(), value };
          return value;
        }`;
      };

      const kinds: BindingKinds = { FLAGS: "kv", KILL_SWITCH_CACHE_MS: "var", MAX_CACHE_MS: "var" };
      const code200 = buildBlock(200);
      const code400 = buildBlock(400);

      // Warm up JIT and parser caches before timing.
      scan(code200, kinds);

      const measure = (code: string) => {
        const start = performance.now();
        const r = scan(code, kinds);
        const elapsed = performance.now() - start;
        return { elapsed, fact: r.facts.find((f) => f.kind === "kv.flag-read") };
      };

      const res200 = measure(code200);
      const res400 = measure(code400);

      expect(res200.fact).toMatchObject({
        cache_ms_var: "MAX_CACHE_MS",
        cache_ms_nonzero_vars: ["KILL_SWITCH_CACHE_MS"],
      });
      expect(res400.fact).toMatchObject({
        cache_ms_var: "MAX_CACHE_MS",
        cache_ms_nonzero_vars: ["KILL_SWITCH_CACHE_MS"],
      });
      // Linear scaling: 400 statements should stay well under quadratic (~4x) growth and fast in absolute terms.
      expect(res400.elapsed).toBeLessThan(Math.max(res200.elapsed * 3.2, 100));
    });
  });
});

// A name means its innermost declaration: a parameter, a caught error or a block's local is that value, never the env
// or a binding alias declared around it under the same name.
describe("a name means its innermost declaration", () => {
  it("does not read a callback's parameter as a binding alias of the same name around it", () => {
    const r = scan(
      'export default { async fetch(req, env, ctx) { const cache = env.CACHE; const v = await cache.get("a"); ctx.waitUntil(caches.open("v1").then((cache) => cache.put(req, new Response(v)))); return new Response(v); } };',
      { CACHE: "kv" },
    );
    expect(ofKind(r.facts, "kv.op").map((f) => f.op)).toEqual(["get"]);
  });

  it("does not read a function's parameter as a module-level binding alias of the same name", () => {
    const r = scan('import { env } from "cloudflare:workers";\nconst db = env.DB;\nexport async function save(db: D1Database, id: string) { await db.prepare("INSERT INTO t (id) VALUES (?)").bind(id).run(); }', { DB: "d1" });
    expect(ofKind(r.facts, "d1.statement")).toEqual([]);
  });

  it.each([
    ["a callback's parameter", "return new Response(e.X + list.map((e) => e.name).join());"],
    ["a caught error", "try { return new Response(e.X); } catch (e) { return new Response(e.name); }"],
    ["a block's local", "if (req.method === 'POST') { const e = { name: 'x' }; console.log(e.name); } return new Response(e.X);"],
  ])("does not read %s as the handler's env of the same name", (_, body) => {
    const r = scan(`export default { async fetch(req, e) { const list = []; ${body} } };`);
    expect(ofKind(r.facts, "env.use").map((f) => f.binding)).toEqual(["X"]);
  });

  it("does not read a block's local as a binding alias of the same name declared around the block", () => {
    const r = scan('export async function f(env: Env) { const kv = env.KV; await kv.get("a"); { const kv = new Map(); kv.set("a", 1); kv.put("a", 1); } }', { KV: "kv" });
    expect(ofKind(r.facts, "kv.op").map((f) => f.op)).toEqual(["get"]);
    expect(ofKind(r.facts, "kv.read-then-write")).toEqual([]);
  });

  it.each([
    ["another block", 'if (req.method === "GET") { const s = env; await s.KV.get("k"); } else { const s = other; await s.KV.put("k", "v"); }'],
    ["the function's own body after the block", 'if (req.method === "GET") { const s = env; await s.KV.get("k"); } const s = makeStore(); await s.KV.put("k", "v");'],
  ])("reads an env alias only in the block that declares it, not in %s", (_, body) => {
    const r = scan(`export default { async fetch(req, env) { ${body} return new Response(); } };`, { KV: "kv" });
    expect(ofKind(r.facts, "kv.op").map((f) => f.op)).toEqual(["get"]);
    expect(ofKind(r.facts, "kv.read-then-write")).toEqual([]);
  });

  it("still reads the env and its aliases through nested functions that do not declare the name again", () => {
    const r = scan(
      'export default { async fetch(req, e) { const kv = e.KV; const s = e; const run = async () => { await kv.get("a"); await s.KV.get("b"); await e.KV.put("c", "1"); }; await run(); return new Response(); } };',
      { KV: "kv" },
    );
    expect(ofKind(r.facts, "kv.op").map((f) => [f.op, f.key_expr])).toEqual([
      ["get", '"a"'],
      ["get", '"b"'],
      ["put", '"c"'],
    ]);
  });

  it.each([
    ["a same-file function named fetch", "const cache = new Map();\nfunction fetch(key) { return cache.get(key); }"],
    ["an imported fetch", 'import { fetch } from "./client";'],
  ])("does not count a call to %s as a request leaving the Worker", (_, top) => {
    const r = scan(`${top}\nexport default { async scheduled(event, env) { console.log(fetch("k")); } };`);
    expect(ofKind(r.facts, "fetch.external")).toEqual([]);
  });

  it("follows a same-file function named fetch in a queue consumer as the function it is", () => {
    const r = scan("const cache = new Map();\nfunction fetch(key) { return cache.get(key); }\nexport default { async queue(batch, env) { for (const m of batch.messages) { console.log(fetch(m.body.key)); m.ack(); } } };");
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("does not count self.fetch() on a local named self as a request leaving the Worker", () => {
    const r = scan("export class Room extends DurableObject { async run(req) { const self = this; return self.fetch(req); } }");
    expect(ofKind(r.facts, "fetch.external")).toEqual([]);
  });
});

// Code reached in ways the scan does not follow: the consumer is partial, and both queue rules give unknown with a run
// obligation, from the scanner's own fact, never "no side effects".
describe("queue consumers that reach code the scan does not follow", () => {
  const unknownByBothRules = (top: string, body: string, kinds: BindingKinds = {}) => {
    const r = scan(`import { sendEmail } from "./email";\nimport { sendSms } from "./sms";\nimport { client } from "./client";\n${top}\nexport default { async queue(batch, env) { ${body} } };`, kinds);
    const fact = ofKind(r.facts, "queue.consumer")[0]!;
    expect(fact).toMatchObject({ side_effects: [], complete: false, per_message_ack: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
    const m = heuristicModel("notify-queue");
    const hidden = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact : f)) } };
    for (const rule of [queuesBatchRedelivery, queuesIdempotency]) {
      expect(rule.evaluate(hidden), rule.id).toMatchObject([{ subject: fact.key, status: "unknown", actions: [{ kind: "run_obligation" }] }]);
    }
  };

  // What a callback returns comes back through the call that runs it (`map`, `then`, `reduce`, `Array.from`).
  it.each([
    ["a dispatch table entry a map callback returns", "const handlers = { email: sendEmail, sms: sendSms };", "const tasks = batch.messages.map((msg) => ({ msg, handler: handlers[msg.body.type] })); for (const t of tasks) await t.handler(t.msg.body);"],
    ["a dispatch entry from a callback factory given the table", "const handlers = { email: sendEmail, sms: sendSms }; function toTask(table) { return (msg) => ({ msg, handler: table[msg.body.type] }); }", "const tasks = batch.messages.map(toTask(handlers)); for (const t of tasks) await t.handler(t.msg.body);"],
    ["a dispatch entry from a callback factory closing over the table", "const handlers = { email: sendEmail, sms: sendSms }; function toTask() { return (msg) => ({ msg, handler: handlers[msg.body.type] }); }", "const tasks = batch.messages.map(toTask()); for (const t of tasks) await t.handler(t.msg.body);"],
    ["handlers a map returns, run by a second map", "const handlers = { email: sendEmail, sms: sendSms };", "const fns = batch.messages.map((msg) => handlers[msg.body.type]); await Promise.all(fns.map((fn, i) => fn(batch.messages[i].body)));"],
    ["an import a map returns, run by forEach", "", "batch.messages.map(() => sendEmail).forEach((fn, i) => fn(batch.messages[i]));"],
    ["an import a then() callback returns in an object", "", "const o = await Promise.resolve(1).then(() => ({ run: sendEmail })); for (const m of batch.messages) await o.run(m);"],
    ["an import a reduce callback returns", "", "const o = batch.messages.reduce(() => ({ run: sendEmail }), null); for (const m of batch.messages) await o.run(m);"],
    ["an import Array.from's map function returns", "", "const fns = Array.from(batch.messages, () => sendEmail); for (const m of batch.messages) await fns[0](m);"],
    ["an import a JSON.parse reviver returns", "", 'const o = JSON.parse("{}", () => ({ run: sendEmail })); for (const m of batch.messages) await o.run(m);'],
    ["an import found in what a map returns", "", "const h = batch.messages.map(() => ({ run: sendEmail })).find(Boolean); for (const m of batch.messages) await h.run(m);"],
    ["an import run through call() on what a map returns", "", "const fns = batch.messages.map(() => sendEmail); for (const m of batch.messages) await fns[0].call(null, m);"],
    ["an import a same-file function handed to map returns", "function pick(msg) { return sendEmail; }", "const fns = batch.messages.map(pick); for (const m of batch.messages) await fns[0](m);"],
    // A function written in place in the consumer, reached through a local object or a bind(): its result is checked too.
    ["an import a method of a local object, handed to map, returns in an object", "const handlers = { email: sendEmail, sms: sendSms };", "const factory = { make: (m) => ({ run: handlers[m.body.type], m }) }; const tasks = batch.messages.map(factory.make); for (const t of tasks) await t.run(t.m.body);"],
    ["an import a method of a local object, handed to map, returns", "const handlers = { email: sendEmail, sms: sendSms };", "const o = { pick: (m) => handlers[m.body.type] }; const fns = batch.messages.map(o.pick); for (const m of batch.messages) await fns[0](m.body);"],
    ["an import a bound local arrow, handed to map, returns in an object", "const handlers = { email: sendEmail, sms: sendSms };", "const pick = (m) => ({ run: handlers[m.body.type] }); const tasks = batch.messages.map(pick.bind(null)); for (const t of tasks) await t.run(t);"],
  ])("is unknown for a consumer that runs %s", (_, top, body) => unknownByBothRules(top, body));

  // A generator hands out what it yields, as a function hands out what it returns.
  it.each([
    ["an import a same-file generator yields", "function* gen() { yield sendEmail; }", "const it = gen(); for (const m of batch.messages) await it.next().value(m);"],
    ["an import a same-file generator yields in an object", "function* gen() { yield { run: sendEmail }; }", "const it = gen(); for (const m of batch.messages) await it.next().value.run(m);"],
    ["an import a generator written in place yields", "", "const it = (function* () { yield sendEmail; })(); for (const m of batch.messages) await it.next().value(m);"],
  ])("is unknown for a consumer that runs %s", (_, top, body) => unknownByBothRules(top, body));

  // What an imported function handed to a call returns may be code: a call through that result runs code not examined
  // where it is made, so an ack in that loop is one per message, as for a call into an import (see the describe above).
  it.each([
    ["then()", "const h = await Promise.resolve(1).then(pickHandler); for (const m of batch.messages) { await h.run(m); m.ack(); }"],
    ["map()", "const hs = batch.messages.map(pickHandler); for (const m of batch.messages) { await hs[0].run(m); m.ack(); }"],
  ])("places code an import handed to %s may return at each call through its result", (_, body) => {
    const r = scan(`import { pickHandler } from "./pick";\nexport default { async queue(batch, env) { ${body} } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], per_message_ack: true, complete: false });
  });

  it("keeps the fetch effect when URL construction and methods are unseen", () => {
    const r = scan('export default { async queue(batch, env) { const url = new URL(env.SECRET); for (const m of batch.messages) { url.searchParams.set("n", String(m.id)); await fetch(url, { method: "POST" }); m.ack(); } } };');
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
  });

  it("keeps D1 writes when it cannot establish the statements passed to batch", () => {
    const r = scan(
      'export default { async queue(batch, env) { const bodies = batch.messages.map((m) => m.body); await env.DB.batch(batch.messages.map((m) => env.DB.prepare("INSERT INTO sent (id) VALUES (?)").bind(m.id))); console.log(bodies.length); } };',
      { DB: "d1" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["d1_write"], complete: false });
  });

  // ast.ts tells the env and a binding alias by name; a write after the declaration may hold anything else.
  it.each([
    ["sets the env to an import", "", "env = client; for (const m of batch.messages) await env.KV.put(m.id, m.body);"],
    ["aliases a binding from a rewritten env", "", "env = client; const kv = env.KV; for (const m of batch.messages) await kv.get(m.id);"],
    ["destructures a binding from a rewritten env", "", "env = client; const { KV } = env; for (const m of batch.messages) await KV.put(m.id, m.body);"],
    ["aliases the rewritten env itself", "", "env = client; const e = env; for (const m of batch.messages) await e.KV.put(m.id, m.body);"],
    ["aliases a rewritten binding alias", "", "let a = env.KV; a = client; const b = a; for (const m of batch.messages) await b.put(m.id, m.body);"],
    ["calls a helper that aliases a binding from its rewritten env", "async function put(env, m) { env = client; const kv = env.KV; await kv.put(m.id, m.body); }", "for (const m of batch.messages) await put(env, m);"],
    ["sets a binding alias to an import", "", "let kv = env.KV; kv = client; for (const m of batch.messages) await kv.put(m.id, m.body);"],
    ["gives a binding alias an import by ??=", "", "let kv = env.KV; kv ??= client; for (const m of batch.messages) await kv.put(m.id, m.body);"],
    ["destructures a binding with an import as its default", "", "const { KV = client } = env; for (const m of batch.messages) await KV.put(m.id, m.body);"],
    ["calls a helper that sets its env parameter to an import", "async function put(env, m) { env = client; await env.KV.put(m.id, m.body); }", "for (const m of batch.messages) await put(env, m);"],
    ["calls a helper whose env parameter defaults to an import, without it", "async function put(m, env = client) { await env.KV.put(m.id, m.body); }", "for (const m of batch.messages) await put(m);"],
    ["hands the env, set to an import, to a helper", "async function put(env, m) { await env.KV.put(m.id, m.body); }", "env = client; for (const m of batch.messages) await put(env, m);"],
  ])("is unknown for a consumer that %s", (_, top, body) => unknownByBothRules(top, body, { KV: "kv" }));

  // A thrown value may be caught and called anywhere: one that may hold code not examined is not seen.
  it.each([
    ["throws an import and calls what it catches", "", "try { throw sendEmail; } catch (fn) { for (const m of batch.messages) await fn(m); }"],
    ["throws an object holding an import", "", "try { throw { run: sendEmail }; } catch (e) { for (const m of batch.messages) await e.run(m); }"],
    ["calls a helper that throws an object holding an import", "function fail() { throw { run: sendEmail }; }", "try { fail(); } catch (e) { for (const m of batch.messages) await e.run(m); }"],
  ])("is unknown for a consumer that %s", (_, top, body) => unknownByBothRules(top, body));

  it("keeps a consumer whole that throws an Error and retries what it catches", () => {
    const r = scan(
      'export default { async queue(batch, env) { for (const m of batch.messages) { try { if (!m.body) throw new Error("empty"); await fetch("https://hooks.example.invalid", { method: "POST" }); m.ack(); } catch (e) { console.error(e.message); m.retry(); } } } };',
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
  });

  // A callback gets what the call that runs it passes, not the env, whatever its parameter is called.
  it.each([
    ["a same-file callback whose parameter named env it reads", 'async function handle(env) { await env.KV.put("k", "v"); }', "batch.messages.forEach(handle);"],
    ["an inline callback whose parameter named env it reads", "", 'batch.messages.forEach((env) => env.KV.put(env.id, "v"));'],
    ["a bound callback whose later parameter named env it reads", 'async function handle(m, env) { await env.KV.put(m.id, "v"); }', "batch.messages.forEach(handle.bind(null));"],
  ])("is unknown for a consumer that runs %s", (_, top, body) => unknownByBothRules(top, body, { KV: "kv" }));

  it("still follows a callback that is given the env, or that does not read a parameter named env", () => {
    const top = 'async function save(env: Env, m) { await env.KV.put(m.id, "v"); }\nasync function log(m, env) { console.log(m.id); }';
    const r = scan(`${top}\nexport default { async queue(batch, env) { batch.messages.forEach(save.bind(null, env)); batch.messages.forEach(log); } };`, { KV: "kv" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["kv_write"], complete: false });
  });
});

describe("queue consumer completeness allowlist", () => {
  it.each([
    ["direct binding", "", "await env.KV.get('flag');", true],
    ["const env and binding aliases", "", "const e = env; const { KV: flags } = e; const kv = flags; await kv.put('k', 'v');", true],
    ["message and batch controls", "", "for (const m of batch.messages) { m.ack(); m.retry(); } batch.ackAll(); batch.retryAll();", true],
    ["built-ins", "", "console.log(JSON.parse('{}'), JSON.stringify(Object.entries({})), Math.max(1, Number('2')), String(Boolean(Date.now())), Array.isArray(structuredClone(Object.values({}))), Object.keys({}));", true],
    ["same-file declaration and const arrow", "const report = (value) => console.log(value); function log(value) { report(value); }", "for (const m of batch.messages) log(m.body);", true],
    ["arbitrary method on a message", "", "for (const m of batch.messages) m.body.handler();", false],
    ["arbitrary method on an object literal", "", "const local = {}; local.toString();", false],
    ["value made outside the visited scope", "const value = JSON.parse('{}');", "console.log(value);", false],
    ["destructured value made outside the visited scope", "const { value } = JSON.parse('{}');", "console.log(value);", false],
    ["getter on a module object", "const box = { get value() { return client.send(); } };", "console.log(box.value);", false],
    ["awaited thenable with a named handler", "function finish() { client.send(); } const thenable = { then: finish };", "await thenable;", false],
    ["JSON input produced by an unclassified factory", "function make() { return { toJSON: client.send }; }", "JSON.stringify(make());", false],
    ["iteration through an imported value", "", "for (const x of client) console.log(x);", false],
    ["rewritten name read by a helper", "function log(value) { console.log(value); }", "let data = 0; data++; log(data);", false],
    ["mutable binding alias", "", "let kv = env.KV; await kv.get('k');", false],
    ["binding method replaced through an alias", "", "const e = env; e.KV.get = client.get; await env.KV.get('k');", false],
    ["arbitrary env member", "", "await client.env.KV.get('k');", false],
    ["shadowed console", "", "const console = client; console.log('message');", false],
    ["rewritten global method", "", "JSON.stringify = client.send; JSON.stringify('message');", false],
    ["rewritten global through globalThis", "globalThis.fetch = client.send;", "await fetch('https://example.invalid');", false],
    ["unmodelled constructor", "", "const url = new URL('https://example.invalid'); console.log(url);", false],
    ["same-file function given a factory result that holds code", "function make() { return () => 1; } function log(value) { console.log(value); }", "log(make());", false],
  ])("classifies %s", (_, top, body, complete) => {
    const r = scan(`import { client } from "./client";\n${top}\nexport default { async queue(batch, env) { ${body} } };`, { KV: "kv" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ complete });
    if (complete) expect(r.notExamined).toEqual([]);
    else expect(r.notExamined).toEqual(expect.arrayContaining([{ item: "src/index.ts#queue", reason: "other" }, { item: "src/index.ts:3", reason: "other" }]));
  });

  it.each(["globalThis", "self"])("retains the fetch effect through %s", (name) => {
    const r = scan(`export default { async queue(batch) { for (const m of batch.messages) {
      await ${name}.fetch("https://hooks.example.invalid", { body: String(m.body) }); m.ack();
    } } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
  });

  it("does not count an ack called on a replacement for the message", () => {
    const r = scan('import { client } from "./client";\nexport default { async queue(batch) { for (let m of batch.messages) { m = client; m.ack(); } } };');
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ complete: false, per_message_ack: false });
  });

  it("does not read a logged ternary as a D1 result check inside a queue consumer", () => {
    const r = scan(`export default { async queue(batch, env) { for (const m of batch.messages) {
      const r = await env.DB.prepare('INSERT OR IGNORE INTO seen VALUES (?)').bind(m.id).run();
      console.log(r.meta.changes ? 'new' : 'dup');
      await fetch("https://hooks.example.invalid", { method: "POST" }); m.ack();
    } } };`, { DB: "d1" });
    expect(ofKind(r.facts, "d1.statement")[0]).toMatchObject({ checks_changes: false });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ dedup_signals: ["message_id_check"], complete: true });
  });
});

// A function written in place in the consumer, or in a function it follows, runs where it is called, not where it is
// written: its effects, and the code it does not show, count at each call.
describe("queue consumer: functions written in place run where they are called", () => {
  const consumer = (text: string, kinds: BindingKinds = {}) => {
    const r = scan(text, kinds);
    return { fact: ofKind(r.facts, "queue.consumer")[0]!, notExamined: r.notExamined };
  };
  const rules = (fact: CodeFact) => {
    const m = heuristicModel("notify-queue");
    const model = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact : f)) } };
    return { redelivery: queuesBatchRedelivery.evaluate(model), idempotency: queuesIdempotency.evaluate(model) };
  };
  const WEBHOOK = 'const WEBHOOK = "https://hooks.example.invalid";';

  it.each([
    ["an object method", "function make(env) { return { async send(p) { await fetch(WEBHOOK, { method: 'POST', body: p }); } }; }", "const client = make(env);"],
    ["a local shorthand", "function make(env) { const send = async (p) => { await fetch(WEBHOOK, { method: 'POST', body: p }); }; return { send }; }", "const client = make(env);"],
    ["a local factory", "", "const make = () => ({ async send(p) { await fetch(WEBHOOK, { method: 'POST', body: JSON.stringify(p) }); } }); const client = make();"],
    ["an IIFE", "", "const client = (() => ({ async send(p) { await fetch(WEBHOOK, { method: 'POST', body: p }); } }))();"],
  ])("places unseen code returned as %s at the invocation in the acking loop", (_, top, setup) => {
    const { fact } = consumer(`${WEBHOOK}\n${top}\nexport default { async queue(batch, env) { ${setup} for (const msg of batch.messages) { await client.send(String(msg.body)); msg.ack(); } } };`);
    expect(fact).toMatchObject({ per_message_ack: true, complete: false });
    expect(rules(fact).redelivery).toEqual([]);
  });

  it.each([
    ["an arrow kept in a const", "const send = async (payload) => { await fetch(WEBHOOK, { method: 'POST', body: payload }); };"],
    ["a function declaration", "async function send(payload) { await fetch(WEBHOOK, { method: 'POST', body: payload }); }"],
  ])("places the effects of %s at the call in the acking loop", (_, helper) => {
    const { fact } = consumer(`${WEBHOOK}\nexport default { async queue(batch, env) { ${helper} for (const msg of batch.messages) { await send(JSON.stringify(msg.body)); msg.ack(); } } };`);
    expect(fact).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
    expect(rules(fact).redelivery).toEqual([]);
  });

  it("places the effects of a method of an object kept in a const at the call", () => {
    const { fact, notExamined } = consumer(`${WEBHOOK}\nexport default { async queue(batch, env) { const H = { email: async (m) => { await fetch(WEBHOOK, { body: String(m.body) }); } }; for (const m of batch.messages) { await H.email(m); m.ack(); } } };`);
    expect(fact).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
    expect(notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });

  it("places the effects of a function handed over as a callback at the call that takes it", () => {
    const { fact } = consumer(`${WEBHOOK}\nexport default { async queue(batch, env) { const handle = async (m) => { await fetch(WEBHOOK, { body: String(m.body) }); }; for (const m of batch.messages) { await Promise.resolve(m).then(handle); m.ack(); } } };`);
    expect(fact).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: false });
  });

  const CLAIM = "INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING";
  it.each([
    ["a handler arrow", `const handle = async (msg) => { const { meta } = await env.DB.prepare('${CLAIM}').bind(msg.id).run(); if (meta.changes === 0) return; await fetch(WEBHOOK, { method: "POST" }); };`, "handle(msg)"],
    ["a same-file helper", `async function handle(env: Env, msg) { const { meta } = await env.DB.prepare('${CLAIM}').bind(msg.id).run(); if (meta.changes === 0) return; await fetch(WEBHOOK, { method: "POST" }); }`, "handle(env, msg)"],
  ])("recognizes a claim before the effect in %s", (_, helper, call) => {
    const top = call === "handle(msg)" ? "" : helper;
    const body = top ? "" : helper;
    const { fact } = consumer(`${WEBHOOK}\n${top}\nexport default { async queue(batch, env) { ${body} for (const msg of batch.messages) { await ${call}; msg.ack(); } } };`, { DB: "d1" });
    expect(fact).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: ["dedup_key_before_effect", "on_conflict"], complete: true });
    expect(rules(fact).idempotency).toEqual([]);
  });
  it.each([
    ["an arrow kept in a const", true, `const claim = async (id) => { const r = await env.DB.prepare('${CLAIM}').bind(id).run(); return r.meta.changes > 0; };`, "claim(m.id)"],
    ["a function declaration", true, `async function claim(id) { const r = await env.DB.prepare('${CLAIM}').bind(id).run(); return r.meta.changes > 0; }`, "claim(m.id)"],
    ["a method of an object kept in a const", false, `const db = { claim: async (id) => { const r = await env.DB.prepare('${CLAIM}').bind(id).run(); return r.meta.changes > 0; } };`, "db.claim(m.id)"],
  ])("does not read a claim written in place before the loop (%s) but run after the fetch as a dedup key", (_, complete, helper, call) => {
    const { fact } = consumer(
      `${WEBHOOK}\nexport default { async queue(batch, env) { ${helper} for (const m of batch.messages) { await fetch(WEBHOOK + m.id, { method: 'POST' }); if (!(await ${call})) { continue; } m.ack(); } } };`,
      { DB: "d1" },
    );
    expect(fact).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: ["message_id_check"], complete });
    expect(rules(fact).idempotency).toMatchObject([{ subject: fact.key, status: "unknown" }]);
  });

  it("follows a function written in place in a same-file function the consumer calls", () => {
    const { fact, notExamined } = consumer(
      `${WEBHOOK}\nasync function processAll(batch, env: Env) { const send = async (m) => { await env.OUT.send(m.body); }; for (const m of batch.messages) { await send(m); m.ack(); } }\nexport default { async queue(batch, env) { await processAll(batch, env); } };`,
      { OUT: "queue_producer" },
    );
    expect(fact).toMatchObject({ side_effects: ["queue_send"], complete: true });
    expect(notExamined).toEqual([]);
  });

  // JavaScript runs some functions without a call written for them (a getter read, a thenable awaited, toString()).
  it.each([
    ["nothing calls", "const send = async () => { await fetch(WEBHOOK); }; for (const m of batch.messages) m.ack();"],
    ["a getter read in the loop", "const o = { get x() { return fetch(WEBHOOK); } }; for (const m of batch.messages) { await o.x; m.ack(); }"],
    ["a thenable's then() awaited in the loop", "const t = { then(done) { fetch(WEBHOOK).then(done); } }; for (const m of batch.messages) { await t; m.ack(); }"],
  ])("still counts the effects of a function written in place that %s, where it is written", (_, body) => {
    const { fact } = consumer(`${WEBHOOK}\nexport default { async queue(batch, env) { ${body} } };`);
    expect(fact).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: false });
  });

  it("follows a function written in place that calls itself", () => {
    const again = consumer(`${WEBHOOK}\nexport default { async queue(batch, env) { const send = async (n) => { await fetch(WEBHOOK); if (n > 0) await send(n - 1); }; for (const m of batch.messages) { await send(2); m.ack(); } } };`);
    expect(again.fact).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
  });

  it.each([
    ["kept in an array and called from it", "const send = async (m) => { await fetch(WEBHOOK); }; const list = [send]; for (const m of batch.messages) await list[0](m);"],
    ["written in an array and called from it", "const list = [async (m) => { await fetch(WEBHOOK); }]; for (const m of batch.messages) await list[0](m);"],
    ["kept in an object handed to code it does not examine", "const H = { email: async (m) => { await fetch(WEBHOOK); } }; for (const m of batch.messages) await Promise.all(Object.values(H).map((h) => h(m)));"],
    ["given something else where it reads its env parameter", "const put = async (env, m) => { await env.KV.put(m.id, m.body); }; const store = { KV: new Map() }; for (const m of batch.messages) await put(store, m);"],
  ])("reports a consumer whose function written in place is %s", (_, body) => {
    const { fact, notExamined } = consumer(`import { client } from "./client";\n${WEBHOOK}\nexport default { async queue(batch, env) { ${body} } };`, { KV: "kv" });
    expect(fact).toMatchObject({ complete: false });
    expect(notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
  });
});

// A claim guards the effects after the point where its result first decides what runs: the test of an `if`, `?:`, a
// loop, `&&` or `||`. A result kept in a local, or handed back by a helper, decides where that local or that value is
// tested; a same-named value elsewhere is another variable.
describe("queue consumer: a claim guards only effects after its result decides what runs", () => {
  const CLAIM = "INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING";
  const RUN = `env.DB.prepare('${CLAIM}').bind(m.body.id).run()`;
  const RETURNING = `env.DB.prepare('${CLAIM} RETURNING id').bind(m.body.id).first()`;
  const HELPER = `async function claim(env: Env, id) { const r = await env.DB.prepare('${CLAIM}').bind(id).run(); return r.meta.changes > 0; }`;
  const signals = (top: string, body: string) => {
    const r = scan(`const URL = "https://hooks.example.invalid";\n${top}\nexport default { async queue(batch, env) { for (const m of batch.messages) { ${body} m.ack(); } } };`, { DB: "d1" });
    const fact = ofKind(r.facts, "queue.consumer")[0]!;
    expect(fact).toMatchObject({ side_effects: ["external_fetch", "d1_write"], complete: true });
    return fact.dedup_signals;
  };

  it.each([
    ["kept in a local tested after the fetch", "", `const r = await ${RUN}; const fresh = r.meta.changes > 0; await fetch(URL, { method: "POST" }); if (!fresh) console.log("dup");`],
    ["destructured, kept in a local tested after the fetch", "", `const { meta } = await ${RUN}; const dup = meta.changes === 0; await fetch(URL, { method: "POST" }); if (dup) console.log("dup");`],
    ["handed back by a helper and tested after the fetch", HELPER, `const fresh = await claim(env, m.body.id); await fetch(URL, { method: "POST" }); if (!fresh) console.log("dup");`],
    ["tested after the fetch, a callback's parameter of the same name read before it", "", `const r = await ${RUN}; batch.messages.forEach((r) => console.log(r)); await fetch(URL, { method: "POST" }); if (r.meta.changes === 0) console.log("dup");`],
    ["only logged before the fetch", "", `const r = await ${RUN}; console.log(r.meta.changes); await fetch(URL, { method: "POST" });`],
    ["only turned into a log label before the fetch", "", `const r = await ${RUN}; console.log(r.meta.changes ? "new" : "dup"); await fetch(URL, { method: "POST" });`],
    ["given a default with ?? and tested after the fetch", "", `const r = await ${RUN}; const n = r.meta.changes ?? 0; await fetch(URL, { method: "POST" }); if (n === 0) console.log("dup");`],
    ["turned into a label with ?: and tested after the fetch", "", `const r = await ${RUN}; const label = r.meta.changes ? "new" : "dup"; await fetch(URL, { method: "POST" }); if (label === "dup") console.log("dup");`],
    ["(a RETURNING row) tested after the fetch", "", `const row = await ${RETURNING}; await fetch(URL, { method: "POST" }); if (!row) console.log("dup");`],
  ])("gives no dedup signal for a claim's result %s", (_, top, body) => {
    expect(signals(top, body)).toEqual([]);
  });

  // Review Focus 2: a claim in a helper called many times is placed at each call; telling where its result decides
  // again for each place, through every call, takes minutes.
  it("tells where a claim helper called many times decides without redoing it for each call", () => {
    const calls = Array.from({ length: 600 }, (_, i) => `await fetch(URL); const f${i} = await claim(m.body.id + ${i}); if (!f${i}) continue;`).join("\n");
    const helper = `const claim = async (id) => { const r = await env.DB.prepare('${CLAIM}').bind(id).run(); return r.meta.changes > 0; };`;
    const r = scan(`const URL = "https://hooks.example.invalid";\nexport default { async queue(batch, env) { ${helper} for (const m of batch.messages) {\n${calls}\nm.ack(); } } };`, { DB: "d1" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: [], complete: true });
  });

  it.each([
    ["tested at once", "", `if ((await ${RUN}).meta.changes === 0) continue; await fetch(URL, { method: "POST" });`],
    ["kept in a local tested before the fetch", "", `const r = await ${RUN}; const fresh = r.meta.changes > 0; if (!fresh) continue; await fetch(URL, { method: "POST" });`],
    ["handed back by a helper and tested before the fetch", HELPER, `if (!(await claim(env, m.body.id))) continue; await fetch(URL, { method: "POST" });`],
    ["handed back by a helper written in place and tested before the fetch", "", `const claim = async (id) => { const r = await env.DB.prepare('${CLAIM}').bind(id).run(); return r.meta.changes > 0; }; if (!(await claim(m.body.id))) continue; await fetch(URL, { method: "POST" });`],
    ["choosing with && whether the fetch runs", "", `const r = await ${RUN}; r.meta.changes > 0 && (await fetch(URL, { method: "POST" }));`],
    ["(a RETURNING row) tested before the fetch", "", `const row = await ${RETURNING}; if (!row) continue; await fetch(URL, { method: "POST" });`],
  ])("keeps the dedup signals of a claim's result %s", (_, top, body) => {
    expect(signals(top, body)).toEqual(["dedup_key_before_effect", "on_conflict"]);
  });
});
