import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r20" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-20 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr20-"));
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

  describe("R20-2 loop and destructuring writes in KV valueFlow", () => {
    const scanKv = async (name: string, indexTs: string) => {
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
      const fact = ofKind(snap.facts, "kv.flag-read")[0]!;
      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: {
          ...base.requirements[0]!.input,
          semantics: { ...base.requirements[0]!.input.semantics, max_propagation_seconds: 60 },
          links: { code: [fact.key] },
        },
      };
      return {
        fact,
        results: kvFlagPropagation.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] }),
      };
    };

    it("invalidates prior KV cacheTtl values across non-declaration for-of/for-in and destructuring assignments", async () => {
      const forOfAfter = await scanKv(
        "kv-for-of-after",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  let opts = { cacheTtl: Number("600") };',
          "  for (opts of [{ cacheTtl: 30 }]) {}",
          '  return await env.FLAGS.get("kill", opts);',
          "}",
        ].join("\n"),
      );
      expect(forOfAfter.fact.cache_ttl_seconds).toBeNull();
      expect(forOfAfter.results).toMatchObject([{ status: "unknown" }]);

      const forOfInside = await scanKv(
        "kv-for-of-inside",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  let opts = { cacheTtl: Number("600") };',
          "  for (opts of [{ cacheTtl: 30 }]) {",
          '    const v = await env.FLAGS.get("kill", opts);',
          "    if (v) return v;",
          "  }",
          "  return null;",
          "}",
        ].join("\n"),
      );
      expect(forOfInside.fact.cache_ttl_seconds).toBeNull();
      expect(forOfInside.results).toMatchObject([{ status: "unknown" }]);

      const destructuringObj = await scanKv(
        "kv-destructure-object",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  let opts = { cacheTtl: Number("600") };',
          "  ({ opts } = { opts: { cacheTtl: 30 } });",
          '  return await env.FLAGS.get("kill", opts);',
          "}",
        ].join("\n"),
      );
      expect(destructuringObj.fact.cache_ttl_seconds).toBeNull();
      expect(destructuringObj.results).toMatchObject([{ status: "unknown" }]);

      const destructuringArr = await scanKv(
        "kv-destructure-array",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  let opts = { cacheTtl: Number("600") };',
          "  ([opts] = [{ cacheTtl: 30 }]);",
          '  return await env.FLAGS.get("kill", opts);',
          "}",
        ].join("\n"),
      );
      expect(destructuringArr.fact.cache_ttl_seconds).toBeNull();
      expect(destructuringArr.results).toMatchObject([{ status: "unknown" }]);

      const destructuringProp = await scanKv(
        "kv-destructure-member",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  const opts = { cacheTtl: Number("600") };',
          "  ({ cacheTtl: opts.cacheTtl } = { cacheTtl: 30 });",
          '  return await env.FLAGS.get("kill", opts);',
          "}",
        ].join("\n"),
      );
      expect(destructuringProp.fact.cache_ttl_seconds).toBeNull();
      expect(destructuringProp.results).toMatchObject([{ status: "unknown" }]);

      const forOfProp = await scanKv(
        "kv-for-of-member",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  const opts = { cacheTtl: Number("600") };',
          "  for (opts.cacheTtl of [30]) {}",
          '  return await env.FLAGS.get("kill", opts);',
          "}",
        ].join("\n"),
      );
      expect(forOfProp.fact.cache_ttl_seconds).toBeNull();
      expect(forOfProp.results).toMatchObject([{ status: "unknown" }]);

      // Positive control: a read executed before a later for-of reassignment still resolves to 600s and fails.
      const beforeLoop = await scanKv(
        "kv-before-for-of",
        [
          "export async function isKilled(env: { FLAGS: KVNamespace }) {",
          '  let opts = { cacheTtl: Number("600") };',
          '  const v = await env.FLAGS.get("kill", opts);',
          "  for (opts of [{ cacheTtl: 30 }]) {}",
          "  return v;",
          "}",
        ].join("\n"),
      );
      expect(beforeLoop.fact.cache_ttl_seconds).toBe(600);
      expect(beforeLoop.results).toMatchObject([{ status: "fail" }]);
    });
  });

  const scanQueue = async (name: string, indexTs: string) => {
    const sub = join(dir, name);
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name,
        main: "src/index.ts",
        queues: { consumers: [{ queue: "jobs" }] },
      }),
      "src/index.ts": indexTs,
    });
    return buildCodeSnapshot(sub, SETTINGS, NOW);
  };

  const evalBatch = (snap: Awaited<ReturnType<typeof scanQueue>>) => {
    const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
    const base = heuristicModel("notify-queue");
    const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
    return queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
  };

  describe("R20-4 labeled break and continue in alwaysExits", () => {
    it("excludes unreachable ack() after labeled break/continue while keeping ack() after a labeled block or inside finally", async () => {
      const labeledBlockBreak = await scanQueue(
        "queue-labeled-block-break",
        [
          "function finish(m: Message<unknown>) {",
          "  done: {",
          "    break done;",
          "    m.ack();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(labeledBlockBreak.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(labeledBlockBreak)).toMatchObject([{ status: "unknown" }]);

      const outerLoopBreak = await scanQueue(
        "queue-outer-loop-break",
        [
          "function finish(m: Message<unknown>) {",
          "  outer: for (const x of [1]) {",
          "    {",
          "      if (x > 0) break outer;",
          "      else break outer;",
          "      m.ack();",
          "    }",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(outerLoopBreak.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(outerLoopBreak)).toMatchObject([{ status: "unknown" }]);

      const outerLoopContinue = await scanQueue(
        "queue-outer-loop-continue",
        [
          "function finish(m: Message<unknown>) {",
          "  outer: for (const _ of [1]) {",
          "    {",
          "      continue outer;",
          "      m.ack();",
          "    }",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(outerLoopContinue.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(outerLoopContinue)).toMatchObject([{ status: "unknown" }]);

      const nestedOuterBreak = await scanQueue(
        "queue-nested-label-break",
        [
          "function finish(m: Message<unknown>) {",
          "  outer: {",
          "    inner: {",
          "      break outer;",
          "    }",
          "    m.ack();",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(nestedOuterBreak.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(nestedOuterBreak)).toMatchObject([{ status: "unknown" }]);

      // Positive control: labeled break inside `done:` still reaches m.ack() after `done:`.
      const afterLabeledBlock = await scanQueue(
        "queue-after-labeled-block",
        [
          "function finish(m: Message<unknown>) {",
          "  done: {",
          "    break done;",
          "  }",
          "  m.ack();",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(afterLabeledBlock.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(afterLabeledBlock)).toEqual([]);

      // Positive control: `finally { m.ack(); }` still runs when `try { break done; }` jumps out.
      const finallyAck = await scanQueue(
        "queue-finally-after-labeled-break",
        [
          "function finish(m: Message<unknown>) {",
          "  done: {",
          "    try {",
          "      break done;",
          "    } finally {",
          "      m.ack();",
          "    }",
          "  }",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(finallyAck.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(finallyAck)).toEqual([]);
    });
  });

  describe("R20-5 declaration order for value-evaluated export default", () => {
    it("refuses uninitialized forward var/class default exports while keeping ordered defaults and live named bindings", async () => {
      const scanDo = async (name: string, roomTs: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
            exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
          }),
          "src/index.ts": [
            'export { default as Counter } from "./room";',
            'export default { fetch() { return new Response("ok"); } };',
          ].join("\n"),
          "src/room.ts": roomTs,
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        return {
          snap,
          results: doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap.config, code: snap }),
        };
      };

      const forwardVar = await scanDo(
        "do-default-forward-var",
        [
          'import { DurableObject } from "cloudflare:workers";',
          "export default Actual;",
          "var Actual = class extends DurableObject {};",
        ].join("\n"),
      );
      const forwardVarFact = ofKind(forwardVar.snap.facts, "do.class")[0]!;
      expect(forwardVarFact.exported_names ?? []).not.toContain("Counter");
      expect(forwardVar.results).toMatchObject([{ status: "unknown" }]);

      const forwardClass = await scanDo(
        "do-default-forward-class",
        [
          'import { DurableObject } from "cloudflare:workers";',
          "export default Actual;",
          "class Actual extends DurableObject {}",
        ].join("\n"),
      );
      const forwardClassFact = ofKind(forwardClass.snap.facts, "do.class")[0]!;
      expect(forwardClassFact.exported_names ?? []).not.toContain("Counter");
      expect(forwardClass.results).toMatchObject([{ status: "unknown" }]);

      // Positive control 1: initialized before `export default` -> confirmed.
      const ordered = await scanDo(
        "do-default-ordered",
        [
          'import { DurableObject } from "cloudflare:workers";',
          "var Actual = class extends DurableObject {};",
          "export default Actual;",
        ].join("\n"),
      );
      expect(ofKind(ordered.snap.facts, "do.class")[0]?.exported_names).toContain("Counter");
      expect(ordered.results).toMatchObject([{ status: "not_applicable" }]);

      // Positive control 2: `export { Actual as default }` is a live binding even before `var Actual = ...` -> confirmed.
      const liveBinding = await scanDo(
        "do-named-default-live",
        [
          'import { DurableObject } from "cloudflare:workers";',
          "export { Actual as default };",
          "var Actual = class extends DurableObject {};",
        ].join("\n"),
      );
      expect(ofKind(liveBinding.snap.facts, "do.class")[0]?.exported_names).toContain("Counter");
      expect(liveBinding.results).toMatchObject([{ status: "not_applicable" }]);
    });
  });

  describe("R20-6 parameter default AssignmentPattern reachability", () => {
    it("counts default parameter ack() only when omitted or proven undefined", async () => {
      const definedArg = await scanQueue(
        "queue-default-arg-defined",
        [
          "function finish(m: Message<unknown>, value = m.ack()) {",
          "  return value;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg, true);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(definedArg.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(definedArg)).toMatchObject([{ status: "unknown" }]);

      const unknownArg = await scanQueue(
        "queue-default-arg-unknown",
        [
          "function finish(m: Message<unknown>, value = m.ack()) {",
          "  return value;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { FLAG?: string }) {",
          "    const maybeFlag = Boolean(env.FLAG);",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg, maybeFlag);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(unknownArg.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(unknownArg)).toMatchObject([{ status: "unknown" }]);

      const nestedDestructureDefault = await scanQueue(
        "queue-default-nested-destructure",
        [
          "function finish(m: Message<unknown>, { ok = m.ack() }: { ok?: unknown } = {}) {",
          "  return ok;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      finish(msg, { ok: true });",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(nestedDestructureDefault.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(nestedDestructureDefault)).toMatchObject([{ status: "unknown" }]);

      // Separate memoization key check: an unawaited finish(msg) call must not poison finish(msg, true).
      const distinctKeys = await scanQueue(
        "queue-default-memo-distinct",
        [
          "async function finish(m: Message<unknown>, value = m.ack()) {",
          "  return value;",
          "}",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      Promise.resolve().then(() => finish(msg));",
          "      await finish(msg, true);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(distinctKeys.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(distinctKeys)).toMatchObject([{ status: "unknown" }]);

      // Positive controls: omitted argument and explicit undefined/void 0 run the default expression.
      for (const [label, callExpr] of [
        ["omitted", "finish(msg)"],
        ["undefined", "finish(msg, undefined)"],
        ["void0", "finish(msg, void 0)"],
      ] as const) {
        const ran = await scanQueue(
          `queue-default-${label}`,
          [
            "function finish(m: Message<unknown>, value = m.ack()) {",
            "  return value;",
            "}",
            "export default {",
            "  async queue(batch: MessageBatch<unknown>) {",
            "    for (const msg of batch.messages) {",
            '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
            `      ${callExpr};`,
            "    }",
            "  },",
            "};",
          ].join("\n"),
        );
        expect(ofKind(ran.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
        expect(evalBatch(ran), label).toEqual([]);
      }
    });
  });
});
