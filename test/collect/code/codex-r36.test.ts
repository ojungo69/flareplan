import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T10:15:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r36" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-36 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr36-code-"));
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

  describe("R36-1 does not count ack in switch clauses unreachable past an always-throwing case test expression", () => {
    async function evalQueue(name: string, indexCode: string) {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          queues: { consumers: [{ queue: "jobs" }] },
        }),
        "src/index.ts": indexCode,
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
      const m = heuristicModel("notify-queue");
      const batchRes = queuesBatchRedelivery.evaluate({ ...m, config: snap.config!, code: snap });
      return { consumer, batchRes };
    }

    it.each([
      [
        "Case A: inline IIFE throwing case expression before ok ack case",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<{ kind?: string }>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      switch (msg.body.kind) {",
          '        case (() => { throw new Error("boom"); })(): break;',
          '        case "ok": finish(msg); break;',
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "Case B: declared throwing helper in middle case before later ack case",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          'function thrower(): string { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<{ kind?: string }>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      switch (msg.body.kind) {",
          '        case "a": break;',
          "        case thrower(): break;",
          '        case "b": finish(msg); break;',
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "Case C: default clause lexically before always-throwing case test expression",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          'function thrower(): string { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<{ kind?: string }>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      switch (msg.body.kind) {",
          "        default: finish(msg); break;",
          "        case thrower(): break;",
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "Case D: statement following always-throwing switch with default after throwing case",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          'function thrower(): string { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<{ kind?: string }>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      switch (msg.body.kind) {",
          "        case thrower(): break;",
          "        default: break;",
          "      }",
          "      finish(msg);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("refuses per_message_ack when unreachable past throwing case (%s)", async (label, code) => {
      const { consumer, batchRes } = await evalQueue(label.replace(/\W+/g, "-").slice(0, 32), code);
      expect(consumer.per_message_ack, label).toBe(false);
      expect(batchRes.length, label).toBeGreaterThan(0);
    });

    it("positive control E: preserves per_message_ack on fall-through from earlier matching case past throwing case", async () => {
      const { consumer, batchRes } = await evalQueue(
        "switch-fallthrough-past-throw",
        [
          "function finish(m: Message<unknown>) { m.ack(); }",
          'function thrower(): string { throw new Error("boom"); }',
          "export default {",
          "  async queue(batch: MessageBatch<{ kind?: string }>) {",
          "    for (const msg of batch.messages) {",
          '      await fetch("https://hooks.example.invalid", { body: String(msg.id) });',
          "      switch (msg.body.kind) {",
          '        case "a":',
          "        case thrower():",
          "          finish(msg);",
          "          break;",
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(consumer.per_message_ack).toBe(true);
      expect(batchRes).toEqual([]);
    });
  });

  describe("R36-3 preserves literal backslashes in POSIX tsconfig and extends paths", () => {
    it("does not normalize backslashes into forward slashes on POSIX for tsconfig and extends", async () => {
      if (process.platform === "win32") return;

      const subDirect = join(dir, "posix-backslash-tsconfig");
      await writeFiles(subDirect, {
        "wrangler.jsonc": JSON.stringify({
          name: "posix-backslash-tsconfig",
          main: "src/index.ts",
          tsconfig: "configs\\tsconfig.json",
        }),
        "configs/tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function touch(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });

      const snapDirect = await buildCodeSnapshot(subDirect, SETTINGS, NOW);
      expect(snapDirect.files.map((f) => f.path)).not.toContain("configs/tsconfig.json");
      expect(snapDirect.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#tsconfig", reason: "other" });
      const kvDirect = ofKind(snapDirect.facts, "env.use").find((f) => f.binding === "KV");
      expect(factReachability(snapDirect, kvDirect!).possibleUsedByEnvs).toEqual([0]);
      expect(
        bindingDeclaredVsUsed
          .evaluate(detModel({ config: snapDirect.config!, code: snapDirect }))
          .find((r) => r.subject === "default.KV"),
      ).toMatchObject({
        status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "inline_type_import_unknown" }) })],
      });

      const subExtends = join(dir, "posix-backslash-extends");
      await writeFiles(subExtends, {
        "wrangler.jsonc": JSON.stringify({
          name: "posix-backslash-extends",
          main: "src/index.ts",
        }),
        "tsconfig.json": JSON.stringify({ extends: "./configs\\base.json" }),
        "configs/base.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function touch(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });

      const snapExtends = await buildCodeSnapshot(subExtends, SETTINGS, NOW);
      expect(snapExtends.files.map((f) => f.path)).not.toContain("configs/base.json");
      expect(snapExtends.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends", reason: "other" });
      const kvExtends = ofKind(snapExtends.facts, "env.use").find((f) => f.binding === "KV");
      expect(factReachability(snapExtends, kvExtends!).possibleUsedByEnvs).toEqual([0]);
    });
  });
});
