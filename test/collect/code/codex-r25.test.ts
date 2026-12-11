import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted, configEntrypoints, factReachability } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration, doClassUntrusted } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T03:00:00.000Z";
const SETTINGS = { project: "codex-r25" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-25 entrypoint path, queue labeled-break, and DO re-export attribution findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr25-"));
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

  describe("R25-2 does not coerce absolute main or migrations_dir paths relative to configDir", () => {
    it("preserves /deployment/prod.ts as outside_root instead of resolving apps/api/deployment/prod.ts across snapshot and rules", async () => {
      const sub = join(dir, "abs-env-main");
      await writeFiles(sub, {
        "apps/api/wrangler.jsonc": JSON.stringify({
          name: "api",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "DO_PROD", class_name: "ProdDO" }] },
          exports: { ProdDO: { type: "durable-object", state: "created", storage: "sqlite" } },
          env: {
            production: {
              main: "/deployment/prod.ts",
              kv_namespaces: [{ binding: "PROD_CACHE", id: "00000000000000000000000000000001" }],
              durable_objects: { bindings: [{ name: "DO_PROD", class_name: "ProdDO" }] },
              exports: { ProdDO: { type: "durable-object", state: "created", storage: "sqlite" } },
              vars: { TTL_SECONDS: "120" },
            },
          },
        }),
        "apps/api/src/index.ts": [
          "export class ProdDO {}",
          "export default { async fetch() { return new Response('ok'); } };",
        ].join("\n"),
        "apps/api/deployment/prod.ts": [
          "export class ProdDO {}",
          "export default {",
          "  async fetch(_req: Request, env: { PROD_CACHE: KVNamespace }) {",
          '    const v = await env.PROD_CACHE.get("flag", { cacheTtl: Number(env.TTL_SECONDS) });',
          "    return new Response(String(v));",
          "  },",
          "};",
        ].join("\n"),
      });

      const cfgLoaded = await loadProjectConfig(sub, SETTINGS);
      expect(configEntrypoints(cfgLoaded.config)).toEqual(["apps/api/src/index.ts", "/deployment/prod.ts"]);

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.scope.examined).not.toContain("apps/api/deployment/prod.ts");
      expect(snap.scope.not_examined).toContainEqual({ item: "apps/api/wrangler.jsonc#environments[1].main", reason: "outside_root" });
      expect(codeSnapshotUntrusted(snap)).toContainEqual({
        source: "apps/api/wrangler.jsonc#environments[1].main",
        provenance: "observed",
        text: "/deployment/prod.ts",
      });

      const mDet = detModel({ config: snap.config!, code: snap });
      const bRes = bindingDeclaredVsUsed.evaluate(mDet);
      expect(bRes.some((r) => r.subject === "production.PROD_CACHE" && r.status === "pass")).toBe(false);

      const doRes = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap.config!, code: snap });
      expect(doRes).toContainEqual(
        expect.objectContaining({
          subject: "environments[1].durable_objects.bindings[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
        }),
      );
    });

    it("does not attribute production TTL vars when apps/api/src/index.ts imports ../deployment/prod.ts", async () => {
      const sub = join(dir, "abs-env-main-imported");
      await writeFiles(sub, {
        "apps/api/wrangler.jsonc": JSON.stringify({
          name: "api",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          vars: { FLAG_TTL: "30" },
          env: {
            production: {
              main: "/deployment/prod.ts",
              kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000002" }],
              vars: { FLAG_TTL: "300" },
            },
          },
        }),
        "apps/api/src/index.ts": [
          'import { readFlag } from "../deployment/prod.ts";',
          "export default { fetch(_r: Request, env: any) { return readFlag(env); } };",
        ].join("\n"),
        "apps/api/deployment/prod.ts": [
          "export async function readFlag(env: { FLAGS: KVNamespace; FLAG_TTL: string }) {",
          '  return new Response(String(await env.FLAGS.get("k", { cacheTtl: Number(env.FLAG_TTL) })));',
          "}",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const kvRead = ofKind(snap.facts, "kv.flag-read")[0]!;
      expect(factReachability(snap, kvRead).usedBy).toEqual(["apps/api/src/index.ts"]);

      const base = heuristicModel("flag-short");
      const req = {
        ...base.requirements[0]!,
        input: { ...base.requirements[0]!.input, semantics: { max_propagation_seconds: 60 }, links: { code: [kvRead.key] } },
      };
      // If production's TTL (300s) were wrongly matched via apps/api/deployment/prod.ts, this would fail instead of unknown.
      const res = kvFlagPropagation.evaluate({ ...base, config: snap.config!, code: snap, requirements: [req] });
      expect(res).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      ["Windows drive backslash", "C:\\deployment\\prod.ts", "C:/deployment/prod.ts"],
      ["Windows drive with dotdot", "C:/../deployment/prod.ts", "C:/deployment/prod.ts"],
      ["leading backslash root", "\\deployment\\prod.ts", "/deployment/prod.ts"],
    ])("preserves %s env.production.main as outside_root without reading apps/api/deployment/prod.ts", async (_label, rawMain, expectedItem) => {
      const sub = join(dir, `win-${expectedItem.replace(/\W+/g, "-")}`);
      await writeFiles(sub, {
        "apps/api/wrangler.jsonc": JSON.stringify({
          name: "api",
          main: "src/index.ts",
          env: {
            production: {
              main: rawMain,
              kv_namespaces: [{ binding: "PROD_CACHE", id: "00000000000000000000000000000001" }],
            },
          },
        }),
        "apps/api/src/index.ts": "export default { fetch() { return new Response('ok'); } };\n",
        "apps/api/deployment/prod.ts": 'export default { fetch() { return new Response("decoy"); } };\n',
      });

      const cfg = (await loadProjectConfig(sub, SETTINGS)).config;
      expect(configEntrypoints(cfg)).toEqual(["apps/api/src/index.ts", expectedItem]);

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.scope.examined).not.toContain("apps/api/deployment/prod.ts");
      expect(snap.scope.not_examined).toContainEqual({ item: "apps/api/wrangler.jsonc#environments[1].main", reason: "outside_root" });
      expect(codeSnapshotUntrusted(snap)).toContainEqual({
        source: "apps/api/wrangler.jsonc#environments[1].main",
        provenance: "observed",
        text: rawMain,
      });
    });

    it("preserves absolute migrations_dir as outside_root without reading apps/api subpath migrations", async () => {
      const sub = join(dir, "abs-migrations");
      await writeFiles(sub, {
        "apps/api/wrangler.jsonc": JSON.stringify({
          name: "api",
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: "/etc/migrations" }],
        }),
        "apps/api/etc/migrations/0001_init.sql": "CREATE TABLE slots (slot TEXT PRIMARY KEY, note TEXT);\n",
        "apps/api/src/index.ts": [
          "export async function claim(env: { DB: D1Database }, slot: string, note: string) {",
          '  if (await env.DB.prepare("SELECT slot FROM slots WHERE slot = ?").bind(slot).first()) return false;',
          '  const r = await env.DB.prepare("INSERT INTO slots (slot, note) VALUES (?, ?)").bind(slot, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.scope.not_examined).toContainEqual({ item: "/etc/migrations", reason: "outside_root" });
      expect(snap.unique_constraints).toEqual([]);
      const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
      expect(fact.mitigations).toEqual([]);
      const m = heuristicModel("d1-race-linked");
      m.requirements[0]!.input.links = { code: [fact.key] };
      // Not read, so not empty: unknown, never fail, and it asks for a directory the scan can read (decision 22).
      const [result] = d1CheckThenAct.evaluate({ ...m, config: snap.config!, code: snap });
      expect(result).toMatchObject({ status: "unknown" });
      expect(result!.actions.map((a) => [a.why.template, a.why.params])).toContainEqual(["d1_migrations_dir_partial", { env_index: 0, config_path: "d1_databases[0].migrations_dir" }]);
    });
  });

  describe("R25-3 recognizes ack reachable after a labeled break inside a block followed by throw", () => {
    it.each([
      [
        "labeled block with conditional break before throw",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      exit: {",
          "        if (ok) break exit;",
          '        throw new Error("boom");',
          "      }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "nested labeled break to outer block",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      outer: {",
          "        inner: {",
          "          if (ok) break outer;",
          '          throw new Error("boom");',
          "        }",
          "      }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try/finally where finally falls through after labeled break",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      exit: {",
          "        try {",
          "          if (ok) break exit;",
          '          throw new Error("boom");',
          "        } finally {",
          '          console.log("cleanup");',
          "        }",
          "      }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "labeled loop broken by labeled break before trailing throw",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      L: while (true) {",
          "        if (ok) break L;",
          '        throw new Error("boom");',
          "      }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "switch fallthrough after labeled break inside case",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, x: number, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      switch (x) {",
          "        case 1:",
          "          exit: { if (ok) break exit; throw new Error(\"boom\"); }",
          "        default:",
          "          m.ack();",
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("marks per_message_ack: true for %s", async (label, code) => {
      const snap = await scanQueue(`r25-ack-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(true);
      expect(evalBatch(snap), label).toEqual([]);
    });

    it.each([
      [
        "outer break skips ack inside inner labeled block",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      outer: {",
          "        inner: {",
          "          if (ok) break outer;",
          '          throw new Error("boom");',
          "        }",
          "        m.ack();",
          "      }",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "try/finally where finally throws overrides labeled break",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      exit: {",
          "        try {",
          "          if (ok) break exit;",
          '          throw new Error("boom");',
          "        } finally {",
          '          throw new Error("override");',
          "        }",
          "      }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
      [
        "labeled continue inside while(true) before throw cannot fall through to ack",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          "      L: while (true) {",
          "        if (ok) continue L;",
          '        throw new Error("boom");',
          "      }",
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      ],
    ])("keeps per_message_ack: false when %s", async (label, code) => {
      const snap = await scanQueue(`r25-noack-${label.replace(/\W+/g, "-")}`, code);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack, label).toBe(false);
      expect(evalBatch(snap), label).toMatchObject([{ status: "unknown" }]);
    });

    it("evaluates 30 nested labeled blocks quickly without blowup", async () => {
      const open = Array.from({ length: 30 }, (_, i) => `L${i}: { if (ok) break L${i};`).join(" ");
      const close = " }".repeat(30);
      const started = Date.now();
      const snap = await scanQueue(
        "r25-nested-labels-30",
        [
          "export default {",
          "  async queue(batch: MessageBatch<unknown>, env: { KV: KVNamespace }, ok: boolean) {",
          "    for (const m of batch.messages) {",
          '      await env.KV.put(m.id, "1");',
          `      ${open} throw new Error("boom");${close}`,
          "      m.ack();",
          "    }",
          "  },",
          "};",
        ].join("\n"),
      );
      expect(Date.now() - started).toBeLessThan(2000);
      expect(ofKind(snap.facts, "queue.consumer")[0]?.per_message_ack).toBe(true);
    });
  });

  describe("R25-4 attributes unresolved re-exports through local value bindings to the Worker entrypoint", () => {
    it("surfaces downstream named, star, and multi-hop unresolved re-exports in doClassUntrusted", async () => {
      const sub = join(dir, "do-value-reexport-untrusted");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "do-value-reexport",
          main: "src/index.ts",
          durable_objects: {
            bindings: [
              { name: "NAMED", class_name: "MyNamedDO" },
              { name: "STAR", class_name: "MyStarDO" },
              { name: "HOP2", class_name: "MyHop2DO" },
            ],
          },
          exports: {
            MyNamedDO: { type: "durable-object", state: "created", storage: "sqlite" },
            MyStarDO: { type: "durable-object", state: "created", storage: "sqlite" },
            MyHop2DO: { type: "durable-object", state: "created", storage: "sqlite" },
          },
        }),
        "src/index.ts": [
          'import { RemoteNamed, RemoteStar, Hop1 } from "./relay.ts";',
          "const LocalNamed = RemoteNamed;",
          "const LocalStar = RemoteStar;",
          "const LocalHop2 = Hop1;",
          "export { LocalNamed as MyNamedDO, LocalStar as MyStarDO, LocalHop2 as MyHop2DO };",
          'export default { fetch() { return new Response("ok"); } };',
        ].join("\n"),
        "src/relay.ts": [
          'import { Mid } from "./relay2.ts";',
          "const Hop1 = Mid;",
          'export { RemoteNamed } from "@pkg/do-named";',
          'export * from "@pkg/do-star";',
          "export { Hop1 };",
        ].join("\n"),
        "src/relay2.ts": 'export { Mid } from "@pkg/do-hop2";\n',
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.unresolved_reexports).toEqual([
        { entry: "src/index.ts", file: "src/relay.ts", line: 3 },
        { entry: "src/index.ts", file: "src/relay.ts", line: 4 },
        { entry: "src/index.ts", file: "src/relay2.ts", line: 1 },
      ]);

      const m = { ...heuristicModel("clean-do"), config: snap.config!, code: snap };
      const results = doClassDeclaration.evaluate(m);
      const untrusted = doClassUntrusted(m, results.flatMap((r) => r.actions));
      expect(untrusted).toContainEqual({
        source: "code src/relay.ts:3#unresolved_reexport",
        provenance: "observed",
        text: "@pkg/do-named",
      });
      expect(untrusted).toContainEqual({
        source: "code src/relay.ts:4#unresolved_reexport",
        provenance: "observed",
        text: "@pkg/do-star",
      });
      expect(untrusted).toContainEqual({
        source: "code src/relay2.ts:1#unresolved_reexport",
        provenance: "observed",
        text: "@pkg/do-hop2",
      });
    });
  });
});
