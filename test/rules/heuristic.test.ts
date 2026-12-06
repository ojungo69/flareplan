import { describe, expect, it } from "vitest";
import { analyzeFile } from "../../src/collect/code/analyze.ts";
import { runChecks } from "../../src/core/engine.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { configPlaintextSecret } from "../../src/rules/config-plaintext-secret.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../src/rules/do-class-declaration.ts";
import { HEURISTIC_RULES } from "../../src/rules/heuristic.ts";
import { kvAtomicRequirement } from "../../src/rules/kv-atomic-requirement.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../src/rules/queues-batch-redelivery.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { result, type Rule } from "../../src/rules/types.ts";
import { heuristicModel, withProof } from "./heuristic-model.ts";

const RTW = "kv.read-then-write:src/booking.ts#claimSlot";
const D1 = "d1.check-then-act:src/booking.ts#reserve";
const Q = "queue.consumer:src/index.ts#queue";
const FL = "kv.flag-read:src/flags.ts#isKilled";

const noCache = { get: async () => null, put: async () => {} };
const run = (m: Model, rules: readonly Rule[]) => runChecks(m, rules, noCache);
const only = (rule: Rule, m: Model) => rule.evaluate(m);
const everyAction = (rs: CheckResult[]) => rs.flatMap((r) => r.actions);

describe("registry", () => {
  it("holds the eight rules, the last three as draft", () => {
    expect(HEURISTIC_RULES.map((r) => r.id)).toEqual(["kv.atomic-requirement", "queues.batch-redelivery", "queues.idempotency", "d1.check-then-act", "kv.flag-propagation", "do.class-declaration", "config.plaintext-secret", "queues.consumer-dlq"]);
    expect(HEURISTIC_RULES.filter((r) => r.maturity === "draft").map((r) => r.id)).toEqual(["do.class-declaration", "config.plaintext-secret", "queues.consumer-dlq"]);
    expect(HEURISTIC_RULES.every((r) => r.kind === "heuristic")).toBe(true);
  });
});

describe("kv.atomic-requirement", () => {
  it("fails a single-winner requirement linked to a KV read-then-write, worded as a poor fit", () => {
    const rs = only(kvAtomicRequirement, heuristicModel("kv-booking-linked"));
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ subject: RTW, status: "fail", provenance: "inferred", severity: "high" });
    expect(rs[0]?.message).toContain("poor fit");
    expect(rs[0]?.evidence).toContainEqual({ type: "fact", id: "SF-kv-no-atomic" });
    expect(rs[0]?.evidence).toContainEqual({ type: "fact", id: "SF-kv-last-write-wins" });
    // The finding carries a proof obligation to run (case 04).
    expect(rs[0]?.actions.map((a) => a.kind)).toEqual(["run_obligation"]);
  });

  it("is unknown with a link_code action when the requirement is not linked", () => {
    const rs = only(kvAtomicRequirement, heuristicModel("kv-booking-unlinked"));
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ status: "unknown" });
    expect(rs[0]?.actions[0]).toMatchObject({ kind: "link_code", options: [RTW] });
  });

  it("says nothing when there is no KV read-then-write, or the requirement is linked to other code", () => {
    expect(only(kvAtomicRequirement, heuristicModel("d1-race-linked"))).toEqual([]);
    const m = heuristicModel("kv-booking-unlinked");
    const other = { ...m, code: { ...m.code, facts: [...m.code.facts, { kind: "handler" as const, key: "handler:src/index.ts#fetch", handler: "fetch" as const, loc: { file: "src/index.ts", line: 1, column: 0 } }] } };
    const linked = { ...other, requirements: other.requirements.map((r) => ({ ...r, input: { ...r.input, links: { code: ["handler:src/index.ts#fetch"] } } })) };
    expect(only(kvAtomicRequirement, linked)).toEqual([]);
  });

  it("gives one result per linked code key, citing every requirement that links it", () => {
    const m = heuristicModel("kv-booking-linked");
    const req = m.requirements[0]!;
    const second = { ...req, id: "REQ-no-double-booking-2", input: { ...req.input, key: "no-double-booking-2" } };
    const rs = only(kvAtomicRequirement, { ...m, requirements: [req, second] });
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ subject: RTW, status: "fail" });
    expect(rs[0]?.message).toContain(req.id);
    expect(rs[0]?.message).toContain("REQ-no-double-booking-2");
  });

  it("keeps the fail even when a test passes: the finding rests on a documented limit", () => {
    const m = withProof(heuristicModel("kv-booking-linked"), { kind: "concurrent-claims", subject: RTW });
    expect(only(kvAtomicRequirement, m)[0]).toMatchObject({ status: "fail" });
  });
});

describe("queues.batch-redelivery and queues.idempotency", () => {
  it("are unknown, with a run_obligation action, for a consumer with effects, no per-message ack and no dedup", () => {
    const m = heuristicModel("notify-queue");
    const [a] = only(queuesBatchRedelivery, m);
    const [b] = only(queuesIdempotency, m);
    expect(a).toMatchObject({ subject: Q, status: "unknown", severity: "high", provenance: "inferred" });
    expect(b).toMatchObject({ subject: Q, status: "unknown", severity: "medium" });
    expect(a?.actions.map((x) => x.kind)).toEqual(["run_obligation"]);
    expect(b?.actions.map((x) => x.kind)).toEqual(["run_obligation"]);
    expect(a?.evidence).toContainEqual({ type: "fact", id: "SF-queues-batch-retry-whole" });
    expect(b?.evidence).toContainEqual({ type: "fact", id: "SF-queues-idempotency-key" });
  });

  it("stay silent for a consumer that acks each message and records a dedup key, or was followed whole and has no side effects", () => {
    const clean = heuristicModel("clean-queue-worker");
    expect(only(queuesBatchRedelivery, clean)).toEqual([]);
    expect(only(queuesIdempotency, clean)).toEqual([]);
    const m = heuristicModel("notify-queue");
    const quiet = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? { ...f, side_effects: [], complete: true } : f)) } };
    expect(only(queuesBatchRedelivery, quiet)).toEqual([]);
    expect(only(queuesIdempotency, quiet)).toEqual([]);
  });

  // An empty list from a consumer the scanner could not follow (or an older record without `complete`) means "not known".
  // A signal or an ack seen in the part it followed says nothing about the part it did not: `deliver(m.id, m.body)` into
  // an imported function gives `message_id_check` and no seen effect.
  it.each([
    ["complete: false", { complete: false }],
    ["no complete field (an older record)", {}],
    ["complete: false and a message id read", { complete: false, dedup_signals: ["message_id_check" as const] }],
    ["complete: false and an Idempotency-Key header", { complete: false, dedup_signals: ["idempotency_header" as const] }],
  ])("are unknown with an action, never silent, for a consumer with no side effects seen and %s", (_, over) => {
    const m = heuristicModel("notify-queue");
    const facts = m.code.facts.map((f) => (f.kind === "queue.consumer" ? { ...f, side_effects: [], ...over } : f));
    const hidden = { ...m, code: { ...m.code, facts } };
    for (const rule of [queuesBatchRedelivery, queuesIdempotency]) {
      const rs = only(rule, hidden);
      expect(rs, rule.id).toHaveLength(1);
      expect(rs[0]).toMatchObject({ subject: Q, status: "unknown", provenance: "inferred" });
      expect(rs[0]?.message).toContain("could not follow");
      expect(rs[0]?.actions.map((a) => a.kind)).toEqual(["run_obligation"]);
    }
  });

  it("a per-message ack takes a partly followed consumer out of batch-redelivery (spec §9.3), not out of idempotency", () => {
    const m = heuristicModel("notify-queue");
    const facts = m.code.facts.map((f) => (f.kind === "queue.consumer" ? { ...f, side_effects: [], complete: false, per_message_ack: true } : f));
    const acked = { ...m, code: { ...m.code, facts } };
    expect(only(queuesBatchRedelivery, acked)).toEqual([]);
    expect(only(queuesIdempotency, acked)).toMatchObject([{ subject: Q, status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("is unknown for a consumer that hands the message id to imported code, from the scanner's own fact", () => {
    const text = 'import { deliver } from "./deliver";\nexport default { async queue(batch) { for (const m of batch.messages) await deliver(m.id, m.body); } };';
    const fact = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, {}).facts.find((f) => f.kind === "queue.consumer");
    expect(fact).toMatchObject({ key: Q, side_effects: [], dedup_signals: ["message_id_check"], complete: false });
    const m = heuristicModel("notify-queue");
    const hidden = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact! : f)) } };
    expect(only(queuesIdempotency, hidden)).toMatchObject([{ subject: Q, status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  // The scanner's own fact for a handler kept in an object it does not follow from there, fed to both rules.
  // With an ack in the loop that runs the unfollowed call, batch-redelivery's condition fails (spec §9.3); idempotency
  // still asks.
  it.each([
    ["an options object handed to a same-file runner", "function processBatch(batch, opts) { for (const m of batch.messages) opts.onMessage(m); }", "processBatch(batch, { onMessage: handle });", false],
    ["a list of handlers mapped over", "const CHANNELS = [handle];", "for (const m of batch.messages) { await Promise.all(CHANNELS.map((send) => send(m))); m.ack(); }", true],
    ["a local holding a conditional, one side an import", "", "const h = env.FAST ? deliver : handle; batch.messages.forEach(h);", false],
  ])("are unknown, from the scanner's own fact, for a consumer that reaches %s", (_, top, body, acked) => {
    const text = `import { deliver } from "./deliver";\nasync function handle(m) { await deliver(m); }\n${top}\nexport default { async queue(batch, env) { ${body} } };`;
    const fact = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, {}).facts.find((f) => f.kind === "queue.consumer");
    expect(fact).toMatchObject({ key: Q, side_effects: [], complete: false, per_message_ack: acked });
    const m = heuristicModel("notify-queue");
    const hidden = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact! : f)) } };
    if (acked) expect(only(queuesBatchRedelivery, hidden)).toEqual([]);
    for (const rule of acked ? [queuesIdempotency] : [queuesBatchRedelivery, queuesIdempotency]) {
      const rs = only(rule, hidden);
      expect(rs, rule.id).toMatchObject([{ subject: Q, status: "unknown", provenance: "inferred", actions: [{ kind: "run_obligation" }] }]);
      expect(rs[0]?.message, rule.id).toContain("could not follow");
    }
  });

  // A call made outside the consumer is never visited: neither the function it runs nor what it is given. A client
  // built at module level, by a same-file factory or by a global, therefore hides code the scan did not read.
  it.each([
    [
      "a client a same-file factory makes at module level",
      'function createClient(u: string) { return { post: (b: unknown) => fetch(u, { method: "POST", body: JSON.stringify(b) }) }; }\nconst webhook = createClient(URL);',
      "for (const msg of batch.messages) await webhook.post(msg.body);",
    ],
    ["a sender a module-level factory returns, mapped over the messages", 'const makeSender = (u) => (b) => fetch(u, { method: "POST", body: b });\nconst send = makeSender(URL);', "await Promise.all(batch.messages.map(send));"],
    ["a handler a module-level factory returns, wrapping an import", 'import { deliver } from "./deliver";\nconst make = () => (m) => deliver(m);\nconst handle = make();', "batch.messages.forEach(handle);"],
    ["a client frozen at module level", 'const webhook = Object.freeze({ post: (b) => fetch(URL, { method: "POST", body: b }) });', "for (const msg of batch.messages) await webhook.post(msg.body);"],
    ["a client kept in a Map built at module level", 'const clients = new Map([["hook", { post: (b) => fetch(URL, { method: "POST", body: b }) }]]);', 'for (const msg of batch.messages) await clients.get("hook").post(msg.body);'],
  ])("are unknown, from the scanner's own fact, for a consumer that calls %s", (_, top, body) => {
    const text = `const URL = "https://hooks.example.invalid";\n${top}\nexport default { async queue(batch, env) { ${body} } };`;
    const fact = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, {}).facts.find((f) => f.kind === "queue.consumer");
    expect(fact).toMatchObject({ key: Q, side_effects: [], complete: false, per_message_ack: false });
    const m = heuristicModel("notify-queue");
    const hidden = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact! : f)) } };
    for (const rule of [queuesBatchRedelivery, queuesIdempotency]) {
      const rs = only(rule, hidden);
      expect(rs, rule.id).toMatchObject([{ subject: Q, status: "unknown", provenance: "inferred", actions: [{ kind: "run_obligation" }] }]);
      expect(rs[0]?.message, rule.id).toContain("could not follow");
    }
  });

  // A name means its innermost binding: a parameter or a local never reads as a same-named top-level function, object,
  // import or global, and a local of a callback or a block says nothing about the same name outside it.
  it.each([
    [
      "a parameter that shadows a same-file function, given an import",
      'import { deliver as realDeliver } from "./deliver";\nfunction deliver(m) { console.log(m.body); }\nasync function processAll(msgs, deliver) { for (const m of msgs) await deliver(m); }',
      "await processAll(batch.messages, env.DRY ? deliver : realDeliver);",
    ],
    ["a parameter that shadows a global, given an import", 'import { client } from "./client";\nasync function send(console, m) { console.log(m.body); }', "for (const m of batch.messages) await send(client, m);"],
    [
      "a parameter that shadows a top-level object, given an import",
      'import { mailer } from "./mailer";\nconst svc = { send(m) { console.log(m.body); } };\nasync function run(svc, m) { await svc.send(m); }',
      "for (const m of batch.messages) await run(mailer, m);",
    ],
    ["an import that a callback's local shadows only inside the callback", 'import { deliver } from "./deliver";', "batch.messages.forEach((m) => { const deliver = (x) => x; deliver(m); }); for (const m of batch.messages) await deliver(m);"],
    ["an import that a block's local shadows only inside the block", 'import { deliver } from "./deliver";', "if (env.DRY) { const deliver = (x) => x; deliver(batch); } for (const m of batch.messages) await deliver(m);"],
    ["an import that a callback's parameter shadows only inside the callback", 'import { send } from "./send";', "const bodies = batch.messages.map((send) => send.body); for (const m of batch.messages) await send(m);"],
    ["a top-level const that shadows a global", 'import { schedule } from "./schedule";\nconst setTimeout = schedule;', "for (const m of batch.messages) setTimeout(() => console.log(m.body), 0);"],
    // A name read as the Worker env (`env`) holds the env only when it is given or set from the env.
    ["a parameter named env, given an import", 'import { client } from "./client";\nasync function send(env, m) { await env.post(m.body); }', "for (const m of batch.messages) await send(client, m);"],
    ["a local named env, set from an import", 'import { client } from "./client";', "{ const env = client; for (const m of batch.messages) await env.post(m.body); }"],
  ])("are unknown, from the scanner's own fact, for a consumer that reaches %s", (_, top, body) => {
    const text = `${top}\nexport default { async queue(batch, env) { ${body} } };`;
    const fact = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, {}).facts.find((f) => f.kind === "queue.consumer");
    expect(fact).toMatchObject({ key: Q, side_effects: [], complete: false, per_message_ack: false });
    const m = heuristicModel("notify-queue");
    const hidden = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact! : f)) } };
    for (const rule of [queuesBatchRedelivery, queuesIdempotency]) {
      const rs = only(rule, hidden);
      expect(rs, rule.id).toMatchObject([{ subject: Q, status: "unknown", provenance: "inferred", actions: [{ kind: "run_obligation" }] }]);
      expect(rs[0]?.message, rule.id).toContain("could not follow");
    }
  });

  // A binding alias is told by name too: a callback's `const q = client` is the import, whatever `q` is outside.
  it("is unknown, from the scanner's own fact, for a consumer whose callback hides a binding alias with an import", () => {
    const text = 'import { client } from "./client";\nexport default { async queue(batch, env) { const q = env.Q; batch.messages.forEach((m) => { const q = client; q.send(m.body); }); } };';
    const fact = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, { Q: "queue_producer" }).facts.find((f) => f.kind === "queue.consumer");
    expect(fact).toMatchObject({ key: Q, complete: false, per_message_ack: false });
    const m = heuristicModel("notify-queue");
    const hidden = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact! : f)) } };
    for (const rule of [queuesBatchRedelivery, queuesIdempotency]) expect(only(rule, hidden), rule.id).toMatchObject([{ subject: Q, status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("silences only the idempotency finding when a dedup key is written before the effects", () => {
    const m = heuristicModel("notify-queue");
    const dedup = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? { ...f, dedup_signals: ["dedup_key_before_effect" as const, "message_id_check" as const] } : f)) } };
    expect(only(queuesIdempotency, dedup)).toEqual([]);
    expect(only(queuesBatchRedelivery, dedup)).toHaveLength(1);
  });

  // Spec §8.1: a msg.id check is a weak sign. The scanner sets it on any read of the id (a bind argument, a log line),
  // so alone it never silences the finding; the message says what was seen.
  it.each([
    [
      "a claim prepared before the loop, bound to the id and run after the fetch",
      'const claim = env.DB.prepare("INSERT INTO sent (id) VALUES (?) ON CONFLICT DO NOTHING");\nfor (const m of batch.messages) { await fetch(URL); const r = await claim.bind(m.id).run(); if (r.meta.changes === 0) continue; m.ack(); }',
      ["external_fetch", "d1_write"],
    ],
    ["the id logged before the fetch", "for (const m of batch.messages) { console.log(m.id); await fetch(URL); m.ack(); }", ["external_fetch"]],
  ])("keeps queues.idempotency unknown when the only sign is a message id read: %s", (_, body, effects) => {
    const text = `const URL = "https://hooks.example.invalid";\nexport default { async queue(batch, env) {\n${body}\n} };`;
    const fact = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, { DB: "d1" }).facts.find((f) => f.kind === "queue.consumer");
    expect(fact).toMatchObject({ key: Q, side_effects: effects, per_message_ack: true, dedup_signals: ["message_id_check"], complete: true });
    const m = heuristicModel("notify-queue");
    const weak = { ...m, code: { ...m.code, facts: m.code.facts.map((f) => (f.kind === "queue.consumer" ? fact! : f)) } };
    const rs = only(queuesIdempotency, weak);
    expect(rs).toMatchObject([{ subject: Q, status: "unknown", severity: "medium", provenance: "inferred", actions: [{ kind: "run_obligation" }] }]);
    expect(rs[0]?.message).toContain("message ID");
    expect(rs[0]?.message).toContain("weak");
    expect(only(queuesBatchRedelivery, weak)).toEqual([]);
  });
});

describe("d1.check-then-act", () => {
  it("fails when a single-winner requirement links to an unprotected check-then-act", () => {
    const [r] = only(d1CheckThenAct, heuristicModel("d1-race-linked"));
    expect(r).toMatchObject({ subject: D1, status: "fail", severity: "high" });
    expect(r?.evidence).toContainEqual({ type: "fact", id: "SF-d1-conditional-update" });
  });

  it("is unknown, asking for a link and a concurrency test, when no requirement links to it", () => {
    const [r] = only(d1CheckThenAct, heuristicModel("d1-race-unlinked"));
    expect(r).toMatchObject({ status: "unknown" });
    expect(r?.actions.map((a) => a.kind).sort()).toEqual(["link_code", "run_obligation"]);
  });

  it("stays silent with a mitigation, a covering UNIQUE constraint included, but not for any UNIQUE column of the table", () => {
    expect(only(d1CheckThenAct, heuristicModel("clean-d1-booking"))).toEqual([]);
    const m = heuristicModel("d1-race-linked");
    const covered = m.code.facts.map((f) => (f.kind === "d1.check-then-act" ? { ...f, mitigations: ["unique_constraint" as const] } : f));
    expect(only(d1CheckThenAct, { ...m, code: { ...m.code, facts: covered } })).toEqual([]);
    // `email UNIQUE` says nothing about the slot the SELECT tested: only the scanner's per-fact mitigation counts.
    const unrelated = { ...m, code: { ...m.code, unique_constraints: [{ table: "slots", columns: ["email"] }] } };
    expect(only(d1CheckThenAct, unrelated)).toEqual([expect.objectContaining({ subject: D1, status: "fail" })]);
  });
});

describe("kv.flag-propagation", () => {
  it("fails when the requirement's limit is shorter than the usual time plus the cache time, without a numeric worst case", () => {
    const [r] = only(kvFlagPropagation, heuristicModel("flag-short"));
    expect(r).toMatchObject({ subject: FL, status: "fail", severity: "medium" });
    expect(r?.message).toContain("no documented maximum");
    expect(r?.message.replace("60 seconds or more", "")).not.toMatch(/\d/);
  });

  it("is unknown, never a fail, when the limit clears the usual time plus the cache time, and asks for a measurement", () => {
    const [r] = only(kvFlagPropagation, heuristicModel("clean-flag"));
    expect(r).toMatchObject({ status: "unknown" });
    expect(r?.message).toContain("no documented maximum");
    expect(r?.message.replace("60 seconds or more", "")).not.toMatch(/\d/);
    expect(r?.actions.map((a) => a.kind)).toEqual(["run_obligation"]);
  });

  it("is unknown with a measurement action when no requirement is linked, and for an unresolved cache time a limit above 60 s stays unknown", () => {
    const m = heuristicModel("flag-short");
    const noReq = { ...m, requirements: [] };
    expect(only(kvFlagPropagation, noReq)[0]).toMatchObject({ status: "unknown" });
    // Cache var not in the config: only the usual 60 s is certain, so 75 s cannot be called a fail.
    const unresolved = { ...m, config: { ...m.config!, environments: [{ ...m.config!.environments[0]!, bindings: [] }] }, requirements: m.requirements.map((r) => ({ ...r, input: { ...r.input, semantics: { max_propagation_seconds: 75 } } })) };
    expect(only(kvFlagPropagation, unresolved)[0]).toMatchObject({ status: "unknown" });
    const tooShortAnyway = { ...unresolved, requirements: m.requirements };
    expect(only(kvFlagPropagation, tooShortAnyway)[0]).toMatchObject({ status: "fail" });
  });

  // The same code runs in every environment, each with its own var: the longest cache time is the one that can break the limit.
  it("takes the longest cache time across environments, whatever their order", () => {
    const m = heuristicModel("flag-short");
    const top = m.config!.environments[0]!;
    const cache = (ms: string) => [{ type: "var" as const, name: "KILL_SWITCH_CACHE_MS", kept_value: ms, value_type: "string" as const, length: ms.length }];
    const envs = [
      { ...top, bindings: cache("1000") },
      { ...top, name: "staging", bindings: cache("90000") },
    ];
    const limit = m.requirements.map((r) => ({ ...r, input: { ...r.input, semantics: { max_propagation_seconds: 120 } } }));
    for (const environments of [envs, [...envs].reverse()]) {
      const two = { ...m, requirements: limit, config: { ...m.config!, environments } };
      expect(only(kvFlagPropagation, two)[0]).toMatchObject({ status: "fail" });
    }
  });
});

describe("do.class-declaration (draft)", () => {
  it("fails a class declared in both exports and migrations", () => {
    expect(only(doClassDeclaration, heuristicModel("do-both"))[0]).toMatchObject({ subject: "default.SLOTS", status: "fail", provenance: "documented" });
  });

  it("reports migrations only as info, never as a pass", () => {
    expect(only(doClassDeclaration, heuristicModel("do-migrations-only"))[0]).toMatchObject({ status: "not_applicable", severity: "info" });
  });

  // exports behind a spread or a non-literal part may declare the class too, which would make it a fail.
  it.each(["exports", "*"])("is unknown, not info, for migrations only when %s could not be read", (key) => {
    const m = heuristicModel("do-migrations-only");
    const env = { ...m.config!.environments[0]!, unresolved: [{ key, reason: "dynamic" }] };
    const [r] = only(doClassDeclaration, { ...m, config: { ...m.config!, environments: [env] } });
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user" }] });
  });

  it("is unknown, with an action, when nothing declares the class or the class is not in the code", () => {
    const [none] = only(doClassDeclaration, heuristicModel("do-undeclared"));
    expect(none).toMatchObject({ status: "unknown" });
    expect(none?.actions).toHaveLength(1);
    const m = heuristicModel("clean-do");
    const [missing] = only(doClassDeclaration, { ...m, code: { ...m.code, facts: [] } });
    expect(missing).toMatchObject({ status: "unknown" });
  });

  it("does not crash on an over-long name from the config: the message and subject are cut to their limits", () => {
    const m = heuristicModel("do-both");
    const env = m.config!.environments[0]!;
    const long = "C".repeat(600);
    const bindings = env.bindings.map((b) => (b.type === "durable_object" ? { ...b, name: "B".repeat(400), class_name: long } : b));
    const doDecl = { exports: env.do.exports.map((e) => ({ ...e, class_name: long })), migrations: env.do.migrations.map((mg) => ({ ...mg, classes: [long] })) };
    const [r] = only(doClassDeclaration, { ...m, config: { ...m.config!, environments: [{ ...env, bindings, do: doDecl }] } });
    expect(r).toMatchObject({ status: "fail" });
    expect(r!.message.length).toBeLessThanOrEqual(500);
    expect(r!.subject.length).toBeLessThanOrEqual(300);
  });

  it("does not check a binding that points at another Worker's class, and is silent for an exports-only declaration", () => {
    const m = heuristicModel("do-undeclared");
    const env = m.config!.environments[0]!;
    const external = { ...m, config: { ...m.config!, environments: [{ ...env, bindings: env.bindings.map((b) => (b.type === "durable_object" ? { ...b, script_name: "other-worker" } : b)) }] } };
    expect(only(doClassDeclaration, external)).toEqual([]);
    expect(only(doClassDeclaration, heuristicModel("clean-do"))).toEqual([]);
  });
});

describe("config.plaintext-secret (draft)", () => {
  it("flags a secret-named string var without printing its value", () => {
    const rs = only(configPlaintextSecret, heuristicModel("notify-queue"));
    expect(rs.map((r) => r.subject)).toEqual(["default.API_TOKEN"]);
    expect(rs[0]).toMatchObject({ status: "unknown" });
    expect(JSON.stringify(rs)).not.toContain("FLAREPLAN_CANARY");
  });

  it("skips address, id, public-key and short or numeric vars", () => {
    expect(only(configPlaintextSecret, heuristicModel("clean-queue-worker"))).toEqual([]);
  });
});

describe("queues.consumer-dlq (draft)", () => {
  it("is unknown, high when a requirement forbids message loss, for a consumer without a DLQ", () => {
    const [r] = only(queuesConsumerDlq, heuristicModel("notify-queue"));
    expect(r).toMatchObject({ subject: "default.booking-notices", status: "unknown", severity: "high" });
    expect(r?.evidence).toContainEqual({ type: "fact", id: "SF-queues-dlq-no-dlq-deleted" });
    const m = heuristicModel("notify-queue");
    expect(only(queuesConsumerDlq, { ...m, requirements: [] })[0]).toMatchObject({ severity: "low" });
  });

  it("is unknown when the DLQ has no consumer, and silent when both exist", () => {
    const m = heuristicModel("clean-queue-worker");
    expect(only(queuesConsumerDlq, m)).toEqual([]);
    const env = m.config!.environments[0]!;
    const orphan = { ...m, config: { ...m.config!, environments: [{ ...env, queue_consumers: env.queue_consumers.slice(0, 1) }] } };
    expect(only(queuesConsumerDlq, orphan)[0]).toMatchObject({ status: "unknown" });
  });
});

describe("a heuristic rule passes only with a tested proof", () => {
  const POSITIVE = ["kv-booking-linked", "kv-booking-unlinked", "notify-queue", "d1-race-linked", "d1-race-unlinked", "flag-short", "do-both", "do-migrations-only", "do-undeclared"];

  it("never passes on a static match alone, in any fixture", async () => {
    for (const name of POSITIVE) {
      const rs = await run(heuristicModel(name), HEURISTIC_RULES);
      expect(rs.length, name).toBeGreaterThan(0);
      expect(rs.filter((r) => r.status === "pass"), name).toEqual([]);
    }
  });

  it("makes the schema refuse a heuristic pass that is not tested", () => {
    const r = { subject: "x", status: "pass" as const, freshness: "current" as const, severity: "info" as const, message: "", evidence: [], scope: { examined: [], not_examined: [] }, actions: [] };
    expect(() => result(queuesIdempotency, { ...r, provenance: "inferred" })).toThrow();
    expect(() => result(queuesIdempotency, { ...r, provenance: "observed" })).toThrow();
    expect(result(queuesIdempotency, { ...r, provenance: "tested" }).status).toBe("pass");
  });

  it("passes through the engine when a strong, current, passing obligation exists, with a test reference", async () => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q });
    const rs = await run(m, [queuesIdempotency]);
    expect(rs).toHaveLength(1);
    expect(rs[0]).toMatchObject({ status: "pass", provenance: "tested", severity: "info", actions: [] });
    expect(rs[0]?.evidence.some((e) => e.type === "test")).toBe(true);
    // Another rule's proof does not count: the batch finding stays unknown.
    expect((await run(m, [queuesBatchRedelivery]))[0]).toMatchObject({ status: "unknown" });
  });

  it("passes the d1 and flag rules the same way, and passes batch-redelivery with its own template kind", async () => {
    const d1 = withProof(heuristicModel("d1-race-unlinked"), { kind: "concurrent-claims", subject: D1 });
    expect((await run(d1, [d1CheckThenAct]))[0]).toMatchObject({ status: "pass", provenance: "tested" });
    const flag0 = heuristicModel("flag-short");
    const flag = withProof({ ...flag0, code: { ...flag0.code, files: [...flag0.code.files, { path: "src/flags.ts", digest: `sha256:${"7".repeat(64)}` }] } }, { kind: "propagation-measure", subject: FL });
    expect((await run(flag, [kvFlagPropagation]))[0]).toMatchObject({ status: "pass", provenance: "tested" });
    const q = withProof(heuristicModel("notify-queue"), { kind: "batch-partial-failure", subject: Q });
    expect((await run(q, [queuesBatchRedelivery]))[0]).toMatchObject({ status: "pass" });
  });

  it.each([
    ["a weak test (negative control did not fail)", { negative_control: "passed_unexpectedly" as const }, "unknown"],
    ["a test without a strong strength", { strength: "weak" as const }, "unknown"],
    ["an obligation that was never run", { status: "open" as const }, "unknown"],
    ["a run that counted no tests", { tests_counted: 0 }, "unknown"],
    ["a waived obligation", { status: "waived" as const }, "unknown"],
    ["a run on an older version of the file", { recorded: `sha256:${"9".repeat(64)}` as const }, "unknown"],
    ["a decision that recorded no digest of the file", { recorded: null }, "unknown"],
  ])("does not pass on %s", async (_name, over, status) => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, ...over });
    const [r] = await run(m, [queuesIdempotency]);
    expect(r).toMatchObject({ status, provenance: "inferred" });
    expect(r?.actions.length).toBeGreaterThan(0);
  });

  it("marks a stale proof as stale and asks to run it again", async () => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, recorded: `sha256:${"9".repeat(64)}` });
    const [r] = await run(m, [queuesIdempotency]);
    expect(r).toMatchObject({ freshness: "stale" });
    expect(r?.message).toContain("A test passed on an earlier version of this code.");
    expect(r?.actions[0]?.do.argv[0]).toBe("flareplan");
    expect(r?.actions[0]?.do.argv[1]).toBe("attest");
  });

  it("says on a pass what the test showed, never the hazard as if present", async () => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q });
    const [r] = await run(m, [queuesIdempotency]);
    expect(r?.message).toContain("A registered test showed that");
    expect(r?.message).not.toContain("may repeat the effects");
  });

  it("treats a failed run on an older version of the file as stale, asking to run it again", async () => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, status: "failed", recorded: `sha256:${"9".repeat(64)}` });
    const [r] = await run(m, [queuesIdempotency]);
    expect(r).toMatchObject({ status: "unknown", freshness: "stale", provenance: "inferred" });
    expect(r?.message).toContain("A test failed on an earlier version of this code.");
    expect(r?.message).not.toContain("passed");
    expect(r?.actions[0]?.do.argv.slice(0, 2)).toEqual(["flareplan", "attest"]);
  });

  it("lets a failing obligation outrank a passing one for the same code", async () => {
    const base = heuristicModel("notify-queue");
    const pass = withProof(base, { kind: "duplicate-delivery", subject: Q });
    const fail = withProof(base, { kind: "duplicate-delivery", subject: Q, status: "failed" });
    const [p, f] = [pass.decisions[0]!.obligations[0]!, fail.decisions[0]!.obligations[0]!];
    for (const obligations of [[p, f], [f, p]]) {
      const decisions = [{ ...pass.decisions[0]!, obligations }];
      expect((await run({ ...pass, decisions }, [queuesIdempotency]))[0]).toMatchObject({ status: "fail", provenance: "tested" });
    }
  });

  it("reports a failed run as a tested fail", async () => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, status: "failed" });
    const [r] = await run(m, [queuesIdempotency]);
    expect(r).toMatchObject({ status: "fail", provenance: "tested" });
    expect(r?.evidence.some((e) => e.type === "test")).toBe(true);
  });

  it("ignores obligations of a rejected decision or of a candidate that was not selected", async () => {
    const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q });
    const rejected = { ...m, decisions: m.decisions.map((d) => ({ ...d, status: "rejected" as const })) };
    expect((await run(rejected, [queuesIdempotency]))[0]).toMatchObject({ status: "unknown" });
    const other = { ...m, decisions: m.decisions.map((d) => ({ ...d, selected: "c2" })) };
    expect((await run(other, [queuesIdempotency]))[0]).toMatchObject({ status: "unknown" });
  });
});

describe("clean models", () => {
  it.each(["clean-d1-booking", "clean-queue-worker", "clean-flag", "clean-do"])("%s produces no fail from any heuristic rule", async (name) => {
    const rs = await run(heuristicModel(name), HEURISTIC_RULES);
    expect(rs.filter((r) => r.status === "fail")).toEqual([]);
    for (const r of rs) expect(r.status === "unknown" ? r.actions.length : 1).toBeGreaterThan(0);
  });

  it("gives every unknown result an action, in every fixture", async () => {
    for (const name of ["kv-booking-unlinked", "notify-queue", "d1-race-unlinked", "do-undeclared", "clean-flag"]) {
      const rs = await run(heuristicModel(name), HEURISTIC_RULES);
      expect(everyAction(rs.filter((r) => r.status === "unknown")).length, name).toBeGreaterThan(0);
    }
  });
});
