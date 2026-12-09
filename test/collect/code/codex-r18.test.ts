import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { whereConjuncts } from "../../../src/collect/code/sql.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel, withProof } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r18" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-18 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr18-"));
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

  describe("R18-1 WINDOW column vs WINDOW clause in outerWhere", () => {
    it("does not truncate WHERE at a column named window, while still stopping at a WINDOW clause", () => {
      expect(
        whereConjuncts("DELETE FROM reservations WHERE slot = 2 AND window = 0 OR slot = 1"),
      ).toMatchObject({
        hasWhere: true,
        allPinned: false,
        entries: [],
      });

      expect(whereConjuncts("DELETE FROM reservations WHERE slot = 2 AND window = 0")).toMatchObject({
        hasWhere: true,
        allPinned: true,
        entries: [
          ["slot", "2"],
          ["window", "0"],
        ],
      });

      expect(whereConjuncts("SELECT id FROM reservations WHERE slot = ? WINDOW w AS (PARTITION BY id)")).toMatchObject({
        hasWhere: true,
        allPinned: true,
        entries: [["slot", "?1"]],
      });

      expect(whereConjuncts('SELECT id FROM reservations WHERE slot = ? WINDOW "w" AS (PARTITION BY id)')).toMatchObject({
        hasWhere: true,
        allPinned: true,
        entries: [["slot", "?1"]],
      });
    });

    it("refuses disjoint intervening DELETE/UPDATE when OR follows a column named window", async () => {
      const scanAndEval = async (name: string, betweenSql: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
          }),
          "migrations/0001_init.sql":
            "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, window INTEGER NOT NULL DEFAULT 0);",
          "src/index.ts": [
            "async function cleanup(env: { DB: D1Database }) {",
            `  await env.DB.prepare(${JSON.stringify(betweenSql)}).run();`,
            "}",
            "export async function reserve(env: { DB: D1Database }) {",
            '  if (await env.DB.prepare("SELECT id FROM reservations WHERE slot = 1").first()) return false;',
            "  await cleanup(env);",
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO reservations (slot, window) VALUES (1, 0)").run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
        const m = heuristicModel("d1-race-linked");
        m.requirements[0]!.input.links = { code: [fact.key] };
        return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
      };

      const delOr = await scanAndEval(
        "window-col-delete-or",
        "DELETE FROM reservations WHERE slot = 2 AND window = 0 OR slot = 1",
      );
      expect(delOr.fact.mitigations).toEqual([]);
      expect(delOr.fact.intervening_clear_unknown).toBe(true);
      expect(delOr.results).toMatchObject([{ status: "unknown" }]);

      const updOr = await scanAndEval(
        "window-col-update-or",
        "UPDATE reservations SET slot = 9 WHERE slot = 2 AND window = 0 OR slot = 1",
      );
      expect(updOr.fact.mitigations).toEqual([]);
      expect(updOr.fact.intervening_clear_unknown).toBe(true);
      expect(updOr.results).toMatchObject([{ status: "unknown" }]);

      // Positive control: disjoint DELETE filtering on a column named window keeps unique_constraint mitigation.
      const disjoint = await scanAndEval(
        "window-col-delete-disjoint",
        "DELETE FROM reservations WHERE slot = 2 AND window = 0",
      );
      expect(disjoint.fact.mitigations).toContain("unique_constraint");
      expect(disjoint.fact.intervening_clear_unknown).toBeUndefined();
      expect(disjoint.results).toEqual([]);
    });
  });

  const scanQueue = async (name: string, indexTs: string) => {
    const sub = join(dir, name);
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name,
        main: "src/index.ts",
        kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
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

  describe("R18-2 overwritten or escaped helper .call / .apply", () => {
    it("refuses per_message_ack when .call/.apply is overwritten, globally patched, or escaped", async () => {
      const overwrittenCall = await scanQueue(
        "ack-overwritten-call",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "acknowledge.call = () => {};",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.call(null, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(overwrittenCall.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(overwrittenCall)).toMatchObject([{ status: "unknown" }]);

      const overwrittenApply = await scanQueue(
        "ack-overwritten-apply",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "acknowledge.apply = () => {};",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.apply(null, [msg]);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(overwrittenApply.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(overwrittenApply)).toMatchObject([{ status: "unknown" }]);

      const fnProtoPatched = await scanQueue(
        "fn-proto-patched",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "Function.prototype.call = () => {};",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.call(null, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(fnProtoPatched.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(fnProtoPatched)).toMatchObject([{ status: "unknown" }]);

      const escapedHelper = await scanQueue(
        "ack-escaped-helper",
        [
          'import { patch } from "./external";',
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "patch(acknowledge);",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.call(null, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(escapedHelper.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(escapedHelper)).toMatchObject([{ status: "unknown" }]);

      const exportedHelper = await scanQueue(
        "ack-exported-helper",
        [
          "export function acknowledge(m: Message<unknown>) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.call(null, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(exportedHelper.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(exportedHelper)).toMatchObject([{ status: "unknown" }]);

      const holderMember = await scanQueue(
        "ack-holder-member",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "const helper = { ack: acknowledge };",
          "acknowledge.call = () => {};",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      helper.ack.call(null, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(holderMember.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(holderMember)).toMatchObject([{ status: "unknown" }]);

      // Side effects inside an unconfirmed .call helper must still be tracked.
      const effectsKept = await scanQueue(
        "ack-overwritten-keeps-effects",
        [
          "async function acknowledge(m: Message<unknown>, env: { KV: KVNamespace }) {",
          '  await env.KV.put(m.id, "1");',
          "  m.ack();",
          "}",
          "acknowledge.call = async () => {};",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          "      await acknowledge.call(null, msg, env);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(effectsKept.facts, "queue.consumer")[0]).toMatchObject({
        per_message_ack: false,
        side_effects: expect.arrayContaining(["kv_write"]),
      });
      expect(evalBatch(effectsKept)).toMatchObject([{ status: "unknown" }]);

      // Positive control: clean unmutated, unescaped helper keeps per_message_ack: true.
      const clean = await scanQueue(
        "ack-clean-call-apply",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      if (batch.messages.length > 0) acknowledge.call(null, msg);",
          "      else acknowledge.apply(null, [msg]);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(clean.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
      expect(evalBatch(clean)).toEqual([]);
    });
  });

  describe("R18-3 leading SpreadElement in .call / .apply", () => {
    it("refuses per_message_ack when .call or .apply starts with a spread while keeping side effects", async () => {
      const callLeadingSpread = await scanQueue(
        "call-leading-spread",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "declare const prefix: unknown[];",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.call(...prefix, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(callLeadingSpread.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(callLeadingSpread)).toMatchObject([{ status: "unknown" }]);

      const applyLeadingSpread = await scanQueue(
        "apply-leading-spread",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "declare const pair: unknown[];",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.apply(...pair, [msg]);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(applyLeadingSpread.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(applyLeadingSpread)).toMatchObject([{ status: "unknown" }]);

      const callSecondSpread = await scanQueue(
        "call-second-spread",
        [
          "function acknowledge(m: Message<unknown>) { m.ack(); }",
          "declare const prefix: unknown[];",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put(msg.id, "1");',
          "      acknowledge.call(null, ...prefix, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(callSecondSpread.facts, "queue.consumer")[0]?.per_message_ack).toBe(false);
      expect(evalBatch(callSecondSpread)).toMatchObject([{ status: "unknown" }]);

      const spreadEffectsKept = await scanQueue(
        "spread-keeps-effects",
        [
          "async function acknowledge(m: Message<unknown>) {",
          '  await fetch("https://example.com");',
          "  m.ack();",
          "}",
          "declare const prefix: unknown[];",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          "      await acknowledge.call(...prefix, msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(ofKind(spreadEffectsKept.facts, "queue.consumer")[0]).toMatchObject({
        per_message_ack: false,
        side_effects: expect.arrayContaining(["external_fetch"]),
      });
      expect(evalBatch(spreadEffectsKept)).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R18-4 unrelated external re-exports must not block non-DO proof evaluation", () => {
    it("leaves not_examined clean for external re-exports when no DO export resolution needs them", async () => {
      // Case 4a & 4b: Queue worker without DO bindings + external re-exports.
      const subNoDo = join(dir, "queue-external-reexports");
      await writeFiles(subNoDo, {
        "wrangler.jsonc": JSON.stringify({
          name: "queue-reexports",
          main: "src/index.ts",
          queues: { consumers: [{ queue: "jobs" }] },
        }),
        "src/index.ts": [
          'export { z } from "zod";',
          'export * from "hono";',
          "export default {",
          "  async queue(batch: MessageBatch<unknown>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://example.invalid", { body: String(msg.id) });',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      });
      const snapNoDo = await buildCodeSnapshot(subNoDo, SETTINGS, NOW);
      expect(snapNoDo.scope.not_examined).toEqual([]);

      const consumer = ofKind(snapNoDo.facts, "queue.consumer")[0]!;
      const model = withProof(
        { ...heuristicModel("notify-queue"), config: snapNoDo.config, code: snapNoDo },
        { kind: "batch-partial-failure", subject: consumer.key },
      );
      expect(queuesBatchRedelivery.evaluate(model)).toMatchObject([
        { status: "pass", provenance: "tested", subject: consumer.key },
      ]);

      // Case 4c: Worker WITH local DO binding Counter locally exported alongside unrelated external re-exports.
      const subLocalDo = join(dir, "do-plus-external-reexports");
      await writeFiles(subLocalDo, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-plus-ext",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
        "src/index.ts": [
          'export { z } from "zod";',
          'export * from "hono";',
          'export { Counter } from "./counter";',
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
      });
      const snapLocalDo = await buildCodeSnapshot(subLocalDo, SETTINGS, NOW);
      expect(snapLocalDo.scope.not_examined).toEqual([]);
      expect(
        doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snapLocalDo.config, code: snapLocalDo })[0]?.status,
      ).toBe("not_applicable");

      // Case 4d: Multi-environment worker: default has no DO binding + export * from "hono"; staging binds local Counter.
      const subMultiEnv = join(dir, "multi-env-reexports");
      await writeFiles(subMultiEnv, {
        "wrangler.jsonc": JSON.stringify({
          name: "multi-env",
          main: "src/index.ts",
          env: {
            staging: {
              main: "src/staging.ts",
              durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
              exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
            },
          },
        }),
        "src/index.ts": 'export * from "hono";\nexport default { fetch() { return new Response("ok"); } };\n',
        "src/staging.ts":
          'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snapMultiEnv = await buildCodeSnapshot(subMultiEnv, SETTINGS, NOW);
      expect(snapMultiEnv.scope.not_examined).toEqual([]);
    });

    it("keeps reporting unresolved exports when a declared DO class resolution depends on them", async () => {
      const subStar = join(dir, "do-unresolved-star");
      await writeFiles(subStar, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-star",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/index.ts": 'export * from "unscanned-do-pkg";\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snapStar = await buildCodeSnapshot(subStar, SETTINGS, NOW);
      expect(snapStar.scope.not_examined).toContainEqual({ item: "src/index.ts: unresolved re-export (line 1)", reason: "other" });
      expect(JSON.stringify(snapStar.scope.not_examined)).not.toContain("unscanned-do-pkg");
      expect(
        doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snapStar.config, code: snapStar })[0],
      ).toMatchObject({
        status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
      });

      const subNamed = join(dir, "do-unresolved-named");
      await writeFiles(subNamed, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-named",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
        }),
        "src/index.ts": 'export { Counter } from "@acme/do";\nexport default { fetch() { return new Response("ok"); } };\n',
      });
      const snapNamed = await buildCodeSnapshot(subNamed, SETTINGS, NOW);
      expect(snapNamed.scope.not_examined).toContainEqual({ item: "src/index.ts: unresolved re-export (line 1)", reason: "other" });
      expect(JSON.stringify(snapNamed.scope.not_examined)).not.toContain("@acme/do");
      expect(
        doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snapNamed.config, code: snapNamed })[0],
      ).toMatchObject({
        status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
      });
    });
  });
});
