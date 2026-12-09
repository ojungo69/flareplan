import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, configEntrypoints, factReachability } from "../../../src/collect/code/snapshot.ts";
import { CodeSnapshot } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { NOW, run, sandbox } from "../../protocol/helpers-15b.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

describe("R52-1 follows break and continue to their targets", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr52-"));
    await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify({
      name: "codex-r52",
      main: "index.ts",
      kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
    }));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function expectCache(beforeGuard: string, status: "fail" | "unknown", bound: number | undefined) {
    await writeFile(join(dir, "index.ts"), `
      const cache = { expires: 0, value: "off" };
      export default {
        async fetch(req, env) {
          ${beforeGuard}
          if (Date.now() < cache.expires) return new Response(cache.value);
          const value = await env.FLAGS.get("kill_switch", { cacheTtl: 30 }) ?? "off";
          cache.value = value;
          cache.expires = Date.now() + 120_000;
          return new Response(value);
        },
      };
    `);
    const code = await buildCodeSnapshot(dir, ProjectSettings.parse({ project: "codex-r52" }), NOW);
    const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
    expect(fact).toMatchObject({ cache_ttl_seconds: 30 });
    expect(factReachability(code, fact).usedByEnvs).toEqual([0]);
    const model = heuristicModel("flag-short");
    const requirement = model.requirements[0]!;
    const results = kvFlagPropagation.evaluate({
      ...model,
      config: code.config,
      code,
      requirements: [{
        ...requirement,
        input: { ...requirement.input, semantics: { max_propagation_seconds: 90 }, links: { code: [fact.key] } },
      }],
    });
    expect(results.map((r) => r.status)).toEqual([status]);
    expect(fact.cache_ms_max_ms).toBe(bound);
  }

  it.each([
    ["a conditional break from a labeled block", 'done: { if (req.headers.get("x")) break done; return new Response("early"); }'],
    ["a conditional break from a do loop", 'do { if (req.headers.get("x")) break; return new Response("early"); } while (false);'],
    ["a continue to a false do loop test", 'do { if (req.headers.get("x")) continue; return new Response("early"); } while (false);'],
    ["a labeled continue to a false do loop test", 'outer: do { if (req.headers.get("x")) continue outer; return new Response("early"); } while (false);'],
    ["a continue through two labels on the same loop", 'outer: inner: do { if (req.headers.get("x")) continue outer; return new Response("early"); } while (false);'],
    ["a labeled break through a while loop", 'outer: { while (req.headers.get("x")) { if (req.headers.get("y")) break outer; } return new Response("early"); }'],
    ["a continue through a switch to a false do loop test", 'do { switch (req.headers.get("x")) { case "go": continue; } return new Response("early"); } while (false);'],
    ["a labeled break through a normal finally", 'outer: { try { if (req.headers.get("x")) break outer; return new Response("early"); } finally {} }'],
    ["a labeled break from a catch", 'outer: { try { throw new Error("early"); } catch { if (req.headers.get("x")) break outer; return new Response("early"); } }'],
    ["a conditional labeled break from a finally", 'outer: try { return new Response("early"); } finally { if (req.headers.get("x")) break outer; }'],
  ])("reports the cache delay after %s", async (_label, beforeGuard) => {
    await expectCache(beforeGuard, "fail", 120_000);
  });

  it.each([
    ["an unreachable labeled break", 'done: { return new Response("early"); if (req.headers.get("x")) break done; }'],
    ["a break to an inner label", 'outer: { inner: { if (req.headers.get("x")) break inner; return new Response("a"); } return new Response("b"); }'],
    ["an unconditional return from a do loop", 'do { return new Response("early"); } while (false);'],
    ["a continue to a true do loop test", 'do { if (req.headers.get("x")) continue; return new Response("early"); } while (true);'],
    ["a labeled continue to a true do loop test", 'outer: inner: do { if (req.headers.get("x")) continue outer; return new Response("early"); } while (true);'],
    ["a labeled break inside a false while loop", 'outer: { while (false) { break outer; } return new Response("early"); }'],
    ["a switch break inside a do loop", 'do { switch (req.headers.get("x")) { case "stop": break; } return new Response("early"); } while (false);'],
    ["a labeled break overridden by a return in finally", 'outer: try { if (req.headers.get("x")) break outer; } finally { return new Response("early"); }'],
  ])("keeps the cache delay unknown after %s", async (_label, beforeGuard) => {
    await expectCache(beforeGuard, "unknown", undefined);
  });
});

it("R52-2 reports examined mains relative to the nested config", async () => {
  const s = await sandbox();
  const configFile = "workers/orders/wrangler.jsonc";
  const worker = 'export default { fetch() { return new Response("ok"); } };';
  try {
    await Promise.all([
      mkdir(join(s.repo, "workers/orders/src"), { recursive: true }),
      mkdir(join(s.repo, "workers/shared"), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(s.repo, ".flareplan/flareplan.yaml"), `project: codex-r52\nconfig: ${configFile}\n`),
      writeFile(join(s.repo, configFile), JSON.stringify({
        name: "codex-r52",
        main: "src/index.ts",
        env: {
          staging: { main: "./unused/../src/worker.ts" },
          shared: { main: "../shared/worker.ts" },
          sharedRaw: { main: "./unused/../../shared/worker.ts" },
          inherited: {},
        },
      })),
      writeFile(join(s.repo, "workers/orders/src/index.ts"), worker),
      writeFile(join(s.repo, "workers/orders/src/worker.ts"), worker),
      writeFile(join(s.repo, "workers/shared/worker.ts"), worker),
    ]);

    const { env, exit } = await run(s, ["inspect"]);
    expect(exit).toBe(0);
    const { config } = CodeSnapshot.parse(env.results[0]);
    expect(config).toMatchObject({
      file: configFile,
      main: "src/index.ts",
      environments: [
        { name: "default", main: "src/index.ts" },
        { name: "staging", main: "src/worker.ts" },
        { name: "shared", main: "../shared/worker.ts" },
        { name: "sharedRaw", main: "../shared/worker.ts" },
        { name: "inherited", main: "src/index.ts" },
      ],
    });
    expect(configEntrypoints(config)).toEqual([
      "workers/orders/src/index.ts", "workers/orders/src/worker.ts", "workers/shared/worker.ts",
    ]);
    expect(JSON.stringify(env.results)).not.toContain("unused");
    expect(env.untrusted.filter(({ source }) => source.startsWith(`${configFile}#`) && source.endsWith("main"))).toEqual([
      { source: `${configFile}#environments[1].main`, provenance: "observed", text: "./unused/../src/worker.ts" },
      { source: `${configFile}#environments[3].main`, provenance: "observed", text: "./unused/../../shared/worker.ts" },
    ]);
  } finally {
    await s.cleanup();
  }
});
