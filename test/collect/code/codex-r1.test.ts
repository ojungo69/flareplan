import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-07T12:00:00.000Z";
const SETTINGS = { project: "codex-r1" };

describe("Codex round-1 findings: code scanner and rules", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr1-code-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFiles(files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(dir, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }
  }

  it("CR1-1 does not count a helper that acks batch.messages[0] as per-message ack for the loop variable", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "q-worker",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        queues: { consumers: [{ queue: "jobs" }] },
      }),
      "src/index.ts": [
        "function ackFirst(batch: MessageBatch, _msg: Message) {",
        "  batch.messages[0].ack();",
        "}",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const msg of batch.messages) {",
        '      await env.KV.put(msg.id, "1");',
        "      ackFirst(batch, msg);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const consumer = code.facts.find((f) => f.kind === "queue.consumer");
    expect(consumer).toBeDefined();
    expect(consumer?.kind === "queue.consumer" && consumer.per_message_ack).toBe(false);

    const loaded = await loadProjectConfig(dir, SETTINGS);
    const m = { ...heuristicModel("notify-queue"), config: loaded.config, code };
    const results = queuesBatchRedelivery.evaluate(m);
    expect(results.some((r) => r.status === "fail" || r.status === "unknown")).toBe(true);
  });

  it("CR1-1 still counts a helper chain that genuinely acks the loop message parameter", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "q-worker",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        queues: { consumers: [{ queue: "jobs" }] },
      }),
      "src/index.ts": [
        "function doAck(m: Message) { m.ack(); }",
        "function finish(_batch: MessageBatch, msg: Message) { doAck(msg); }",
        "export default {",
        "  async queue(batch: MessageBatch, env: { KV: KVNamespace }) {",
        "    for (const msg of batch.messages) {",
        '      await env.KV.put(msg.id, "1");',
        "      finish(batch, msg);",
        "    }",
        "  },",
        "};",
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const consumer = code.facts.find((f) => f.kind === "queue.consumer");
    expect(consumer?.kind === "queue.consumer" && consumer.per_message_ack).toBe(true);
  });

  it("CR1-6 propagates KV option object mutations through multi-hop alias chains", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "kv-worker",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
      }),
      "src/index.ts": [
        "export default {",
        "  async fetch(_req: Request, env: { FLAGS: KVNamespace }) {",
        '    const a: { cacheTtl: number } = { cacheTtl: Number("300") };',
        "    const b = a;",
        "    const c = b;",
        "    c.cacheTtl = 30;",
        '    const v = await env.FLAGS.get("flag", a);',
        '    return new Response(v ?? "");',
        "  },",
        "};",
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const flagRead = code.facts.find((f) => f.kind === "kv.flag-read");
    expect(flagRead).toBeDefined();
    expect(flagRead?.kind === "kv.flag-read" && flagRead.cache_ttl_seconds).toBeNull();

    const loaded = await loadProjectConfig(dir, SETTINGS);
    const base = heuristicModel("flag-short");
    const req = {
      ...base.requirements[0]!,
      input: {
        ...base.requirements[0]!.input,
        semantics: { ...base.requirements[0]!.input.semantics, max_propagation_seconds: 100 },
        links: { code: [flagRead!.key] },
      },
    };
    const results = kvFlagPropagation.evaluate({ ...base, config: loaded.config, code, requirements: [req] });
    expect(results.some((r) => r.status === "fail")).toBe(false);
  });

  it("CR1-7 does not treat namespace re-exports (`export * as objects`) as top-level DO class exports", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "do-ns",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "ROOMS", class_name: "Room" }] },
        exports: { Room: { type: "durable-object", state: "sqlite" } },
      }),
      "src/objects.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export class Room extends DurableObject {}",
      ].join("\n"),
      "src/index.ts": [
        'export * as objects from "./objects";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const cls = code.facts.find((f) => f.kind === "do.class" && f.class_name === "Room");
    expect(cls).toBeDefined();
    expect(cls?.kind === "do.class" && cls.exported_names).toBeUndefined();

    const loaded = await loadProjectConfig(dir, SETTINGS);
    const m = { ...heuristicModel("clean-do"), config: loaded.config, code };
    expect(doClassDeclaration.evaluate(m)).toMatchObject([{ status: "unknown" }]);
  });

  it("CR1-8 leaves conflicting star exports ambiguous while letting explicit exports and diamonds resolve", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "do-star",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "ROOMS", class_name: "Room" }] },
        exports: { Room: { type: "durable-object", state: "sqlite" } },
      }),
      "src/a.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export class Room extends DurableObject {}",
      ].join("\n"),
      "src/b.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export class Room extends DurableObject {}",
      ].join("\n"),
      "src/index.ts": [
        'export * from "./a";',
        'export * from "./b";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const conflictCode = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const conflictClasses = conflictCode.facts.filter((f) => f.kind === "do.class");
    expect(conflictClasses).toHaveLength(2);
    expect(conflictClasses.every((f) => f.kind === "do.class" && f.exported_names === undefined)).toBe(true);

    // Explicit re-export disambiguates the conflicting star exports.
    await writeFile(
      join(dir, "src/index.ts"),
      [
        'export * from "./a";',
        'export * from "./b";',
        'export { Room } from "./a";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    );
    const explicitCode = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const fromA = explicitCode.facts.find((f) => f.kind === "do.class" && f.loc.file === "src/a.ts");
    const fromB = explicitCode.facts.find((f) => f.kind === "do.class" && f.loc.file === "src/b.ts");
    expect(fromA?.kind === "do.class" && fromA.exported_names).toEqual(["Room"]);
    expect(fromB?.kind === "do.class" && fromB.exported_names).toBeUndefined();

    // Diamond star re-export of the exact same binding resolves unambiguously.
    await writeFiles({
      "src/shared.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export class Room extends DurableObject {}",
      ].join("\n"),
      "src/a.ts": 'export * from "./shared";\n',
      "src/b.ts": 'export * from "./shared";\n',
      "src/index.ts": [
        'export * from "./a";',
        'export * from "./b";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const diamondCode = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const shared = diamondCode.facts.find((f) => f.kind === "do.class" && f.loc.file === "src/shared.ts");
    expect(shared?.kind === "do.class" && shared.exported_names).toEqual(["Room"]);
  });

  it("CR1-9 resolves DO classes re-exported from default exports (`export { default as Room }` and default import)", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "do-default",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "ROOMS", class_name: "Room" }] },
        exports: { Room: { type: "durable-object", state: "sqlite" } },
      }),
      "src/room.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export default class Room extends DurableObject {}",
      ].join("\n"),
      "src/index.ts": [
        'export { default as Room } from "./room";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const cls = code.facts.find((f) => f.kind === "do.class" && f.class_name === "Room");
    expect(cls?.kind === "do.class" && cls.exported_names).toEqual(["Room"]);

    const loaded = await loadProjectConfig(dir, SETTINGS);
    const m = { ...heuristicModel("clean-do"), config: loaded.config, code };
    expect(doClassDeclaration.evaluate(m)).toMatchObject([{ status: "not_applicable", severity: "info" }]);

    // Also resolve `import Room from "./room"; export { Room };`.
    await writeFile(
      join(dir, "src/index.ts"),
      [
        'import Room from "./room";',
        "export { Room };",
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    );
    const code2 = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const cls2 = code2.facts.find((f) => f.kind === "do.class" && f.class_name === "Room");
    expect(cls2?.kind === "do.class" && cls2.exported_names).toEqual(["Room"]);
  });

  it("CR1-13 does not claim entrypoint 'does not export' when code scan is incomplete", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "do-partial",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "ROOMS", class_name: "Room" }] },
        exports: { Room: { type: "durable-object", state: "sqlite" } },
      }),
      "src/index.ts": [
        'export { Room } from "./unreadable-room";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    expect(code.scope.not_examined.length).toBeGreaterThan(0);
    const loaded = await loadProjectConfig(dir, SETTINGS);
    const m = { ...heuristicModel("clean-do"), config: loaded.config, code };
    const [r] = doClassDeclaration.evaluate(m);
    expect(r).toMatchObject({ status: "unknown" });
    expect(r!.message).not.toMatch(/does not export/i);
    expect(r!.message).toMatch(/not examined|could not be confirmed/i);
    expect(r!.actions[0]?.do.argv).toEqual(["flareplan", "inspect"]);
  });
});
