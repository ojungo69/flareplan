import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import { digestText } from "../../../src/core/canonical.ts";
import { AccountSnapshot } from "../../../src/core/schema/account.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { queuesConsumerDlq } from "../../../src/rules/queues-consumer-dlq.ts";
import { account as baseAccount, model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T04:00:00.000Z";
const SETTINGS = { project: "codex-r26" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-26 optional-chain ack & queue unresolved split findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr26-"));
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

  async function scanQueue(name: string, indexTs: string) {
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
  }

  function evalBatch(snap: Awaited<ReturnType<typeof scanQueue>>) {
    const consumer = ofKind(snap.facts, "queue.consumer")[0]!;
    const base = heuristicModel("notify-queue");
    const req = { ...base.requirements[0]!, input: { ...base.requirements[0]!.input, links: { code: [consumer.key] } } };
    return queuesBatchRedelivery.evaluate({ ...base, config: snap.config, code: snap, requirements: [req] });
  }

  describe("R26-1 does not count ack inside short-circuited optional-chain arguments or computed keys", () => {
    it.each([
      [
        "null optional computed property",
        [
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: Record<string, unknown> | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); disabled?.[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "undefined optional computed property",
        [
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: Record<string, unknown> | undefined = undefined;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); disabled?.[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "non-optional call after optional link",
        [
          "function ack(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: { fn(x: unknown): void } | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); disabled?.fn(ack(m)); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "optional direct call on null",
        [
          "function ack(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: ((x: unknown) => void) | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); disabled?.(ack(m)); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "multi-hop chain after optional link",
        [
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: { a: { b: Record<string, unknown> } } | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); disabled?.a.b[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "parenthesized short-circuiting chain with optional call",
        [
          "function ack(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: { fn?: (x: unknown) => void } | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); (disabled?.fn)?.(ack(m)); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "nested static-null object property",
        [
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const box: { inner: Record<string, unknown> | null } = { inner: null };",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); box.inner?.[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "direct m.ack() inside short-circuited chain argument",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: { foo(x: unknown): void } | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); disabled?.foo(m.ack()); }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "throwing member base before computed property",
        [
          "function fail(): Record<string, unknown> { throw new Error('boom'); }",
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); fail()[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("refuses per_message_ack for %s", async (label, code) => {
      const snap = await scanQueue(`r26-short-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(false);
      expect(evalBatch(snap), label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      [
        "non-nullish object optional computed property",
        [
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const obj: Record<string, unknown> = {};",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); obj?.[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "runtime-nullable object optional computed property",
        [
          "declare const maybeObj: Record<string, unknown> | null;",
          "function ack(m: Message) { m.ack(); return 'k'; }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); maybeObj?.[ack(m)]; }',
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "parenthesized chain breaks optional short-circuit before plain call",
        [
          "function ack(m: Message) { m.ack(); }",
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }) {",
          "    const disabled: { fn(x: unknown): void } | null = null;",
          '    for (const m of batch.messages) { await env.KV.put(m.id, "1"); (disabled?.fn)(ack(m)); }',
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("keeps per_message_ack: true when %s", async (label, code) => {
      const snap = await scanQueue(`r26-exec-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
      expect(evalBatch(snap), label).toEqual([]);
    });
  });

  describe("R26-3 separates unresolved queues.consumers from queues.producers for DLQ exemption", () => {
    it("exempts a DLQ-only consumer when queues.producers is literal [] and only consumers contain dynamic values", async () => {
      const sub = join(dir, "dlq-consumer-dynamic");
      await writeFiles(sub, {
        "cloudflare.config.ts": [
          "const retries = 5;",
          "export default {",
          '  name: "app",',
          "  queues: {",
          "    producers: [],",
          "    consumers: [",
          '      { queue: "jobs", dead_letter_queue: "jobs-dlq" },',
          '      { queue: "jobs-dlq" },',
          '      { queue: "other", max_retries: retries },',
          "    ],",
          "  },",
          "};",
        ].join("\n"),
      });
      const loaded = await loadProjectConfig(sub, SETTINGS);
      const cfg = loaded.config!;
      expect(cfg.environments[0]!.unresolved).toEqual([{ key: "queues.consumers", reason: expect.any(String) }]);

      const results = queuesConsumerDlq.evaluate({ ...heuristicModel("clean-queue-worker"), config: cfg });
      expect(results.some((r) => r.subject === "queues.consumers[1]")).toBe(false);
    });

    it("exempts a same-account staging DLQ consumer when default only has unresolved queues.consumers", async () => {
      const sub = join(dir, "dlq-cross-env");
      await writeFiles(sub, {
        "cloudflare.config.ts": [
          "const retries = 5;",
          "export default {",
          '  name: "app",',
          "  queues: {",
          "    producers: [],",
          '    consumers: [{ queue: "other", max_retries: retries }],',
          "  },",
          "  env: {",
          "    staging: {",
          "      queues: {",
          '        consumers: [{ queue: "jobs", dead_letter_queue: "jobs-dlq" }, { queue: "jobs-dlq" }],',
          "      },",
          "    },",
          "  },",
          "};",
        ].join("\n"),
      });
      const cfg = (await loadProjectConfig(sub, SETTINGS)).config!;
      const acct = digestText("acct-shared");
      cfg.environments[0]!.account_id_hash = acct;
      cfg.environments[1]!.account_id_hash = acct;

      const results = queuesConsumerDlq.evaluate({ ...heuristicModel("clean-queue-worker"), config: cfg });
      expect(results.some((r) => r.subject === "environments[1].queues.consumers[1]")).toBe(false);
    });

    it("records queues.consumers rather than queues when spread is followed by literal producers: []", async () => {
      const sub = join(dir, "dlq-spread-kept-producers");
      await writeFiles(sub, {
        "cloudflare.config.ts": [
          'const extra = { consumers: [{ queue: "other" }] };',
          "export default {",
          '  name: "app",',
          "  queues: {",
          "    ...extra,",
          "    producers: [],",
          "    consumers: [",
          '      { queue: "jobs", dead_letter_queue: "jobs-dlq" },',
          '      { queue: "jobs-dlq" },',
          "    ],",
          "  },",
          "};",
        ].join("\n"),
      });
      const cfg = (await loadProjectConfig(sub, SETTINGS)).config!;
      expect(cfg.environments[0]!.unresolved).toEqual([{ key: "queues.consumers", reason: expect.any(String) }]);

      const results = queuesConsumerDlq.evaluate({ ...heuristicModel("clean-queue-worker"), config: cfg });
      expect(results.some((r) => r.subject === "queues.consumers[1]")).toBe(false);
    });

    it("positive controls: still flags dlq_producers_unresolved and keeps binding.declared-vs-used unknown when producers are unresolved", async () => {
      const subProd = join(dir, "producers-dynamic");
      await writeFiles(subProd, {
        "cloudflare.config.ts": [
          'const dynQueue = "jobs-dlq";',
          "export default {",
          '  name: "app",',
          '  main: "src/index.ts",',
          "  queues: {",
          '    producers: [{ binding: "JOBS", queue: dynQueue }, { binding: "OUT", queue: "out" }],',
          "    consumers: [",
          '      { queue: "jobs", dead_letter_queue: "jobs-dlq" },',
          '      { queue: "jobs-dlq" },',
          "    ],",
          "  },",
          "  env: {",
          "    staging: {",
          '      worker_name: "app-staging",',
          '      name: "staging",',
          "      queues: {",
          '        producers: [{ binding: "OTHER", queue: dynQueue }],',
          "      },",
          "    },",
          "  },",
          "};",
        ].join("\n"),
        "src/index.ts": [
          "export default {",
          "  async fetch(_r: Request, env: { OUT: Queue }) {",
          '    await env.OUT.send("x");',
          "    return new Response('ok');",
          "  },",
          "};",
        ].join("\n"),
      });
      const cfg = (await loadProjectConfig(subProd, SETTINGS)).config!;
      expect(cfg.environments[0]!.unresolved).toContainEqual({ key: "queues.producers", reason: expect.any(String) });
      expect(cfg.environments[1]!.unresolved).toContainEqual({ key: "queues.producers", reason: expect.any(String) });

      const dlqRes = queuesConsumerDlq.evaluate({ ...heuristicModel("clean-queue-worker"), config: cfg });
      expect(dlqRes).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[1]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_producers_unresolved" }) })],
        }),
      );

      // In binding.declared-vs-used, a deployed staging env using top-level `OUT` when `queues.producers` in staging
      // is unresolved must be `unknown`, never `fail`.
      const snap = await buildCodeSnapshot(subProd, SETTINGS, NOW);
      const settings = ProjectSettings.parse({ project: "codex-r26", environments: { staging: { account: "main", deployed: true } } });
      const bRes = bindingDeclaredVsUsed.evaluate({
        ...detModel({ config: snap.config!, code: snap }),
        settings,
        account: AccountSnapshot.parse({ ...baseAccount, taken_at: NOW }),
      });
      expect(bRes).toContainEqual(expect.objectContaining({ subject: "staging.OUT", status: "unknown" }));
      expect(bRes.some((r) => r.subject === "staging.OUT" && r.status === "fail")).toBe(false);

      const subSpread = join(dir, "spread-no-producers-kept");
      await writeFiles(subSpread, {
        "cloudflare.config.ts": [
          'const extra = { producers: [{ binding: "P", queue: "jobs-dlq" }] };',
          "export default {",
          '  name: "app",',
          "  queues: {",
          "    ...extra,",
          "    consumers: [",
          '      { queue: "jobs", dead_letter_queue: "jobs-dlq" },',
          '      { queue: "jobs-dlq" },',
          "    ],",
          "  },",
          "};",
        ].join("\n"),
      });
      const spreadCfg = (await loadProjectConfig(subSpread, SETTINGS)).config!;
      expect(spreadCfg.environments[0]!.unresolved).toContainEqual({ key: "queues", reason: expect.any(String) });
      const spreadRes = queuesConsumerDlq.evaluate({ ...heuristicModel("clean-queue-worker"), config: spreadCfg });
      expect(spreadRes).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[1]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_producers_unresolved" }) })],
        }),
      );
    });
  });
});
