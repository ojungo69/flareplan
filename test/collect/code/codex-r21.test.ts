import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r21" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-21 destructuring default findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr21-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function scanQueue(name: string, indexTs: string) {
    const sub = join(dir, name);
    await mkdir(join(sub, "src"), { recursive: true });
    await writeFile(
      join(sub, "wrangler.jsonc"),
      JSON.stringify({ name, main: "src/index.ts", queues: { consumers: [{ queue: "jobs" }] } }),
    );
    await writeFile(join(sub, "src/index.ts"), indexTs);
    return buildCodeSnapshot(sub, SETTINGS, NOW);
  }

  function evalBatch(snap: Awaited<ReturnType<typeof scanQueue>>) {
    const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
    const base = heuristicModel("notify-queue");
    const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
    return queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
  }

  describe("R21-4 destructuring AssignmentPattern defaults in queue branchReachable", () => {
    it("counts destructuring default ack() when target property or array slot is statically undefined", async () => {
      const positiveCases: [string, string][] = [
        [
          "empty-object-default",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { done = msg.ack() } = {}; }",
        ],
        [
          "explicit-undefined-prop-default",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { done = msg.ack() } = { done: undefined }; }",
        ],
        [
          "other-prop-default",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { done = msg.ack() } = { other: 1 }; }",
        ],
        [
          "empty-array-default",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const [done = msg.ack()] = []; }",
        ],
        [
          "explicit-undefined-elem-default",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const [done = msg.ack()] = [undefined]; }",
        ],
      ];

      for (const [label, body] of positiveCases) {
        const snap = await scanQueue(
          `queue-destructure-pos-${label}`,
          `export default { async queue(batch: MessageBatch<unknown>) { ${body} } };\n`,
        );
        expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
        expect(evalBatch(snap), label).toEqual([]);
      }

      for (const [label, callExpr] of [
        ["param-omitted-nested-empty", "finish(msg)"],
        ["param-explicit-empty-obj", "finish(msg, {})"],
      ] as const) {
        const snap = await scanQueue(
          `queue-param-destructure-${label}`,
          [
            "function finish(m: Message<unknown>, { done = m.ack() }: { done?: unknown } = {}) { return done; }",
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
        expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
        expect(evalBatch(snap), label).toEqual([]);
      }
    });

    it("refuses destructuring default ack() when property/slot is defined, inherited, mutated, or unknown", async () => {
      const negativeCases: [string, string][] = [
        [
          "defined-true-prop",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { done = msg.ack() } = { done: true }; }",
        ],
        [
          "defined-false-prop",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { done = msg.ack() } = { done: false }; }",
        ],
        [
          "inherited-object-prototype-prop",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { toString = msg.ack() } = {}; }",
        ],
        [
          "unknown-object-rhs",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const { done = msg.ack() } = env.OBJ; }",
        ],
        [
          "mutated-object-before-destructure",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const obj: Record<string, unknown> = {}; obj.done = true; const { done = msg.ack() } = obj; }",
        ],
        [
          "defined-array-elem",
          "for (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const [done = msg.ack()] = [true]; }",
        ],
        [
          "spread-before-array-elem",
          "declare const rest: unknown[];\nfor (const msg of batch.messages) { await fetch(\"https://hooks.example.invalid\", { body: String(msg.id) }); const [done = msg.ack()] = [...rest]; }",
        ],
      ];

      for (const [label, body] of negativeCases) {
        const snap = await scanQueue(
          `queue-destructure-neg-${label}`,
          `export default { async queue(batch: MessageBatch<unknown>, env: { OBJ: Record<string, unknown> }) { ${body} } };\n`,
        );
        expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(false);
        expect(evalBatch(snap), label).toMatchObject([{ status: "unknown" }]);
      }

      for (const [label, callExpr] of [
        ["param-nested-defined", "finish(msg, { done: true })"],
        ["param-nested-unknown", "finish(msg, env.OBJ)"],
      ] as const) {
        const snap = await scanQueue(
          `queue-param-destructure-${label}`,
          [
            "function finish(m: Message<unknown>, { done = m.ack() }: { done?: unknown } = {}) { return done; }",
            "export default {",
            "  async queue(batch: MessageBatch<unknown>, env: { OBJ: Record<string, unknown> }) {",
            "    for (const msg of batch.messages) {",
            '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
            `      ${callExpr};`,
            "    }",
            "  },",
            "};",
          ].join("\n"),
        );
        expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(false);
        expect(evalBatch(snap), label).toMatchObject([{ status: "unknown" }]);
      }
    });
  });
});
