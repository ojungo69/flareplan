import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { replayExec } from "../../../src/collect/account/fixture.ts";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadModel } from "../../../src/core/engine.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { fixture, NOW, run, sandbox, writeUserConfig } from "../../protocol/helpers-15b.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

describe("Round 44 Queue and KV analysis", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-r44-"));
    await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify({
      name: "round-44",
      main: "index.ts",
      queues: { consumers: [{ queue: "jobs" }] },
      kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
    }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function scan(source: string) {
    await writeFile(join(dir, "index.ts"), source);
    return buildCodeSnapshot(dir, ProjectSettings.parse({ project: "round-44" }), NOW);
  }

  it.each([
    ["retry before explicit throw", "m.retry(); throw new Error('stop');", "ack", false],
    ["retry before a rejected await", "m.retry(); await fetch('https://example.invalid');", "ack", false],
    ["retry through a nested rethrow", "try { m.retry(); throw 1; } catch { throw 2; }", "ack", false],
    ["retry on the throwing branch", "if (m.body) { m.retry(); throw 1; } m.ack();", "ack", true],
    ["ack before explicit throw", "m.ack(); throw new Error('stop');", "retry", true],
    ["throw before retry", "throw new Error('stop'); m.retry();", "ack", true],
    ["retry before throw with no settlement in catch", "m.retry(); throw 1;", null, false],
  ])("tracks Queue settlement on the catch path for %s", async (_label, body, catchMethod, acked) => {
    const code = await scan(`
      ${catchMethod ? `function settle(m: Message) { m.${catchMethod}(); }` : ""}
      export default {
        async queue(batch: MessageBatch<unknown>) {
          for (const m of batch.messages) {
            await fetch("https://hooks.example.invalid", { method: "POST" });
            try { ${body} } catch { ${catchMethod ? "settle(m);" : ""} }
          }
        },
      };
    `);
    const consumer = code.facts.find((f) => f.kind === "queue.consumer");
    expect(consumer?.per_message_ack).toBe(acked);
    const results = queuesBatchRedelivery.evaluate({ ...heuristicModel("notify-queue"), config: code.config, code });
    expect(results.map((r) => r.status)).toEqual(acked ? [] : ["unknown"]);
  });

  async function assertKvCache(field: string, guard: string, clock: string, bound: number | undefined, status: "unknown" | "fail", beforeClock = "") {
    const code = await scan(`
      const cache = { at: 0, expires: 0, value: "off" };
      export default {
        async fetch(_req: Request, env: { FLAGS: KVNamespace }) {
          if (${guard}) return new Response(cache.value);
          cache.value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
          ${beforeClock}
          ${field} = ${clock};
          return new Response(cache.value);
        },
      };
    `);
    const fact = code.facts.find((f) => f.kind === "kv.flag-read");
    expect(fact?.cache_ttl_seconds).toBe(30);
    expect(fact?.cache_ms_max_ms).toBe(bound);
    const model = heuristicModel("flag-short");
    const requirement = model.requirements[0]!;
    const requirements = [{ ...requirement, input: {
      ...requirement.input,
      semantics: { max_propagation_seconds: 45 },
      links: { code: [fact!.key] },
    } }];
    expect(kvFlagPropagation.evaluate({ ...model, config: code.config, code, requirements }).map((r) => r.status)).toEqual([status]);
  }

  it.each([
    ["cache.at", "Date.now() - cache.at < 120_000", "performance.now()", undefined, "unknown"],
    ['cache["at"]', "Date.now() - cache.at < 120_000", "performance.now()", undefined, "unknown"],
    ["cache.at", "performance.now() - cache.at < 120_000", "Date.now()", undefined, "unknown"],
    ["cache.at", "Date.now() - cache.at < 120_000", "Date.now()", 120_000, "fail"],
    ["cache.at", "performance.now() - cache.at < 120_000", "performance.now()", 120_000, "fail"],
    ["cache.expires", "Date.now() < cache.expires", "Date.now() + 120_000", 120_000, "fail"],
    ["cache.expires", "Date.now() < cache.expires", "performance.now() + 120_000", undefined, "unknown"],
  ] as const)("checks the clock when assigning %s with %s and %s", assertKvCache);

  it("does not infer a cache bound when an alias writes a mismatched clock", async () => {
    await assertKvCache("alias.at", "Date.now() - cache.at < 120_000", "performance.now()", undefined, "unknown", `
      cache.at = Date.now();
      const alias = cache;
      alias.value = cache.value;
    `);
  });

  const terms = Array.from({ length: 64 }, () => "120_000");
  it.each([
    ["65 terms", `Math.min(${terms.join(", ")}, 1_000)`, undefined, "unknown"],
    ["65 terms inside a nested call", `Math.min(${terms.slice(0, 63).join(", ")}, Math.min(120_000, 1_000))`, undefined, "unknown"],
    ["64 terms", `Math.min(${terms.join(", ")})`, 120_000, "fail"],
    ["the 64th term caps the duration", `Math.min(${terms.slice(0, 63).join(", ")}, 1_000)`, 1_000, "unknown"],
  ] as const)("uses a complete Math.min with %s", async (_label, duration, bound, status) => {
    await assertKvCache("cache.at", `Date.now() - cache.at < ${duration}`, "Date.now()", bound, status);
  });
});

describe("Round 44 inspect JSON", () => {
  it.each(["code only", "account snapshot", "account action"])("keeps unexamined env mains in untrusted for %s", async (mode) => {
    const s = await sandbox();
    const missing = "src/missing; untrusted config text.ts";
    const unparsed = "./src/broken.ts";
    try {
      await writeUserConfig(s);
      if (mode === "account action") {
        await writeFile(join(s.repo, ".flareplan", "flareplan.yaml"), [
          "project: booking-app",
          "config: wrangler.jsonc",
          "environments:",
          "  staging: { account: staging, deployed: true }",
          "  production: { account: production, deployed: true }",
          "accounts:",
          "  staging: { cf_profile: staging }",
          "  production: { cf_profile: production }",
        ].join("\n"));
      }
      await writeFile(join(s.repo, "wrangler.jsonc"), JSON.stringify({
        name: "booking-api",
        main: "src/index.ts",
        ...(mode === "account snapshot" ? { account_id: "00000000000000000000000000000001" } : {}),
        env: { missing: { main: missing }, broken: { main: unparsed }, checked: { main: "./src/index.ts" }, inherited: {} },
      }));
      await writeFile(join(s.repo, "src/broken.ts"), "export const broken = ;");
      const { env, exit } = await run(s, mode === "code only" ? ["inspect"] : ["inspect", "--account"], replayExec(fixture("account/basic")));
      expect(exit).toBe(mode === "account action" ? 4 : 0);
      expect(env.results).toHaveLength(mode === "account snapshot" ? 2 : 1);
      expect(env.actions).toHaveLength(mode === "account action" ? 1 : 0);
      expect(env.results[0]).toMatchObject({
        config: { main: "src/index.ts", environments: expect.arrayContaining([
          expect.objectContaining({ name: "missing", main: null }),
          expect.objectContaining({ name: "broken", main: null }),
          expect.objectContaining({ name: "checked", main: "src/index.ts" }),
          expect.objectContaining({ name: "inherited", main: "src/index.ts" }),
        ]) },
      });
      expect(JSON.stringify(env.results)).not.toContain(missing);
      expect(JSON.stringify(env.results)).not.toContain(unparsed);
      expect(env.untrusted).toContainEqual({ source: "wrangler.jsonc#environments[1].main", provenance: "observed", text: missing });
      expect(env.untrusted).toContainEqual({ source: "wrangler.jsonc#environments[2].main", provenance: "observed", text: unparsed });
      expect(env.untrusted).toContainEqual({ source: "wrangler.jsonc#environments[3].main", provenance: "observed", text: "./src/index.ts" });
      const model = await loadModel(await s.root(), { now: NOW, account: null });
      expect(model.code.config?.environments.find((e) => e.name === "missing")?.main).toBe(missing);
    } finally {
      await s.cleanup();
    }
  });

  it("redacts unexamined top-level main and its inherited copies in the inspect result", async () => {
    const s = await sandbox();
    const missing = "src/missing-top-entry.ts";
    try {
      await writeUserConfig(s);
      await writeFile(join(s.repo, "wrangler.jsonc"), JSON.stringify({
        name: "booking-api", main: missing, env: { inherited: {}, checked: { main: "src/index.ts" } },
      }));
      const { env, exit } = await run(s, ["inspect"]);
      expect(exit).toBe(0);
      expect(env.results[0]).toMatchObject({
        config: { main: null, environments: expect.arrayContaining([
          expect.objectContaining({ name: "default", main: null }),
          expect.objectContaining({ name: "inherited", main: null }),
          expect.objectContaining({ name: "checked", main: "src/index.ts" }),
        ]) },
      });
      expect(JSON.stringify(env.results)).not.toContain(missing);
      expect(env.untrusted).toContainEqual({ source: "wrangler.jsonc#main", provenance: "observed", text: missing });
    } finally {
      await s.cleanup();
    }
  });
});
