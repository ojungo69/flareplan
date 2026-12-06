// The Worker patterns run in-process here (the child only wraps analyzeFile in stdin/stdout).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { analyzeFile } from "../../../src/collect/code/analyze.ts";
import type { BindingKinds } from "../../../src/collect/code/scan.ts";
import { CodeFact } from "../../../src/core/schema/code.ts";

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

  it("reports a binding handed to other code: its calls there are not seen", () => {
    const r = scan("export async function f(env, slot) {\n  return claim(env.BOOKINGS, slot);\n}\n", { BOOKINGS: "kv" });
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
    const r = scan(`export async function f(env, c) {\n  ${body}\n}\n`, { KV: "kv", KV2: "kv" });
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
    expect(r.notExamined).toEqual([{ item: "src/index.ts:4", reason: "other" }]);
  });

  // The callee's binding calls on `e` are not seen (ast.ts envTyped shortcut), so the hand-off is reported instead.
  it("reports the env handed to a same-file function whose parameter is not seen as the env", () => {
    const text = (params: string) => `async function claim(${params}) {\n  return null;\n}\nexport default { async fetch(req, env) { return claim(env, "a"); } };\n`;
    expect(scan(text("e, slot")).notExamined).toEqual([{ item: "src/index.ts:4", reason: "other" }]);
    expect(scan(text("env, slot")).notExamined).toEqual([]);
    expect(scan(text("e: Env, slot")).notExamined).toEqual([]);
    expect(scan(text("{ KV }, slot")).notExamined).toEqual([{ item: "src/index.ts:4", reason: "other" }]);
  });

  it("does not report the env handed to same-file or relative code, or to the platform", () => {
    const r = scan(
      'import { book } from "./booking";\nimport { DurableObject } from "cloudflare:workers";\nfunction local(env) { return env; }\nexport default { async fetch(req, env) { local(env); return book(env, req); } };\nexport class Room extends DurableObject { constructor(ctx, env) { super(ctx, env); } }\n',
    );
    expect(r.notExamined).toEqual([]);
  });

  it("does not report a binding only tested by a conditional", () => {
    expect(scan("export function f(env) { return env.KV ? 1 : 0; }\n", { KV: "kv" }).notExamined).toEqual([]);
  });

  // Pins the shortcut in ast.ts envTyped: an untyped env under another name is not followed.
  it("does not see the env in an untyped parameter under another name (known limit)", () => {
    const r = scan("export async function claim(e, slot) {\n  const v = await e.KV.get(slot);\n  if (!v) await e.KV.put(slot, '1');\n}\n", { KV: "kv" });
    expect(r.facts).toEqual([]);
    expect(r.notExamined).toEqual([]);
  });

  it("reports env[name] with a computed name instead of guessing", () => {
    const r = scan("export function f(env, name) { return env[name]; }\n");
    expect(ofKind(r.facts, "env.use")).toEqual([]);
    expect(r.notExamined).toEqual([{ item: "src/index.ts:1", reason: "other" }]);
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
    const { facts } = scan("export async function f(env, a, b) { if (!(await env.KV.get(a))) await env.KV.put(b, '1'); }\n", { KV: "kv" });
    expect(ofKind(facts, "kv.op").map((f) => f.op)).toEqual(["get", "put"]);
    expect(ofKind(facts, "kv.read-then-write")).toEqual([]);
  });

  it("keeps KV ops only on bindings the config types as KV; an R2 get above does not shift KV keys", () => {
    const body = "export async function f(env) { await env.FILES.get('a'); await env.UNTYPED.get('b'); return env.KV.get('c'); }\n";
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
        cache_ms_var: "KILL_SWITCH_CACHE_MS",
        loc: { file: "src/index.ts", line: 4, column: 25 },
      },
    ]);
  });

  // An unrelated TTL elsewhere would add its time to the 60 s floor and could turn the rule into a wrong fail.
  it("does not take a cache time var that another function reads", () => {
    const { facts } = scan('export async function session(env) { return Number(env.SESSION_TTL); }\nexport async function gate(env) { return env.FEATURE_FLAGS.get("checkout"); }\n', {
      FEATURE_FLAGS: "kv",
      SESSION_TTL: "var",
    });
    expect(ofKind(facts, "kv.flag-read").map((f) => [f.fn, f.cache_ms_var])).toEqual([["gate", null]]);
  });

  it("treats every read of a namespace named like a flag store as a flag read", () => {
    const { facts } = scan('export async function f(env) { const enabled = await env.FEATURE_FLAGS.get("new-checkout"); return enabled === "on"; }\n', {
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
    expect(hidden.notExamined).toEqual([{ item: "src/index.ts#queue", reason: "other" }]);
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
    expect(r.notExamined).toEqual([{ item: "src/index.ts#queue", reason: "other" }]);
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
      async function send(env, m) { await env.OUT.send(m.body); }
      export default {
        async queue(batch, env) {
          batch.messages.forEach(async (m) => { await send(env, m); await notify(m); if (m.id) m.ack(); });
        },
      };`,
      { OUT: "queue_producer" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], per_message_ack: true, dedup_signals: ["message_id_check"], complete: false });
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
    expect(r.notExamined).toEqual([{ item: "src/index.ts#queue", reason: "other" }]);
  });

  it("follows this.method() to a sibling of an object-literal export, and a method of a same-file object", () => {
    const sibling = scan(`export default {
      async queue(batch, env) { for (const m of batch.messages) { await this.process(m, env); m.ack(); } },
      async process(m, env) { await fetch("https://hooks.example.invalid", { method: "POST", body: JSON.stringify(m.body) }); },
    };`);
    expect(ofKind(sibling.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
    expect(sibling.notExamined).toEqual([]);
    const helper = scan(`const svc = { async handle(m, env) { await env.OUT.send(m.body); }, log: (m) => console.log(m.id) };
    export default { async queue(batch, env) { for (const m of batch.messages) { await svc.handle(m, env); svc.log(m); } } };`, {
      OUT: "queue_producer",
    });
    expect(ofKind(helper.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], complete: true });
    expect(helper.notExamined).toEqual([]);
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
    ["a function declared in the consumer: forEach(inner)", "function inner(m) { return handle(m, env); } batch.messages.forEach(inner);"],
    ["a top-level alias: map(send)", "await Promise.all(batch.messages.map(send));"],
    ["an alias of an alias: map(again)", "await Promise.all(batch.messages.map(again));"],
    ["a local holding a conditional: forEach(h)", "const h = env.FAST ? handle : ack; batch.messages.forEach(h);"],
    ["a local holding a fallback: forEach(h)", "const h = handle ?? ack; batch.messages.forEach(h);"],
    ["a local alias bound: forEach(h.bind(null))", "const h = handle; batch.messages.forEach(h.bind(null));"],
    ["a conditional local handed to a same-file runner", "const h = env.FAST ? handle : ack; each(batch.messages, h);"],
  ])("follows a same-file function reached through %s", (_, body) => {
    const r = scan(`async function handle(m, env) { await fetch("https://hooks.example.invalid", { body: String(m.id) }); }
      function ack(m) { m.ack(); }
      function each(list, cb) { list.forEach(cb); }
      const svc = { handle, run: handle };
      const send = handle;
      const again = send;
      export default { async queue(batch, env) { ${body} } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: true });
    expect(r.notExamined).toEqual([]);
  });

  // Each of these hides what the call does: the consumer is reported, never shown as free of side effects.
  it.each([
    ["an imported class and a call on its instance", `import { Notifier } from "./notifier";
      export default { async queue(batch, env) { const n = new Notifier(env); for (const m of batch.messages) await n.send(m.body); } };`],
    ["this.method() that is not there", "export default { async queue(batch, env) { for (const m of batch.messages) await this.deliver(m, env); } };"],
    ["env handed to a helper under another name", `async function save(m, e) { await e.OUT.send(m.body); }
      export default { async queue(batch, env) { for (const m of batch.messages) await save(m, env); } };`],
    ["a service binding, whose effects are not modelled", "export default { async queue(batch, env) { for (const m of batch.messages) await env.AUTH.fetch(m.body.url); } };"],
    ["a client made by an unknown function", "export default { async queue(batch, env) { const client = makeClient(); for (const m of batch.messages) await client.post(m.body); } };"],
    ["a field of the class", `export default class extends WorkerEntrypoint {
      async queue(batch) { for (const m of batch.messages) await this.mailer.send(m.body); }
    }`],
    ["a module loaded with import()", 'export default { async queue(batch, env) { const mod = await import("./mailer"); for (const m of batch.messages) await mod.send(m.body); } };'],
    ["an imported template tag", `import { sql } from "./db";
      export default { async queue(batch, env) { for (const m of batch.messages) await sql\`INSERT INTO sent VALUES (\${m.id})\`; } };`],
    ["env bound to a helper under another name", `async function save(e, m) { await e.OUT.send(m.body); }
      export default { async queue(batch, env) { batch.messages.forEach(save.bind(null, env)); } };`],
  ])("reports a consumer that reaches %s", (_, text) => {
    const r = scan(text, { OUT: "queue_producer", AUTH: "service" });
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: false });
    expect(r.notExamined).toContainEqual({ item: "src/index.ts#queue", reason: "other" });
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
    expect(r.notExamined).toEqual([{ item: "src/index.ts#queue", reason: "other" }]);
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

  it("keeps a consumer whole when what is set again is known, and follows a handler written in place in it", () => {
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
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
    expect(r.notExamined).toEqual([]);
  });

  // Review Focus 2: each local names the one before it twice, so an unmemoised walk takes 2^26 steps (about half a minute).
  it("tells whether a long chain of locals is known without exponential work", () => {
    const chain = Array.from({ length: 26 }, (_, i) => `const a${i + 1} = ${i % 2 ? `a${i} || a${i}` : `env.FAST ? a${i} : a${i}`};`).join(" ");
    const r = scan(`export default { async queue(batch, env) { const a0 = batch.messages; ${chain} for (const m of a26) m.ack(); a26.forEach((m) => m.retry()); await Promise.resolve(a26); } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: [], complete: true });
  });

  it("keeps a consumer whole when what its same-file functions return is known", () => {
    const r = scan(`const URL = "https://hooks.example.invalid";
      async function post(m) { const res = await fetch(URL, { body: String(m.body) }); return res; }
      function send(m) { return fetch(URL, { body: String(m.body) }); }
      function makeHandler(env) { return (m) => send(m); }
      export default { async queue(batch, env) {
        await Promise.all(batch.messages.map(makeHandler(env)));
        for (const m of batch.messages) { const r = await post(m); await r.json(); m.ack(); }
      } };`);
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
    expect(r.notExamined).toEqual([]);
  });

  it("follows same-file callbacks on either side of a conditional or a fallback", () => {
    for (const pick of ["env.FAST ? send : ack", "send ?? ack"]) {
      const r = scan(`async function send(m) { await fetch("https://hooks.example.invalid", { body: String(m.body) }); }\nfunction ack(m) { m.ack(); }\nexport default { async queue(batch, env) { await Promise.all(batch.messages.map(${pick})); } };`);
      expect(ofKind(r.facts, "queue.consumer")[0], pick).toMatchObject({ side_effects: ["external_fetch"], complete: true });
    }
  });

  it("does not report a binding or a secret handed to a call as data, but reports a statement from elsewhere run in a batch", () => {
    const seen = scan(
      `const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) {
        const enc = new TextEncoder();
        for (const m of batch.messages) { const key = enc.encode(env.SIGNING_KEY); console.log(env.KV); await fetch(URL, { body: key }); m.ack(); }
      } };`,
      { KV: "kv" },
    );
    expect(ofKind(seen.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: true });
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
    ["a result variable set again by another run", "let r = await claim.bind(m.body.id).run(); r = await env.DB.prepare('UPDATE stats SET n = n + 1').run(); if (r.meta.changes === 0) continue;", []],
    ["a result variable declared again", "var r = await claim.bind(m.body.id).run(); var r = await env.DB.prepare('UPDATE stats SET n = n + 1').run(); if (r.meta.changes === 0) continue;", []],
    ["changes copied to a const", "const r = await claim.bind(m.body.id).run(); const n = r.meta.changes; if (n === 0) continue;", ["dedup_key_before_effect", "on_conflict"]],
    ["a test of changes kept in a const", "const r = await claim.bind(m.body.id).run(); const dup = r.meta.changes === 0; if (dup) continue;", ["dedup_key_before_effect", "on_conflict"]],
  ])("reads a claim's check through %s", (_, body, signals) => {
    const r = scan(
      `const URL = "https://hooks.example.invalid";
      export default { async queue(batch, env) {
        const claim = env.DB.prepare("INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING");
        for (const m of batch.messages) { ${body} await fetch(URL); m.ack(); }
      } };`,
      { DB: "d1" },
    );
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: signals, complete: true });
  });

  // Arguments of a binding's calls, of a D1 statement's, of console and of global conversions and constructors are
  // data: an imported constant there runs no code, so the claim still comes before anything not examined.
  const DEDUP = "INSERT INTO sent (id, status) VALUES (?, ?) ON CONFLICT DO NOTHING";
  it.each([
    ["an imported constant bound inline", "", `const r = await env.DB.prepare("${DEDUP}").bind(m.body.id, STATUS).run();`],
    ["an imported constant bound to a statement prepared before the loop", `const claim = env.DB.prepare("${DEDUP}");`, "const r = await claim.bind(m.body.id, STATUS).run();"],
    ["undefined handed to JSON.stringify before the claim", "", `console.log(JSON.stringify(m.body, undefined, 2)); const r = await env.DB.prepare("${DEDUP}").bind(m.body.id, "sent").run();`],
    ["imported constants logged, converted and given to new Request()", "", `console.log(STATUS, String(STATUS), new Request(STATUS)); const r = await env.DB.prepare("${DEDUP}").bind(m.body.id, "sent").run();`],
  ])("keeps a claim's dedup signals with %s", (_, before, claim) => {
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
      expect(ofKind(r.facts, "queue.consumer")[0], head).toMatchObject({ side_effects: ["external_fetch", "d1_write"], dedup_signals: ["dedup_key_before_effect", "on_conflict"], complete: true });
      expect(r.notExamined, head).toEqual([]);
    }
  });

  it("does not report what it can see: globals, the batch and its messages, a response, and locals built from them", () => {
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
    expect(ofKind(r.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], per_message_ack: true, complete: true });
    expect(r.notExamined).toEqual([]);
  });

  // Controls for calls made outside the consumer (test/rules/heuristic.test.ts): a factory the consumer calls itself is
  // followed, and a global built at module level from data alone stays known.
  it("follows a client a same-file factory makes inside the consumer, and keeps a module-level TextEncoder known", () => {
    const factory = 'function createClient(u) { return { post: (b) => fetch(u, { method: "POST", body: b }) }; }';
    const inside = scan(`${factory}\nexport default { async queue(batch, env) { const webhook = createClient("https://hooks.example.invalid"); for (const m of batch.messages) await webhook.post(m.body); } };`);
    expect(ofKind(inside.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["external_fetch"], complete: true });
    const encoder = scan("const enc = new TextEncoder();\nexport default { async queue(batch, env) { for (const m of batch.messages) { await env.Q.send(enc.encode(m.body)); m.ack(); } } };", { Q: "queue_producer" });
    expect(ofKind(encoder.facts, "queue.consumer")[0]).toMatchObject({ side_effects: ["queue_send"], per_message_ack: true, complete: true });
  });

  // Controls for names told as the env or a binding (test/rules/heuristic.test.ts): given or set from the env, they stay so.
  it("follows a helper whose env parameter is given the env, and binding aliases made from the env", () => {
    const r = scan(
      "async function send(env, m) { await env.Q.send(m.body); }\nexport default { async queue(batch, e) { const { Q } = e; const q = e.Q; for (const m of batch.messages) { await send(e, m); await Q.send(m.body); await q.send(m.body); m.ack(); } } };",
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
  const d1 = (body: string) => scan(`export async function reserve(env, slot, user) {\n${body}\n}\n`, { DB: "d1" });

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
        "export async function f(env, slot) {",
        '  const stmt = env.DB.prepare("UPDATE slots SET n = 1 WHERE id = ? AND n IS NULL");',
        "  return Promise.all([slot].map(async function run(s) { const r = await stmt.bind(s).run(); return r.meta.changes; }));",
        "}",
        "export async function g(env, slot) {",
        '  const stmt = env.DB.prepare("UPDATE slots SET n = 2 WHERE id = ?");',
        "  await env.DB.batch([stmt.bind(slot)]);",
        "}",
        "export async function h(env, slot) {",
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
        "  constructor(env) { this.db = env.DB.withSession(); }",
        "  open(env) { return env.DB.withSession(); }",
        "  load(env, id) { return find(env.DB.withSession(), id); }",
        '  wipe(env) { return env.DB.exec("DELETE FROM slots"); }',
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
    const r = scan("export function f(env, t) {\n  drizzle(env.DB);\n  return env.DB.prepare(`SELECT * FROM ${t}`).all();\n}\n", { DB: "d1" });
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
      consumer: expect.objectContaining({ key: "queue.consumer:src/index.ts#queue", side_effects: ["queue_send"], per_message_ack: true, complete: true }),
      notExamined: [],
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
    expect(instrumented).toMatchObject({ handlers: ["queue"], consumer: { side_effects: ["queue_send"], complete: true }, notExamined: [] });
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
    const body = "export async function f(env) { await env.KV.get('a'); await env.KV.get('b'); }\n";
    const keys = (text: string) => scan(text, { KV: "kv" }).facts.map((f) => f.key);
    expect(keys(body)).toEqual(["env.use:src/index.ts#KV", "kv.op:src/index.ts#f", "kv.op:src/index.ts#f~2"]);
    expect(keys(`// header\n\nexport const unrelated = 1;\n${body}`)).toEqual(keys(body));
  });

  it("gives ASCII keys to non-ASCII names and odd bindings, so the snapshot schema accepts them", () => {
    const { facts } = scan("export async function 予約(env) { return [env['x y'], await env.KV.get('k')]; }\n", { KV: "kv" }, "src/予約.ts");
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
    const text = 'export function cacheMs(env) { return Number.parseInt(env.KILL_SWITCH_CACHE_MS ?? "", 10); }\nexport async function readSwitch(env) { const ttl = cacheMs(env); return env.FLAGS.get("control:kill-switch"); }';
    expect(flag(text)).toMatchObject({ fn: "readSwitch", cache_ms_var: "KILL_SWITCH_CACHE_MS" });
  });
  it("still ignores a TTL read by a function the flag read never calls", () => {
    const text = 'export function session(env) { return Number(env.SESSION_TTL); }\nexport async function readSwitch(env) { return env.FLAGS.get("control:kill-switch"); }';
    expect(flag(text)).toMatchObject({ fn: "readSwitch", cache_ms_var: null });
  });
  // Hono-style routes are anonymous callbacks that all belong to `<module>`: one route's TTL says nothing about another's.
  it("takes the cache time var from the flag read's own route, never another anonymous route", () => {
    const session = 'app.get("/session", (c) => c.json({ ttl: Number(c.env.SESSION_TTL) }));';
    expect(flag(`${session}\napp.get("/checkout", async (c) => c.json(await c.env.FLAGS.get("checkout")));`)).toMatchObject({ cache_ms_var: null });
    const own = 'app.get("/checkout", async (c) => { const ms = Number(c.env.KILL_SWITCH_CACHE_MS); return c.json(await c.env.FLAGS.get("checkout", { cacheTtl: ms / 1000 })); });';
    expect(flag(`${session}\n${own}`)).toMatchObject({ cache_ms_var: "KILL_SWITCH_CACHE_MS" });
    // In a named function, a callback of its own still counts, as before.
    const memo = 'export async function readSwitch(env) { const ttl = await memo(() => Number(env.KILL_SWITCH_CACHE_MS)); return env.FLAGS.get("control:kill-switch"); }';
    expect(flag(memo)).toMatchObject({ fn: "readSwitch", cache_ms_var: "KILL_SWITCH_CACHE_MS" });
  });
});
