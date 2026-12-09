import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { queuesBatchRedelivery } from "../../../src/rules/queues-batch-redelivery.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T12:00:00.000Z";
const SETTINGS = ProjectSettings.parse({
  project: "example-worker", environments: { staging: { account: "example-account", deployed: true } },
});
const KV = [{ binding: "KV", id: "00000000000000000000000000000001" }];

describe("Codex round-54 findings", () => {
  let repo: string;
  beforeEach(async () => { repo = await mkdtemp(join(tmpdir(), "fp-cr54-")); });
  afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

  async function snapshot(config: object, files: Record<string, string>) {
    await Promise.all(Object.entries({
      "wrangler.jsonc": JSON.stringify({ name: "example-worker", main: "src/index.ts", ...config }),
      ...files,
    }).map(async ([file, content]) => {
      const target = join(repo, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content);
    }));
    return buildCodeSnapshot(repo, SETTINGS, NOW);
  }

  describe("imports used only as types in a named environment", () => {
    it.each([
      { label: "default compiler options", tsconfig: "{}", status: undefined, envs: [0], possible: undefined },
      { label: "an unused specifier next to a type reference", tsconfig: "{}", specifier: "Shape, Extra", status: undefined, envs: [0], possible: undefined },
      { label: "no local tsconfig", tsconfig: undefined, status: "unknown", envs: [0], possible: [1] },
      { label: "unreadable compiler options", tsconfig: "{", status: "unknown", envs: [0], possible: [1] },
      { label: "verbatim module syntax", tsconfig: '{"compilerOptions":{"verbatimModuleSyntax":true}}', status: "fail", envs: [0, 1], possible: undefined },
      { label: "preserved value imports", tsconfig: '{"compilerOptions":{"preserveValueImports":true}}', status: "fail", envs: [0, 1], possible: undefined },
      { label: "only inline type imports with preserved value imports", tsconfig: '{"compilerOptions":{"preserveValueImports":true}}', specifier: "type Shape", status: undefined, envs: [0], possible: undefined },
      { label: "a runtime class reference", tsconfig: undefined, runtime: "export class Extra extends Shape {}", status: "fail", envs: [0, 1], possible: undefined },
      { label: "a JSX component reference", tsconfig: undefined, runtime: "export const view = <Shape />;", status: "fail", envs: [0, 1], possible: undefined },
      { label: "a potentially implicit JSX factory", tsconfig: "{}", runtime: "export const view = <div />;", status: "unknown", envs: [0], possible: [1] },
      { label: "a value reached through a namespace alias", tsconfig: "{}", namespace: true, runtime: "import Alias = Shape.Shape; export const value = Alias;", status: "unknown", envs: [0], possible: [1] },
      { label: "an exported value alias", tsconfig: "{}", namespace: true, runtime: "export namespace Api { export import Alias = Shape.Shape; }", status: "fail", envs: [0, 1], possible: undefined },
    ])("uses the appropriate runtime reachability with $label", async ({ tsconfig, specifier, runtime, namespace, status, envs, possible }) => {
      const binding = namespace ? "* as Shape" : `{ ${specifier ?? "Shape"} }`;
      const code = await snapshot({ kv_namespaces: KV, env: { staging: { main: "src/staging.tsx" } } }, {
        "src/index.ts": 'import "./library";',
        "src/staging.tsx": `import ${binding} from "./library"; export type Result = { item: ${namespace ? "Shape.Shape" : "Shape"} }; ${runtime ?? ""}`,
        "src/library.ts": 'export class Shape {} export const Extra = 1; export function load(env: { KV: KVNamespace }) { return env.KV.get("flag"); }',
        ...(tsconfig === undefined ? {} : { "tsconfig.json": tsconfig }),
      });
      const fact = code.facts.find((f) => f.kind === "env.use")!;
      expect(factReachability(code, fact).usedByEnvs).toEqual(envs);
      expect(factReachability(code, fact).possibleUsedByEnvs).toEqual(possible);
      const results = bindingDeclaredVsUsed.evaluate({ ...heuristicModel("flag-short"), config: code.config, code, settings: SETTINGS });
      expect(results.find((r) => r.subject === "staging.KV")?.status).toBe(status);
    });
  });

  describe("KV cache refresh", () => {
    it.each([
      { label: "a synchronous reset to null", store: "cache.value = value;", invalidate: "cache.value = null;", app: undefined },
      { label: "read-only enumeration", setup: "Object.keys(cache);", store: "cache.value = value;", invalidate: "cache.value = null;", app: undefined },
      { label: "an own-key check", setup: 'Object.hasOwn(cache, "value");', store: "cache.value = value;", invalidate: "cache.value = null;", app: undefined },
      { label: "a reset using Object.assign", store: "cache.value = value;", invalidate: "Object.assign(cache, { value: null });", app: undefined },
      { label: "an unconditional block", store: "cache.value = value;", invalidate: "{ cache.value = null; }", app: undefined },
      { label: "a statically true reset condition", store: "cache.value = value;", invalidate: "if (true) cache.value = null;", app: undefined },
      { label: "deletion after Object.assign", store: "Object.assign(cache, { value });", invalidate: "delete cache.value;", app: undefined },
      { label: "a nonconfigurable value", setup: 'Object.defineProperty(cache, "value", { configurable: false });', store: "cache.value = value;", invalidate: "delete cache.value;", app: 120_000 },
      { label: "a sealed cache", setup: "Object.seal(cache);", store: "cache.value = value;", invalidate: "delete cache.value;", app: 120_000 },
      { label: "a sealed Object.assign result", setup: "Object.seal(Object.assign(cache, { marker: 0 }));", store: "cache.value = value;", invalidate: "delete cache.value;", app: 120_000 },
      { label: "a sealed sequence result", setup: "Object.seal((0, cache));", store: "cache.value = value;", invalidate: "delete cache.value;", app: 120_000 },
      { label: "a throwing setter before invalidation", setup: 'Object.defineProperty(cache, "marker", { set() { throw new Error("marker"); } });', store: "cache.value = value;", invalidate: "Object.assign(cache, { marker: 0, value: null });", app: 120_000 },
      { label: "a reset after yielding", store: "cache.value = value;", invalidate: 'await fetch("https://example.invalid"); cache.value = null;', app: 120_000 },
      { label: "an awaited assignment", store: "await (cache.value = value);", invalidate: "cache.value = null;", expiresFirst: true, app: 120_000 },
      { label: "an awaited Object.assign", store: "await Object.assign(cache, { value });", invalidate: "cache.value = null;", expiresFirst: true, app: 120_000 },
      { label: "a conditional reset", store: "cache.value = value;", invalidate: 'if (req.url.endsWith("/reset")) cache.value = null;', app: 120_000 },
    ])("counts cache delay only when the stored value can survive $label", async ({ setup, store, invalidate, expiresFirst, app }) => {
      const setExpiry = "cache.expires = Date.now() + 120_000;";
      const code = await snapshot({ kv_namespaces: KV }, {
        "src/index.ts": `
          const cache = { value: null, expires: 0, marker: 0 };
          ${setup ?? ""}
          export default {
            async fetch(req, env) {
              if (cache.value != null && Date.now() < cache.expires) return new Response(cache.value);
              const value = await env.KV.get("kill_switch", { cacheTtl: 30 }) ?? "off";
              ${expiresFirst ? setExpiry + store : store + setExpiry}
              ${invalidate}
              return new Response(value);
            }
          };
        `,
      });
      const read = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(read.cache_ttl_seconds).toBe(30);
      expect(read.cache_ms_max_ms).toBe(app);
      const base = heuristicModel("flag-short");
      const requirement = base.requirements[0]!;
      const results = kvFlagPropagation.evaluate({
        ...base, code, config: code.config, requirements: [{
          ...requirement, input: { ...requirement.input, links: { code: [read.key] }, semantics: { max_propagation_seconds: 45 } },
        }],
      });
      expect(results.map((r) => r.status)).toEqual([app === undefined ? "unknown" : "fail"]);
    });
  });

  describe("disposable declarations in acknowledgment helpers", () => {
    it.each([
      { declaration: "using resource = {};", recovery: "", acked: false },
      { declaration: "await using resource = {};", recovery: "", acked: false },
      { declaration: "using resource = null;", recovery: "", acked: true },
      { declaration: "using resource = {};", recovery: "msg.ack();", acked: true },
    ])("analyses $declaration with catch body '$recovery'", async ({ declaration, recovery, acked }) => {
      const code = await snapshot({ kv_namespaces: KV, queues: { consumers: [{ queue: "jobs" }] } }, {
        "src/index.ts": `
          async function settle(msg) {
            try { ${declaration} msg.ack(); }
            catch { ${recovery} }
          }
          export default {
            async queue(batch, env) {
              for (const msg of batch.messages) {
                await env.KV.put(msg.id, "done");
                await settle(msg);
              }
            }
          };
        `,
      });
      const consumer = code.facts.find((f) => f.kind === "queue.consumer")!;
      expect(consumer.side_effects).toContain("kv_write");
      expect(consumer.per_message_ack).toBe(acked);
      const results = queuesBatchRedelivery.evaluate({ ...heuristicModel("notify-queue"), code, config: code.config });
      expect(results.map((r) => r.status)).toEqual(acked ? [] : ["unknown"]);
    });
  });

  it("points Durable Object export actions at the config that owns each entrypoint", async () => {
    const counter = {
      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
      exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
    };
    const code = await snapshot({
      env: { inherited: counter, own: { ...counter, main: "src/missing.ts" } },
    }, {});
    const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), code, config: code.config });
    expect(results).toHaveLength(2);
    for (const [index, configKey] of ["main", "environments[2].main"].entries()) {
      const result = results[index]!;
      const expected = `entrypoint at ${configKey} `;
      expect(result).toMatchObject({ status: "unknown", actions: [{ why: { template: "do_class_export_unconfirmed" } }] });
      expect(result.message).toContain(expected);
      expect(result.actions[0]!.done_when).toContain(expected);
    }
  });
});
