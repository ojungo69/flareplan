import { appendFile, link, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecFn } from "../../src/core/io.ts";
import { type ExecCall, fakeRunner, readDecision, run, RUNNERS, type Sandbox, sandbox, seedDecision, writeUserConfig } from "./helpers-15b.ts";

vi.setConfig({ testTimeout: 30_000 });

const config = "vitest.config.ts";
const pool = (options: string) => `
  import { defineConfig } from "vitest/config";
  import { cloudflareTest as workers } from "@cloudflare/vitest-plugin";
  export default defineConfig({ plugins: [workers(${options})] });
`;
const same = '{ wrangler: { configPath: "./wrangler.jsonc" } }';
const other = '{ wrangler: { configPath: "./other.jsonc" } }';
const legacy = (options: string) => `
  import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
  export default defineWorkersConfig({ test: { poolOptions: { workers: ${options} } } });
`;

describe("attest checks the runner's config and local inputs before accepting proof", () => {
  let s: Sandbox;
  let calls: ExecCall[];
  const write = (file: string, content: string) => writeFile(join(s.repo, file), content);
  const runner = () => fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
  beforeEach(async () => {
    s = await sandbox();
    calls = [];
    await writeUserConfig(s);
  });
  afterEach(() => s.cleanup());

  async function unresolved(id: string) {
    const { exit, env } = await run(s, ["attest", id, "--allow-remote", id], runner());
    expect(calls).toHaveLength(0);
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({
      code: "E_REMOTE_BINDING", got: "config_unresolved",
      fix: { actor: "user", do: { argv: ["flareplan", "attest", id] } },
    });
    expect(JSON.stringify(env)).not.toContain("other.jsonc");
    return env.errors[0]!;
  }

  it("shows the selected Vitest config for invalid settings and the runner for an invalid selection", async () => {
    const { obligation } = await seedDecision(s);
    await write(config, pool(other));
    expect((await unresolved(obligation.id)).path).toBe(config);
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--config", "missing.ts"] });
    expect((await unresolved(obligation.id)).path).toBe("config.json#runners");
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--root", "suite"] });
    await mkdir(join(s.repo, "suite"));
    await write("suite/vite.config.mjs", "export default computeConfig()");
    expect((await unresolved(obligation.id)).path).toBe("suite/vite.config.mjs");
  });

  it("does not mistake local require methods for Node loaders", async () => {
    const { obligation } = await seedDecision(s, { testText: `
      const validator = { require(value) { return value } };
      validator.require(123);
      const { require: check } = validator;
      const record = { module: validator };
      record.module.require(check(1));
      class Check { require(value) { return value } }
      new Check().require("not-a-dependency");
    ` });
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it.each([
    "function copy(module) { const value = module; return value }",
    "function wrap(module, require) { return () => module.require(require(123)) }",
    'import module, { require } from "./validator.mjs"; const value = module; module.require(require(123));',
    'export { default as module, require } from "./validator.mjs"; if (typeof module !== "undefined") module.exports = {};',
  ])("allows locally bound loader names in an ES module (#%#)", async testText => {
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "run.test.mjs", testText });
    await write("validator.mjs", "export function require(x) { return x } export default { require }");
    const node = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    expect((await run(s, ["attest", obligation.id], node)).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it.each([
    "module.require(name)", 'const load = module["require"]; load("./helper.js")',
    'const alias = module; alias.require("./helper.js")', 'const { require: load } = module; load("./helper.js")',
    'function load(m) { m.require("./helper.js") } load(module)',
    'function load(m = module) { m.require("./helper.js") } load()',
    'const get = () => module; get().require("./helper.js")',
    'const box = { module }; box.module.require("./helper.js")',
    'function local(module) { return module } local(module).require("./helper.js")',
    'const load = m => m.require("./helper.js"); load(process.mainModule)',
    'const load = fn => fn("./helper.js"); load(require)',
    'module.parent.require("./helper.js")',
    'const { require: load } = globalThis; load("./helper.js")',
    'var module; module.require(name)',
  ])("refuses an opaque Node loader (#%#)", async testText => {
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "run.test.cjs", testText });
    await write("helper.js", "module.exports = 1");
    await unresolved(obligation.id);
  });

  it.each([
    'process.mainModule.require("./data.cjs")',
    'globalThis.process.mainModule.require("./data.cjs")',
    'const process = globalThis.process; process.mainModule.require("./data.cjs")',
    'const proc = process; proc.mainModule.require("./data.cjs")',
    'const { process: proc } = global; proc.mainModule.require("./data.cjs")',
    'const globalObject = globalThis; globalObject.process.mainModule.require("./data.cjs")',
    'const a = globalThis.global; a.process.mainModule.require("./data.cjs")',
    'let ref; ref = globalThis["process"]; ref.mainModule.require("./data.cjs")',
    'function read(p) { p.mainModule.require("./data.cjs") } read(globalThis.process)',
    'globalThis[readAtRuntime()].mainModule.require("./data.cjs")',
    'globalThis.process.getBuiltinModule("module").createRequire(__filename)("./data.cjs")',
    'globalThis.require("./data.cjs")',
    'global.module.require("./data.cjs")',
    'const processInfo = require("node:process"); processInfo.mainModule.require("./data.cjs")',
  ])("refuses a loader with a different or unknown resolution base (#%#)", async (testText) => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "run.test.cjs", testText: 'require("./lib/helper.cjs")',
    });
    await mkdir(join(s.repo, "lib"));
    await write("lib/helper.cjs", testText);
    await write("lib/data.cjs", "module.exports = 1");
    await write("data.cjs", "module.exports = 2");
    await unresolved(obligation.id);
  });

  it("allows direct metadata reads, comparisons and a local process binding", async () => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "metadata.test.cjs",
      testText: `
        const { env, versions: info } = globalThis.process;
        const { fetch: request } = globalThis;
        const platform = process.platform;
        const active = typeof process === "object" && process === globalThis.process;
        function validate(process) { const local = process; return local.mainModule.require("custom") }
      `,
    });
    const node = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    expect((await run(s, ["attest", obligation.id], node)).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it.each(["require", "module.require", 'module["require"]'])("binds the package scope of a helper loaded with %s", async (load) => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "run.test.cjs", testText: `${load}("./lib/sub/helper.js")`, obligation: { level: 2 },
    });
    await mkdir(join(s.repo, "lib/sub"), { recursive: true });
    await write("lib/sub/helper.js", "module.exports = 1");
    await write("lib/package.json", '{"type":"commonjs"}');
    const node = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const first = await run(s, ["attest", obligation.id], node);
    const argv = first.env.errors[0]!.fix!.do.argv.slice(1);
    expect(argv).toContain("--allow-remote");
    // The nearest package.json shields this helper from a more distant one.
    await write("package.json", '{"type":"module"}');
    expect((await run(s, argv, node)).exit).toBe(0);
    await write("lib/package.json", '{"type":"module"}');
    const edited = await run(s, argv, node);
    expect(edited.env.errors[0]).toMatchObject({ got: "token_changed" });
    await write("lib/sub/package.json", '{"type":"module"}');
    const nearer = await run(s, edited.env.errors[0]!.fix!.do.argv.slice(1), node);
    expect(nearer.env.errors[0]).toMatchObject({ got: "token_changed" });
    expect(calls).toHaveLength(2);
  });

  it.each(["js", "ts"])("binds a new root package.json for a .%s test entry", async ext => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: `suite/run.test.${ext}`, testText: "export {}", obligation: { level: 2 },
    });
    const first = await run(s, ["attest", obligation.id], runner());
    const argv = first.env.errors[0]!.fix!.do.argv.slice(1);
    expect(argv).toContain("--allow-remote");
    await write("package.json", '{"type":"module"}');
    const edited = await run(s, argv, runner());
    expect(edited.env.errors[0]).toMatchObject({ got: "token_changed" });
    expect(calls).toHaveLength(0);
  });

  it.each(["package.json", "suite/package.json"])("withholds proof if %s changes the package scope during execution", async file => {
    const { decision, obligation } = await seedDecision(s, { file: "suite/run.test.js", testText: "export {}" });
    await write("package.json", '{"type":"module"}');
    const exec = runner();
    const edit: ExecFn = async (command, args, opts) => {
      await write(file, '{"type":"commonjs"}');
      return exec(command, args, opts);
    };
    const { env } = await run(s, ["attest", obligation.id], edit);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", got: "changed_or_unreadable" });
    expect(calls).toHaveLength(1);
    expect((await readDecision(s, decision.id)).obligations[0]!.last_run).toBeNull();
  });

  it.each(["symlink", "hard link", "oversized", "directory"])("refuses a package scope with a %s in place of its manifest", async kind => {
    const { obligation } = await seedDecision(s, { file: "suite/run.test.js" });
    const target = join(s.repo, "suite/package.json");
    const original = join(s.repo, "package.json");
    await write("package.json", "{}");
    if (kind === "symlink") await symlink(original, target);
    else if (kind === "hard link") await link(original, target);
    else if (kind === "directory") await mkdir(target);
    else await writeFile(target, " ".repeat(1024 * 1024 + 1));
    await unresolved(obligation.id);
  });

  it("review: asks for the missing Wrangler selection before comparing a valid Vitest path", async () => {
    const { obligation } = await seedDecision(s);
    const settings = ".flareplan/flareplan.yaml";
    const original = await readFile(join(s.repo, settings), "utf8");
    await write(settings, original.replace("config: wrangler.jsonc", ""));
    await write("wrangler.toml", 'name = "alternate"');
    await write(config, pool(same));
    const { env } = await run(s, ["attest", obligation.id], runner());
    expect(calls).toHaveLength(0);
    expect(env.errors[0]).toMatchObject({
      path: "flareplan.yaml#config", got: "config_unresolved",
      fix: { why: { template: "config_not_chosen" }, do: { argv: ["flareplan", "check"] } },
    });
    await write(settings, original);
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
  });

  it("review: refuses --config traversal when Vitest can resolve a different file above --root", async () => {
    const { obligation } = await seedDecision(s);
    await mkdir(join(s.repo, "suite/tests"), { recursive: true });
    await write("suite/chosen.ts", "export default {}");
    await write("chosen.ts", pool(other));
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--root", "suite/tests", "--config", "../chosen.ts"] });
    await unresolved(obligation.id);
  });

  it.each([["--config", "./chosen.ts"], ["--config=chosen.ts"]])("review: pins a verified config for both runs (%s)", async (...args) => {
    const { obligation } = await seedDecision(s);
    await mkdir(join(s.repo, "suite/tests"), { recursive: true });
    await write("suite/tests/chosen.ts", "export default {}");
    await write("suite/chosen.ts", pool(other));
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--root", "suite/tests", ...args] });
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    const path = join(s.repo, "suite/tests/chosen.ts");
    expect(calls.map((c) => c.args.some((a) => a === path || a === `--config=${path}`))).toEqual([true, true]);
  });

  it.each(["snapshotSerializers", "diff", "environment", "reporters", "snapshotEnvironment", "sequencer", "unknownSetting"])(
    "review: refuses an untracked Vitest test.%s module", async (setting) => {
      const { obligation } = await seedDecision(s);
      const value = ["snapshotSerializers", "reporters"].includes(setting) ? '["./custom.ts"]' : '"./custom.ts"';
      await write(config, `export default { test: { ${setting}: ${value} } }`);
      await write("custom.ts", "export default {}");
      await unresolved(obligation.id);
    },
  );

  it.each(["vi.mock", "vi.doMock", "vi.importMock"])("review: refuses %s selecting an automatic mock", async (method) => {
    const { obligation } = await seedDecision(s, { file: "sample.test.ts", testText: `${method}("./helper.ts");` });
    await mkdir(join(s.repo, "__mocks__"));
    await write("helper.ts", "export const value = 1");
    await write("__mocks__/helper.ts", "export const value = 2");
    await unresolved(obligation.id);
  });

  it.each([
    'import { vi } from "vitest"; async function load(spec) { return tools.importMock(spec) } const tools = vi;',
    'const { vi: tools } = await import("vitest"); const load = tools.importMock;',
    'import { vi } from "vitest"; const load = vi.importActual;',
    'const { vi: tools } = import.meta.vitest; const load = tools.importMock;',
    'import { vi } from "vitest"; const { importMock: load } = vi;',
    'import { vi as tools } from "vitest"; const load = tools.importMock;',
    'import * as suite from "vitest"; const load = suite.vi["doMock"];',
    'import * as suite from "vitest"; const { vi: tools } = suite; const { mock: load } = tools;',
    'import { vitest as tools } from "vitest"; const copy = tools; const load = copy.mock;',
  ])("review: refuses an aliased Vitest mock (#%#)", async (setup) => {
    const { obligation } = await seedDecision(s, { file: "sample.test.ts", testText: `${setup} await load("./helper.ts")` });
    await mkdir(join(s.repo, "__mocks__"));
    await write("helper.ts", "export const value = 1");
    await write("__mocks__/helper.ts", "export const value = 2");
    await unresolved(obligation.id);
  });

  it.each([
    'import { getBuiltinModule } from "node:process"; const { createRequire: factory } = getBuiltinModule("module"); const load = factory(import.meta.url); load("./helper.cjs");',
    'import { getBuiltinModule as builtin } from "process"; const external = builtin("node:module");',
    'import { "getBuiltinModule" as read } from "node:process"; const external = read("module");',
  ])("refuses the process loader imported by name (#%#)", async (testText) => {
    const { obligation } = await seedDecision(s, { runner: "node-test", file: "run.test.mjs", testText });
    await write("helper.cjs", "module.exports = 1");
    await unresolved(obligation.id);
  });

  it.each([
    'import { vi } from "vitest"; install(vi);',
    'import { vi as tools } from "vitest"; const get = () => tools; install(get());',
    'import { vi as tools } from "vitest"; const bag = { tools }; install(bag.tools);',
    'import * as tools from "vitest"; const use = m => install(m.vi); use(tools);',
    'import * as tools from "vitest"; install(tools.vi);',
    'import { vitest as tools } from "vitest"; export const copy = tools;',
    'import { vi } from "vitest"; const copy = vi; install(copy);',
    'import { vi } from "vitest"; const tools = [vi]; install(tools[0]);',
    'install(import.meta.vitest.vi);',
    'install(globalThis.vi);',
    'install(globalThis.globalThis.vi);',
    'const { vitest: tools } = import.meta; install(tools.vi);',
    'import { vi } from "vitest"; const reload = vi.resetModules; install(reload());',
    'import { vi } from "vitest"; const { resetModules: reload } = vi; install(reload());',
    'import { vi } from "vitest"; vi.resetModules().doMock("./helper");',
    'import { vi } from "vitest"; vi.useFakeTimers(); await vi.runAllTimersAsync().then(vi => vi.doMock("./helper"));',
    'import { vi } from "vitest"; const ready = vi.runOnlyPendingTimersAsync(); await ready["then"](install);',
    'import { vi } from "vitest"; const { then } = vi.advanceTimersByTimeAsync(20); then(install);',
    'import { vi } from "vitest"; vi.advanceTimersToNextTimerAsync().finally(cleanup).then(install);',
    'import { vi } from "vitest"; const soon = vi.runAllTimersAsync(); (await soon).doMock("./helper");',
    'import { vi } from "vitest"; install(vi.valueOf());',
    'import { vi } from "vitest"; const copied = vi.clearAllMocks(); install(copied);',
    'import { vi } from "vitest"; const byName = { vi }; install(byName.vi);',
    'import * as tools from "vitest"; export { tools };',
    'import { vi as one } from "vitest"; function open() { const nested = later; install(nested) } const later = one; open();',
    'const { vi: scoped } = globalThis; install(scoped);',
    'const api = import.meta.vitest; const { vi: copy } = api; install(copy);',
    'const { vi: tools } = import.meta.vitest; install(tools);',
  ])("refuses a Vitest API passed outside static member access (#%#)", async (setup) => {
    const testText = setup + ' function install(api) { api.doMock("./helper"); } await import("./helper");';
    const { obligation } = await seedDecision(s, { file: "sample.test.ts", testText });
    await mkdir(join(s.repo, "__mocks__"));
    await write("helper.ts", "export const value = 1");
    await write("__mocks__/helper.ts", "export const value = 2");
    await unresolved(obligation.id);
  });

  it("keeps ordinary test functions, metadata, local bindings and static API use available", async () => {
    const testText = `
      import { vi as tools, test, expect } from "vitest";
      import { platform } from "node:process";
      const copy = tools;
      const spy = copy.fn();
      const { url } = import.meta;
      tools.clearAllMocks().restoreAllMocks();
      tools.useFakeTimers();
      await tools.runAllTimersAsync();
      const pending = tools.advanceTimersByTimeAsync(1);
      (await pending).useRealTimers();
      function wrap(vi) { return vi; }
      if (import.meta.vitest) test("sample", () => expect(wrap(spy)).toBe(spy));
      if (typeof platform !== "string") throw Error("test platform");
    `;
    const { obligation } = await seedDecision(s, { file: "sample.test.ts", testText });
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("follows a direct importActual call with a literal local path", async () => {
    const { obligation } = await seedDecision(s, { file: "sample.test.ts", testText: 'import { vi } from "vitest"; await vi.importActual("./helper.ts");' });
    await write("helper.ts", "export const value = 1");
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("review: keeps local mock helpers distinct from Vitest's module APIs", async () => {
    const testText = `
      import { vi as tools } from "vitest";
      const { fn } = tools;
      function mock(value) { return value }
      mock(123);
      const model = { mock, importMock: fn() };
      model.mock(456);
      model.importMock(789);
    `;
    const { obligation } = await seedDecision(s, { testText });
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  // Vitest searches the entire source text, including strings in this test file.
  const directive = (prefix: string, name: string) => `// @${prefix}-environment ${name}\n`;
  it.each(["vitest", "jest"])("review: refuses a custom @%s-environment on the selected test", async (prefix) => {
    const { obligation } = await seedDecision(s, { testText: directive(prefix, "localenv") + "export {};" });
    await write("localenv.js", "export default {}");
    await unresolved(obligation.id);
  });

  it("review: permits a built-in environment and ignores directives on imported helpers", async () => {
    const { obligation } = await seedDecision(s, { file: "sample.test.ts", testText: directive("vitest", "happy-dom") + 'import "./helper.ts"' });
    await write("helper.ts", directive("jest", "localenv") + "export {}");
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("review: ignores Vitest environment directives in direct Node tests", async () => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "sample.test.mjs", testText: directive("vitest", "localenv") + "export {}",
    });
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    expect((await run(s, ["attest", obligation.id], exec)).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("review: binds a dotted Node basename to the unique JS module", async () => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "sample.test.cjs", testText: 'require("./storage.fixture")', obligation: { level: 2 },
    });
    await write("storage.fixture.js", "module.exports = 1");
    const first = await run(s, ["attest", obligation.id], runner());
    const argv = first.env.errors[0]!.fix!.do.argv.slice(1);
    expect(argv).toContain("--allow-remote");
    await write("storage.fixture.js", "module.exports = 2");
    const second = await run(s, argv, runner());
    expect(second.env.errors[0]).toMatchObject({ got: "token_changed" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    'import * as mod from "node:module"; const { createRequire: factory } = mod;',
    'import mod from "module"; const factory = mod.createRequire;',
    'const { createRequire: factory } = require("node:module");',
    'const { createRequire: factory } = await import("node:module");',
  ])("review: refuses extracted Node loader APIs (#%#)", async (setup) => {
    const cjs = setup.includes("require(");
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: cjs ? "sample.test.cjs" : "sample.test.mjs",
      testText: `${setup} const load = factory(${cjs ? "__filename" : "import.meta.url"}); load("./helper.cjs");`,
    });
    await write("helper.cjs", "module.exports = 1");
    await unresolved(obligation.id);
  });

  it.each(["--environment", "--diff", "--reporter", "--execArgv", "--coverage.customProviderModule"])(
    "review: rejects an executable Vitest override from %s", async (option) => {
      const { obligation } = await seedDecision(s);
      await writeUserConfig(s, { vitest: [...RUNNERS.vitest, `${option}=./custom.ts`] });
      await write("custom.ts", "export default {}");
      await unresolved(obligation.id);
    },
  );

  it("review: supports the original static Workers pool and ordinary local options", async () => {
    const { obligation } = await seedDecision(s);
    const template = new URL("../../fixtures/clean-corpus/templates/to-do-list-kv-template/vitest.config.ts", import.meta.url);
    await write(config, await readFile(template, "utf8"));
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--environment", "node", "--reporter=default"] });
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("review: Node require cannot substitute a TS helper for a JS name", async () => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "sample.test.cjs", testText: 'require("./helper.js")',
    });
    await write("helper.ts", "export {}");
    await write("helper.js.js", "module.exports = 1");
    await unresolved(obligation.id);
  });

  it.each([
    pool(other), legacy(other), pool("{}"), legacy("{ wrangler: {} }"),
    pool('{ wrangler: { configPath: process.env.OTHER } }'),
    pool('{ wrangler: { configPath: "./wrangler.jsonc" }, ...extra }'),
    pool('{ wrangler: { configPath: "./wrangler.jsonc" }, miniflare: { serviceBindings: {} } }'),
    pool(same).replace("@cloudflare/vitest-plugin", "./other"),
    'export default { test: { pool: "@cloudflare/vitest-pool-workers" } }',
    'export default { test: { projects: ["./other.jsonc"] } }',
    'export default { test: { poolOptions: { workers: dynamic() } } }',
    'export default () => ({})',
    'export default {',
  ])("refuses an unknown or divergent workers configuration (#%#)", async (source) => {
    const { obligation } = await seedDecision(s);
    await write(config, source);
    await unresolved(obligation.id);
  });

  it.each([pool(same), legacy(same), pool(same).replace("@cloudflare/vitest-plugin", "@cloudflare/vitest-pool-workers"),
    'module.exports = { test: { poolOptions: { workers: { wrangler: { configPath: "./wrangler.jsonc" } } } } }',
    'export default { test: { include: ["test/**/*.ts"] } }; // configPath: "other.jsonc"',
  ])("accepts an unambiguous local setup (#%#)", async (source) => {
    const { obligation } = await seedDecision(s);
    await write(config, source);
    await write("vite.config.ts", legacy(other));
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it.each([
    ["vite.config.mjs", []],
    ["alt.config.ts", ["--config", "./alt.config.ts"]],
    ["alt.config.ts", ["--config=alt.config.ts"]],
    ["tests/vitest.config.cts", ["--root", "tests"]],
  ] as const)("validates the configuration the runner selects at %s", async (file, options) => {
    const { obligation } = await seedDecision(s);
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, ...options] });
    await mkdir(join(s.repo, "tests"));
    await write(file, pool(other));
    await unresolved(obligation.id);
  });

  it("resolves a Workers pool's configPath from Vitest's root, independently of the test path", async () => {
    const { obligation } = await seedDecision(s);
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--root=tests"] });
    await mkdir(join(s.repo, "tests"));
    await write("tests/vitest.config.ts", pool(same));
    await unresolved(obligation.id);
    await write("tests/vitest.config.ts", pool(same.replace("./wrangler", "../wrangler")));
    expect((await run(s, ["attest", obligation.id], runner())).exit).toBe(0);
  });

  it("a Node test ignores unrelated Vitest configuration but binds its own required modules", async () => {
    const { obligation } = await seedDecision(s, {
      runner: "node-test", file: "test/pass.test.cjs", testText: 'require("./helper.cjs")', obligation: { level: 2 },
    });
    await write("test/helper.cjs", "module.exports = 1");
    await write(config, pool(other));
    const first = await run(s, ["attest", obligation.id], runner());
    const argv = first.env.errors[0]!.fix!.do.argv.slice(1);
    expect(argv).toContain("--allow-remote");
    await write("test/helper.cjs", "module.exports = 2");
    const second = await run(s, argv, runner());
    expect(second.env.errors[0]).toMatchObject({ got: "token_changed" });
    expect(calls).toHaveLength(0);
  });

  it.each(['import "./absent"', 'import("./" + path)', 'require(process.env.HELPER)', 'import "@/helper"',
    'import "file:///outside.ts"', 'import "../../outside.ts"', 'import "./.env"', 'import.meta.glob("./*.ts")',
    'const load = require; load("./other.jsonc")', 'import { createRequire as factory } from "node:module"; factory(import.meta.url)("./a.js")',
    'import load = module.require; load("./absent")',
    'import process from "node:process"; process.mainModule.require("./absent")',
    'vi.importActual("./absent")',
  ])("stops at an unresolved runtime import (#%#)", async (testText) => {
    const { obligation } = await seedDecision(s, { testText });
    await unresolved(obligation.id);
  });

  it.each(["symlink", "hard link", "two candidates"])("refuses a %s in a helper path", async (kind) => {
    const { obligation } = await seedDecision(s, { testText: 'import "../helper"' });
    await write("actual.ts", "export {}");
    const a = join(s.repo, "actual.ts");
    const h = join(s.repo, "helper.ts");
    if (kind === "symlink") await symlink(a, h);
    else if (kind === "hard link") await link(a, h);
    else {
      await write("helper.ts", "export {}");
      await write("helper.js", "export {}");
    }
    await unresolved(obligation.id);
  });

  it.each([config, "helper.ts", "nested.mjs", "data.json"])("refreshes consent after editing %s", async (file) => {
    const { obligation } = await seedDecision(s, {
      obligation: { level: 2 }, testText: 'import "../helper.js"; import type { Foo } from "./types";',
    });
    await write(config, pool(same));
    await write("helper.ts", 'export * from "./nested.mjs"');
    await write("nested.mjs", 'import("./helper.ts"); require("./data.json")');
    await write("data.json", "{}");
    const first = await run(s, ["attest", obligation.id], runner());
    const argv = first.env.errors[0]!.fix!.do.argv.slice(1);
    expect(argv).toContain("--allow-remote");
    await appendFile(join(s.repo, file), "\n");
    const edited = await run(s, argv, runner());
    expect(calls).toHaveLength(0);
    expect(edited.env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "token_changed" });
    const next = edited.env.errors[0]!.fix!.do.argv.slice(1);
    expect(next).not.toEqual(argv);
    expect((await run(s, next, runner())).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it.each([[config, false], ["helper.ts", true], ["vitest.config.mts", false]] as const)("records no proof after a change to %s during a run", async (file, control) => {
    const { decision, obligation } = await seedDecision(s, { testText: 'import "../helper.ts"' });
    await write("helper.ts", "export {}");
    if (file === config) await write(config, legacy(same));
    const execute = runner();
    const editing: ExecFn = async (command, args, opts) => {
      if ((opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1") === control) {
        await write(file, "export default {}");
        if (control) await write(file, "export {}");
      }
      return execute(command, args, opts);
    };
    const { env, exit } = await run(s, ["attest", obligation.id], editing);
    expect(exit).toBe(3);
    expect(env.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", got: "changed_or_unreadable" });
    expect(calls).toHaveLength(control ? 2 : 1);
    expect((await readDecision(s, decision.id)).obligations[0]!.last_run).toBeNull();
  });

  it("requires every unknown key's full path even when the suffix matches across environments", async () => {
    const { obligation } = await seedDecision(s);
    const original = await readFile(join(s.repo, "wrangler.jsonc"), "utf8");
    await write("wrangler.jsonc", original.replace('"vars": {', '"env": { "preview": { "future": 1 }, "production": { "future": 2 } }, "vars": {'));
    const ask = (names: string) => run(s, ["attest", obligation.id, "--allow-remote", names], runner());
    for (const names of ["future", "env.preview.future"]) {
      const { env, exit } = await ask(names);
      expect(exit).toBe(2);
      expect(env.errors[0]!.expected).toContain("full path");
    }
    expect(calls).toHaveLength(0);
    expect((await ask("env.preview.future,env.production.future")).exit).toBe(0);
  });

  it("requires a token when a literal key and an environment key have the very same dotted path", async () => {
    const { obligation } = await seedDecision(s);
    const original = await readFile(join(s.repo, "wrangler.jsonc"), "utf8");
    await write("wrangler.jsonc", original.replace('"vars": {', '"env.preview.future": 1, "env": { "preview": { "future": 2 } }, "vars": {'));
    const { env } = await run(s, ["attest", obligation.id, "--allow-remote", "env.preview.future"], runner());
    expect(calls).toHaveLength(0);
    const argv = env.errors[0]!.fix!.do.argv.slice(1);
    expect((await run(s, argv, runner())).exit).toBe(0);
  });
});
