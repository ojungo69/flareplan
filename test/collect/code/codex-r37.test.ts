import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { codeScanGaps } from "../../../src/rules/heuristic-support.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { fakeRunner, KV_SUBJECT, run, sandbox, seedDecision, writeUserConfig } from "../../protocol/helpers-15b.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T11:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r37" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-37 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr37-code-"));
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

  describe("R37-1 requires ack along every normal path of every side-effecting message loop", () => {
    async function evalQueue(name: string, indexCode: string) {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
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
        "helper with conditional ack called with dynamic flag",
        [
          "function finish(m: Message<unknown>, flag: boolean) { if (flag) m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<{ ok: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, msg.body.ok);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "direct if (cond) msg.ack() in loop",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ ok: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      if (msg.body.ok) msg.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "direct logical && conditional ack in loop",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ ok: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      msg.body.ok && msg.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "direct ternary with only consequent acking",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ ok: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      msg.body.ok ? msg.ack() : void 0;",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "unacked early continue after side effect",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ skip: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      if (msg.body.skip) continue;",
          "      msg.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "empty catch swallowing throw before ack",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ bad: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          "      try {",
          '        await env.KV.put("k", String(msg.id));',
          '        if (msg.body.bad) throw new Error("x");',
          "        msg.ack();",
          "      } catch {}",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "ack only in catch when try can succeed without throwing",
        [
          "declare const obj: { prop: string } | null;",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      try { const v = obj.prop; void v; } catch { msg.ack(); }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "switch without default only acking one case",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ kind: string }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      switch (msg.body.kind) {",
          '        case "a": msg.ack(); break;',
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "only retry() in catch with no ack() anywhere",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      try { await env.KV.put("k", String(msg.id)); throw new Error("x"); } catch { msg.retry(); }',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("refuses per_message_ack and flags batch-redelivery for %s", async (label, code) => {
      const { consumer, batchRes } = await evalQueue(`neg-${label.replace(/\W+/g, "-")}`, code);
      expect(consumer.per_message_ack, label).toBe(false);
      expect(batchRes, label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      [
        "helper that acks in both branches",
        [
          "function finish(m: Message<unknown>, flag: boolean) { if (flag) m.ack(); else m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<{ ok: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      finish(msg, msg.body.ok);",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "early continue after ack",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ skip: boolean }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          "      if (msg.body.skip) { msg.ack(); continue; }",
          '      await env.KV.put("k", String(msg.id));',
          "      msg.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try acks and catch explicitly retries",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      try { await env.KV.put("k", String(msg.id)); msg.ack(); } catch { msg.retry(); }',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try acks and catch acks",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      try { await env.KV.put("k", String(msg.id)); msg.ack(); } catch { msg.ack(); }',
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "exhaustive switch with all cases and default acking",
        [
          "export default {",
          "  async queue(batch: MessageBatch<{ kind: string }>, env: { KV: KVNamespace }) {",
          "    for (const msg of batch.messages) {",
          '      await env.KV.put("k", String(msg.id));',
          "      switch (msg.body.kind) {",
          '        case "a": msg.ack(); break;',
          "        default: msg.ack();",
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("preserves per_message_ack: true for %s", async (label, code) => {
      const { consumer, batchRes } = await evalQueue(`pos-${label.replace(/\W+/g, "-")}`, code);
      expect(consumer.per_message_ack, label).toBe(true);
      expect(batchRes, label).toEqual([]);
    });
  });

  describe("R37-2 treats unresolved sole main and outside_root gaps as blocking attest scan_gaps", () => {
    it("blocks attest when sole wrangler.toml main points to a home path and omits the home path", async () => {
      const macHomeMain = ["", "Users", "example-user", "outside", "index.ts"].join("/");
      const s = await sandbox("booking-kv");
      try {
        await rm(join(s.repo, "wrangler.jsonc"), { force: true });
        await writeFile(
          join(s.repo, "wrangler.toml"),
          [
            'name = "sole-home-main"',
            `main = "${macHomeMain}"`,
            'compatibility_date = "2026-11-01"',
            "[[kv_namespaces]]",
            'binding = "BOOKINGS"',
            'id = "00000000000000000000000000000001"',
          ].join("\n"),
        );
        const yamlPath = join(s.repo, ".flareplan/flareplan.yaml");
        await writeFile(yamlPath, (await readFile(yamlPath, "utf8")).replace("wrangler.jsonc", "wrangler.toml"));
        await writeUserConfig(s);

        const snap = await buildCodeSnapshot(s.repo, SETTINGS, NOW);
        expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.toml: unresolved main entrypoint", reason: "other" });
        expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.toml#main", reason: "outside_root" });
        const gaps = codeScanGaps(snap);
        expect(gaps.length).toBeGreaterThan(0);
        expect(gaps).toContain("wrangler.toml#main");
        expect(JSON.stringify(gaps)).not.toContain(macHomeMain);

        const { decision, obligation } = await seedDecision(s, { subject: KV_SUBJECT });
        const attested = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
        expect(attested.exit).toBe(4);
        expect(attested.env.results[0]).toMatchObject({
          obligation: { id: obligation.id, status: "open", strength: "none" },
        });
        expect((attested.env.results[0] as { scan_gap_count: number }).scan_gap_count).toBeGreaterThanOrEqual(1);
        expect((attested.env.results[0] as { obligation: { last_run: Record<string, unknown> } }).obligation.last_run).not.toHaveProperty("code_digest");
        expect(attested.env.actions).toContainEqual(
          expect.objectContaining({
            kind: "ask_user",
            why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
          }),
        );

        const explained = await run(s, ["explain", decision.id]);
        expect((explained.env.results[0] as { open_obligations: string[] }).open_obligations).toEqual([obligation.id]);
        expect(explained.env.actions).toContainEqual(
          expect.objectContaining({
            kind: "ask_user",
            why: expect.objectContaining({ template: "obligation_code_scan_incomplete" }),
          }),
        );
      } finally {
        await s.cleanup();
      }
    });

    it("records unresolved main entrypoint and scan gap for dynamic sole main and outside_root migrations_dir", async () => {
      const subDyn = join(dir, "dyn-sole-main");
      await writeFiles(subDyn, {
        "cloudflare.config.ts": [
          "function getEntry() { return 'src/index.ts'; }",
          "const entry = getEntry();",
          'export default { name: "dyn", main: entry };',
        ].join("\n"),
        "src/index.ts": "export default { fetch() { return new Response('ok'); } };\n",
      });
      const dynSnap = await buildCodeSnapshot(subDyn, SETTINGS, NOW);
      expect(dynSnap.scope.not_examined).toContainEqual({ item: "cloudflare.config.ts: unresolved main entrypoint", reason: "other" });
      expect(codeScanGaps(dynSnap)).toContain("cloudflare.config.ts");

      const macHomeDir = ["", "Users", "example-user", "migrations"].join("/");
      const subMig = join(dir, "home-migrations-dir");
      await writeFiles(subMig, {
        "wrangler.jsonc": JSON.stringify({
          name: "home-migrations",
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: macHomeDir }],
        }),
        "src/index.ts": "export default { fetch() { return new Response('ok'); } };\n",
      });
      const migSnap = await buildCodeSnapshot(subMig, SETTINGS, NOW);
      // Decision 21 lists the unread field, so the gap names it.
      expect(migSnap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#d1_databases.migrations_dir", reason: "outside_root" });
      expect(codeScanGaps(migSnap)).toContain("wrangler.jsonc#d1_databases.migrations_dir");
    });
  });

  describe("R37-5 isolates raw inline type import specifiers from scope.not_examined into untrusted[]", () => {
    it("separates inline type import specifiers into codeSnapshotUntrusted and inspect env.untrusted", async () => {
      const s = await sandbox("booking-kv");
      try {
        await writeFile(
          join(s.repo, "wrangler.jsonc"),
          JSON.stringify({
            name: "inline-type-untrusted",
            main: "src/index.ts",
            kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          }),
        );
        await writeFile(join(s.repo, "tsconfig.json"), JSON.stringify({ extends: "@cloudflare/workers-tsconfig" }));
        await writeFile(join(s.repo, "src/register.ts"), "export type T = { ok: boolean };\n");
        await writeFile(
          join(s.repo, "src/index.ts"),
          [
            'import { type T } from "./sub/../register";',
            "export const v: T = { ok: true };",
            "export default { fetch() { return new Response('ok'); } };",
          ].join("\n"),
        );

        const snap = await buildCodeSnapshot(s.repo, SETTINGS, NOW);
        expect(snap.scope.not_examined).toContainEqual({
          item: "src/index.ts: inline type import erasure unknown",
          reason: "other",
        });
        expect(JSON.stringify(snap.scope.not_examined)).not.toContain("./sub/../register");
        expect(codeSnapshotUntrusted(snap)).toContainEqual({
          source: "code src/index.ts#inline_type_import",
          provenance: "observed",
          text: "./sub/../register",
        });

        const inspected = await run(s, ["inspect"]);
        expect(JSON.stringify(inspected.env.results)).not.toContain("./sub/../register");
        expect(inspected.env.untrusted).toContainEqual({
          source: "code src/index.ts#inline_type_import",
          provenance: "observed",
          text: "./sub/../register",
        });
      } finally {
        await s.cleanup();
      }
    });
  });
});
