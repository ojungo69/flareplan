import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { digestText } from "../../../src/core/canonical.ts";
import { detectConfig } from "../../../src/collect/config/detect.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import { normalizeConfig } from "../../../src/collect/config/normalize.ts";
import { readConfigTs, readJsonc, readToml, type RawConfigRead } from "../../../src/collect/config/read.ts";
import { analyzeConfig } from "../../../src/collect/code/config-literal.ts";
import { runConfigParser, type ParsedConfig } from "../../../src/collect/code/scan.ts";
import type { ProjectConfig } from "../../../src/core/schema/config.ts";

vi.mock("../../../src/collect/code/scan.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/collect/code/scan.ts")>()),
  runConfigParser: vi.fn(),
  runParser: vi.fn(),
}));

const fx = (name: string) => readFile(fileURLToPath(new URL(`../../../fixtures/config/${name}`, import.meta.url)), "utf8");
const table = loadInheritanceTable();
const D = digestText("x");
const norm = (read: RawConfigRead, format: ProjectConfig["format"] = "wrangler-jsonc") => normalizeConfig(read, "wrangler.jsonc", format, table, D);
const env = (c: ProjectConfig, name: string) => c.environments.find((e) => e.name === name)!;

let repo: string;
beforeEach(async () => {
  repo = await realpath(await mkdtemp(join(tmpdir(), "fp-cfg-")));
});
afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
  vi.mocked(runConfigParser).mockReset();
});

describe("detectConfig", () => {
  it("detect picks none when several configs exist", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), "{}");
    await writeFile(join(repo, "wrangler.toml"), "");
    const d = await detectConfig(repo);
    expect(d.chosen).toBeNull();
    expect(d.candidates).toEqual(["wrangler.jsonc", "wrangler.toml"]);
  });

  it("an explicit setting wins and a single candidate is chosen", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), "{}");
    await writeFile(join(repo, "wrangler.toml"), "");
    expect((await detectConfig(repo, "wrangler.toml")).chosen).toEqual({ format: "wrangler-toml", file: "wrangler.toml" });
    await rm(join(repo, "wrangler.toml"));
    expect((await detectConfig(repo)).chosen).toEqual({ format: "wrangler-jsonc", file: "wrangler.jsonc" });
  });

  it("sub-directory configs are candidates and are never chosen silently; node_modules and symlinks are skipped", async () => {
    await mkdir(join(repo, "apps/a"), { recursive: true });
    await mkdir(join(repo, "apps/b"), { recursive: true });
    await mkdir(join(repo, "node_modules/x"), { recursive: true });
    await writeFile(join(repo, "node_modules/x/wrangler.jsonc"), "{}");
    await symlink(join(repo, "apps/a"), join(repo, "apps/link"));
    await writeFile(join(repo, "apps/a/wrangler.jsonc"), "{}");
    // One candidate in the whole scan is unambiguous.
    expect((await detectConfig(repo)).chosen).toEqual({ format: "wrangler-jsonc", file: "apps/a/wrangler.jsonc" });
    await mkdir(join(repo, "pkgs/x/y"), { recursive: true });
    await writeFile(join(repo, "pkgs/x/y/wrangler.toml"), "");
    const d = await detectConfig(repo);
    expect(d.chosen).toBeNull();
    expect(d.candidates).toEqual(["apps/a/wrangler.jsonc", "pkgs/x/y/wrangler.toml"]);
  });

  it("a root config does not hide a nested one", async () => {
    await mkdir(join(repo, "apps/a"), { recursive: true });
    await writeFile(join(repo, "apps/a/wrangler.jsonc"), "{}");
    await writeFile(join(repo, "wrangler.jsonc"), "{}");
    const d = await detectConfig(repo);
    expect(d.chosen).toBeNull();
    expect(d.candidates).toEqual(["wrangler.jsonc", "apps/a/wrangler.jsonc"]);
    expect((await detectConfig(repo, "wrangler.jsonc")).chosen?.file).toBe("wrangler.jsonc");
  });

  it("an unreadable sub-directory makes the scan incomplete, so nothing is chosen", async () => {
    await mkdir(join(repo, "locked"));
    await writeFile(join(repo, "wrangler.jsonc"), "{}");
    await chmod(join(repo, "locked"), 0o000);
    try {
      const d = await detectConfig(repo);
      // Skipped when the test runs as a user that can read anything.
      if (process.getuid?.() !== 0) expect(d.chosen).toBeNull();
      expect(d.candidates).toEqual(["wrangler.jsonc"]);
    } finally {
      await chmod(join(repo, "locked"), 0o755);
    }
  });

  it("sees a config deeper than three directories, so a shallow one is not chosen silently", async () => {
    await mkdir(join(repo, "apps/a/b/c"), { recursive: true });
    await writeFile(join(repo, "wrangler.toml"), "");
    await writeFile(join(repo, "apps/a/b/c/wrangler.toml"), "");
    const d = await detectConfig(repo);
    expect(d.chosen).toBeNull();
    expect(d.candidates).toEqual(["wrangler.toml", "apps/a/b/c/wrangler.toml"]);
  });

  it("does not walk installed Node dependencies that would exhaust the scan limit", async () => {
    await writeFile(join(repo, "wrangler.toml"), "");
    // More directories than the scan lists, under installed Node dependencies.
    for (let i = 0; i < 45; i++) await mkdir(join(repo, `node_modules/pkg/debug/incremental/c${i}`, ...Array.from({ length: 50 }, (_, j) => `d${j}`)), { recursive: true });
    await mkdir(join(repo, "node_modules/another"), { recursive: true });
    await writeFile(join(repo, "node_modules/another/wrangler.toml"), "");
    expect(await detectConfig(repo)).toEqual({ chosen: { format: "wrangler-toml", file: "wrangler.toml" }, candidates: ["wrangler.toml"] });
  });

  it.each(["build", "vendor", "apps/worker/dist"])("R3-16 treats a config in %s as a project candidate", async (dir) => {
    const file = `${dir}/wrangler.toml`;
    await mkdir(join(repo, dir), { recursive: true });
    await writeFile(join(repo, file), "");
    expect(await detectConfig(repo)).toMatchObject({ chosen: { file }, candidates: [file] });
    await writeFile(join(repo, "wrangler.toml"), "");
    if (dir.includes("/")) await writeFile(join(repo, "apps/worker/wrangler.toml"), "");
    expect(await detectConfig(repo)).toMatchObject({ chosen: null, candidates: expect.arrayContaining(["wrangler.toml", file]) });
  });

  it.each(["venv", "vendor"])("requires an explicit config when root %s exhausts the scan budget", async (dir) => {
    await mkdir(join(repo, dir));
    await writeFile(join(repo, "wrangler.toml"), "");
    for (let i = 0; i < 2000; i++) await mkdir(join(repo, dir, String(i)));
    expect(await detectConfig(repo)).toEqual({ chosen: null, candidates: ["wrangler.toml"], incompleteReason: "too_large" });
    expect(await detectConfig(repo, "wrangler.toml")).toMatchObject({ chosen: { file: "wrangler.toml" } });
  });

  it.each(["json", "jsonc"])("needs an explicit config when dist contains another wrangler.%s", async (ext) => {
    const generated = `dist/wrangler.${ext}`;
    await mkdir(join(repo, "dist"));
    await writeFile(join(repo, generated), '{"name": "generated-worker"}');
    await writeFile(join(repo, "wrangler.toml"), 'name = "source-worker"');
    expect(await loadProjectConfig(repo, { project: "p" })).toMatchObject({
      config: null,
      notExamined: [{ item: "wrangler.toml", reason: "not_configured" }, { item: generated, reason: "not_configured" }],
    });
    expect(await loadProjectConfig(repo, { project: "p", config: generated })).toMatchObject({
      config: { file: generated, candidates: [generated] },
    });
  });

  it("preserves ambiguity between a nested Worker and a config in its dist directory", async () => {
    await mkdir(join(repo, "apps/worker/dist"), { recursive: true });
    await writeFile(join(repo, "apps/worker/wrangler.toml"), 'name = "source-worker"');
    await writeFile(join(repo, "apps/worker/dist/wrangler.jsonc"), '{"name": "generated-worker"}');
    expect(await loadProjectConfig(repo, { project: "p" })).toMatchObject({
      config: null,
      notExamined: [{ item: "apps/worker/wrangler.toml", reason: "not_configured" }, { item: "apps/worker/dist/wrangler.jsonc", reason: "not_configured" }],
    });
  });

  it("an unreadable repository root makes the scan incomplete instead of failing", async () => {
    await writeFile(join(repo, "wrangler.toml"), "");
    await chmod(repo, 0o300);
    try {
      // Skipped when the test runs as a user that can read anything.
      if (process.getuid?.() !== 0) expect(await detectConfig(repo)).toEqual({ chosen: null, candidates: [], incompleteReason: "other" });
    } finally {
      await chmod(repo, 0o755);
    }
  });

  it("an unknown extension in the setting is not chosen", async () => {
    expect((await detectConfig(repo, "wrangler.yaml")).chosen).toBeNull();
  });

  it("explicit config skips sibling directory traversal", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), "{}");
    await mkdir(join(repo, "apps/a"), { recursive: true });
    await writeFile(join(repo, "apps/a/wrangler.toml"), "");
    await mkdir(join(repo, "locked"));
    await chmod(join(repo, "locked"), 0o000);
    try {
      expect(await detectConfig(repo, "wrangler.jsonc")).toEqual({
        chosen: { format: "wrangler-jsonc", file: "wrangler.jsonc" },
        candidates: ["wrangler.jsonc"],
      });
    } finally {
      await chmod(join(repo, "locked"), 0o755);
    }
  });

  it("explicit config rejects escaping and symlinked paths without walking the repo", async () => {
    await writeFile(join(repo, "wrangler.toml"), 'name = "w"');
    await symlink(join(repo, "wrangler.toml"), join(repo, "linked.toml"));
    await mkdir(join(repo, "apps/real"), { recursive: true });
    await writeFile(join(repo, "apps/real/wrangler.jsonc"), "{}");
    await symlink(join(repo, "apps/real"), join(repo, "apps/link"));

    for (const bad of ["../wrangler.toml", "/etc/wrangler.toml", "linked.toml", "apps/link/wrangler.jsonc"]) {
      expect(await detectConfig(repo, bad)).toEqual({
        chosen: null,
        candidates: [bad],
        incompleteReason: "outside_root",
      });
      expect(await loadProjectConfig(repo, { project: "p", config: bad })).toEqual({
        config: null,
        file: null,
        notExamined: [{ item: bad, reason: "outside_root" }],
      });
    }
  });

  it("explicit config in an unreadable directory reports reason other", async () => {
    await mkdir(join(repo, "locked"));
    await writeFile(join(repo, "locked/wrangler.toml"), 'name = "w"');
    await chmod(join(repo, "locked"), 0o000);
    try {
      if (process.getuid?.() !== 0) {
        expect(await detectConfig(repo, "locked/wrangler.toml")).toEqual({
          chosen: null,
          candidates: ["locked/wrangler.toml"],
          incompleteReason: "other",
        });
        expect(await loadProjectConfig(repo, { project: "p", config: "locked/wrangler.toml" })).toEqual({
          config: null,
          file: null,
          notExamined: [{ item: "locked/wrangler.toml", reason: "other" }],
        });
      }
    } finally {
      await chmod(join(repo, "locked"), 0o755);
    }
  });

  it("explicit config preserves not_configured for missing files", async () => {
    expect(await detectConfig(repo, "missing/wrangler.jsonc")).toEqual({
      chosen: { format: "wrangler-jsonc", file: "missing/wrangler.jsonc" },
      candidates: ["missing/wrangler.jsonc"],
    });
    expect(await loadProjectConfig(repo, { project: "p", config: "missing/wrangler.jsonc" })).toEqual({
      config: null,
      file: null,
      notExamined: [{ item: "missing/wrangler.jsonc", reason: "not_configured" }],
    });
  });

  it("bounded BFS preserves deterministic candidate ordering across levels", async () => {
    const dirs = Array.from({ length: 64 }, (_, i) => `pkg-${String(i).padStart(2, "0")}`);
    await Promise.all(dirs.map((d) => mkdir(join(repo, d, "nested"), { recursive: true })));
    await Promise.all([
      writeFile(join(repo, "pkg-50/wrangler.toml"), ""),
      writeFile(join(repo, "pkg-02/wrangler.jsonc"), "{}"),
      writeFile(join(repo, "pkg-31/nested/wrangler.json"), "{}"),
      writeFile(join(repo, "pkg-05/nested/wrangler.toml"), ""),
    ]);
    const d = await detectConfig(repo);
    expect(d).toEqual({
      chosen: null,
      candidates: [
        "pkg-02/wrangler.jsonc",
        "pkg-50/wrangler.toml",
        "pkg-05/nested/wrangler.toml",
        "pkg-31/nested/wrangler.json",
      ],
    });
  });

  it("bounded BFS preserves other precedence over too_large when a directory is unreadable before truncation", async () => {
    await mkdir(join(repo, "bulk"));
    await writeFile(join(repo, "wrangler.toml"), "");
    await Promise.all(Array.from({ length: 2000 }, (_, i) => mkdir(join(repo, "bulk", String(i).padStart(4, "0")))));
    await chmod(join(repo, "bulk", "0010"), 0o000);
    try {
      const d = await detectConfig(repo);
      if (process.getuid?.() !== 0) {
        expect(d).toEqual({ chosen: null, candidates: ["wrangler.toml"], incompleteReason: "other" });
      }
    } finally {
      await chmod(join(repo, "bulk", "0010"), 0o755);
    }
  });
});

describe("readers", () => {
  it("jsonc with comments and trailing commas parses and reports lines", () => {
    const r = readJsonc('// c\n{\n  /* x */ "kv_namespaces": [\n    { "binding": "A", },\n  ],\n}\n');
    expect(r.errors).toEqual([]);
    expect(r.lineOf(["kv_namespaces", 0, "binding"])).toBe(4);
    expect(r.lineOf(["kv_namespaces"])).toBe(3);
    expect(r.lineOf(["nope"])).toBeNull();
  });

  it("a jsonc parse error yields positions and codes without source text", () => {
    const r = readJsonc('{\n  "secret": "FLAREPLAN_CANARY",\n  "a": \n}');
    expect(r.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(r.errors)).not.toContain("FLAREPLAN_CANARY");
    expect(r.errors[0]).toEqual({ line: expect.any(Number), column: expect.any(Number), code: expect.any(String) });
  });

  it("a toml parse error yields a position and a code only", () => {
    const r = readToml('name = "FLAREPLAN_CANARY"\nbad = = 1\n');
    expect(r.errors).toHaveLength(1);
    expect(JSON.stringify(r.errors)).not.toContain("FLAREPLAN_CANARY");
    expect(r.errors[0]?.line).toBe(2);
  });

  it("toml lines: array tables by index, keys in their table, root keys", () => {
    const r = readToml('name = "a"\n\n[[kv_namespaces]]\nbinding = "A"\nid = "1"\n\n[[kv_namespaces]]\nbinding = "B"\n\n[env.staging]\nname = "s"\n\n[[env.staging.kv_namespaces]]\nbinding = "C"\n');
    expect(r.lineOf(["name"])).toBe(1);
    expect(r.lineOf(["kv_namespaces", 0, "id"])).toBe(5);
    expect(r.lineOf(["kv_namespaces", 1, "binding"])).toBe(8);
    expect(r.lineOf(["kv_namespaces", 1])).toBe(7);
    expect(r.lineOf(["env", "staging", "name"])).toBe(11);
    expect(r.lineOf(["env", "staging", "kv_namespaces", 0, "binding"])).toBe(14);
  });

  it("toml lines: a line inside a multi-line string is no key and no table header", () => {
    const r = readToml(['name = "w"', "[vars]", 'NOTE = """', 'main = "x"', "[kv_namespaces]", '"""', "TEXT = '''", "[d1]", "'''", 'GREETING = "hi"'].join("\n"));
    expect(r.errors).toEqual([]);
    expect(r.lineOf(["vars", "GREETING"])).toBe(10);
    expect(r.lineOf(["main"])).toBeNull();
    expect(r.lineOf(["kv_namespaces"])).toBeNull();
  });
});

describe("normalizeConfig", () => {
  it("toml and jsonc normalize to the same bindings", async () => {
    const j = norm(readJsonc(await fx("equivalent.jsonc")));
    const t = norm(readToml(await fx("equivalent.toml")), "wrangler-toml");
    expect(t.environments).toEqual(j.environments);
    expect(env(j, "default").bindings.map((b) => b.type)).toEqual(["kv", "d1", "r2", "var", "var"]);
    expect(env(j, "default").account_id_hash).toBe(digestText("0000000000000000000000000000a001"));
  });

  it("an assets block without a binding name declares no binding and is not unresolved", () => {
    const plain = norm(readJsonc('{"name":"w","assets":{"directory":"./public"}}'));
    expect(env(plain, "default").unresolved).toEqual([]);
    expect(env(plain, "default").bindings).toEqual([]);
    const named = norm(readJsonc('{"name":"w","assets":{"directory":"./public","binding":"ASSETS"}}'));
    expect(env(named, "default").bindings).toEqual([expect.objectContaining({ type: "other", name: "ASSETS", config_key: "assets" })]);
    // A name that is present but not a literal string is still unreadable.
    const odd = norm(readJsonc('{"name":"w","assets":{"directory":"./public","binding":42}}'));
    expect(env(odd, "default").unresolved).toEqual([{ key: "assets", reason: expect.any(String) }]);
  });

  it("a named environment does not inherit KV bindings and nothing is unresolved for them", () => {
    const c = norm(readJsonc('{"name":"w","kv_namespaces":[{"binding":"B","id":"0000000000000000000000000000000a"}],"env":{"staging":{}}}'));
    expect(env(c, "default").bindings).toHaveLength(1);
    expect(env(c, "staging").bindings).toEqual([]);
    expect(env(c, "staging").unresolved).toEqual([]);
  });

  it("named environments carry their own resource ids, and each env's worker name follows env-worker-name", async () => {
    const c = norm(readJsonc(await fx("two-envs.jsonc")));
    const id = (n: string) => env(c, n).bindings.find((b) => b.type === "kv")?.type === "kv" ? (env(c, n).bindings.find((b) => b.type === "kv") as { id: string }).id : null;
    expect(id("default")).toMatch(/a$/);
    expect(id("staging")).toMatch(/b$/);
    expect(id("production")).toMatch(/c$/);
    expect(env(c, "staging").worker_name).toBe("example-api-staging");
    expect(env(c, "staging").worker_name_provenance).toBe("inferred");
    expect(env(c, "production").worker_name).toBe("example-api-live");
    expect(env(c, "production").worker_name_provenance).toBe("documented");
    expect(env(c, "production").bindings.map((b) => b.type)).toEqual(["kv", "d1"]);
    // Inherited: triggers and exports. Not inherited: durable_objects bindings. Unknown: migrations.
    expect(env(c, "staging").crons).toEqual(["0 * * * *"]);
    expect(env(c, "staging").do.exports).toEqual([{ class_name: "Room", state: "created", storage: "sqlite" }]);
    expect(env(c, "staging").bindings.some((b) => b.type === "durable_object")).toBe(false);
    expect(env(c, "default").bindings.some((b) => b.type === "durable_object")).toBe(true);
    expect(env(c, "staging").do.migrations).toEqual([]);
    expect(env(c, "staging").unresolved).toEqual([{ key: "migrations", reason: expect.any(String) }]);
  });

  it("exports at the top level only are inherited by a named environment", () => {
    const c = norm(readJsonc('{"exports":{"Room":{"type":"durable-object","state":"created","storage":"sqlite"},"Api":{"type":"worker"}},"env":{"staging":{}}}'));
    expect(env(c, "staging").do.exports).toEqual([{ class_name: "Room", state: "created", storage: "sqlite" }]);
    expect(env(c, "staging").unresolved).toEqual([]);
  });

  it("lists a binding collection that is not a list of entries as unresolved, never as no bindings", () => {
    const c = norm(readJsonc('{"kv_namespaces":["bad"],"d1_databases":{"binding":"DB"},"queues":{"producers":[1]},"vars":["x"],"ai":"AI"}'));
    expect(env(c, "default").bindings).toEqual([]);
    expect(env(c, "default").unresolved.map((u) => u.key).sort()).toEqual(["ai", "d1_databases", "kv_namespaces", "queues", "vars"]);
    // A single object is how Wrangler writes some kinds (ai, browser): that is an entry, not a wrong shape.
    expect(env(norm(readJsonc('{"ai":{"binding":"AI"}}')), "default")).toMatchObject({ bindings: [{ name: "AI" }], unresolved: [] });
  });

  it("copies into an environment that a spread covers only the keys it cannot override, never inherited ones", () => {
    const p = analyzeConfig({
      path: "cloudflare.config.ts",
      text: 'const o = {};\nexport default { name: "w", account_id: "0000000000000000000000000000a001", triggers: { crons: ["* * * * *"] }, exports: { Slot: { type: "durable-object" } }, env: { staging: { ...o, migrations: [] } } };',
    });
    const c = norm({ value: p.value, dynamic: p.dynamic, lineOf: () => null, errors: [] }, "cloudflare-config-ts");
    // The spread may set its own account_id, crons and exports: the top level's are not this environment's for certain.
    expect(env(c, "staging")).toMatchObject({ account_id_hash: null, crons: [], do: { exports: [] } });
    expect(env(c, "staging").unresolved).toContainEqual({ key: "*", reason: expect.any(String) });
    expect(env(c, "default")).toMatchObject({ crons: ["* * * * *"], do: { exports: [{ class_name: "Slot" }] } });
  });

  it("r2: keeps the jurisdiction, default when left out and unknown when a spread may set it", () => {
    const literal = norm(readJsonc('{"r2_buckets":[{"binding":"A","bucket_name":"a"},{"binding":"B","bucket_name":"b","jurisdiction":"eu"}]}'));
    expect(env(literal, "default").bindings.map((b) => (b.type === "r2" ? b.jurisdiction : undefined))).toEqual(["default", "eu"]);
    const p = analyzeConfig({ path: "cloudflare.config.ts", text: 'const s = {};\nexport default { r2_buckets: [{ ...s, binding: "C", bucket_name: "c" }] };' });
    const spread = norm({ value: p.value, dynamic: p.dynamic, lineOf: () => null, errors: [] }, "cloudflare-config-ts");
    expect(env(spread, "default").bindings).toMatchObject([{ type: "r2", name: "C", bucket_name: "c", jurisdiction: null }]);
  });

  it("d1 and durable objects: an ID or script a spread may set is not known, never left out", () => {
    const literal = norm(readJsonc('{"d1_databases":[{"binding":"DB","database_name":"db"}],"durable_objects":{"bindings":[{"name":"S","class_name":"Slot"}]}}'));
    expect(env(literal, "default").bindings).toMatchObject([{ database_id: null }, { script_name: null }]);
    const p = analyzeConfig({
      path: "cloudflare.config.ts",
      text: 'const s = {};\nexport default { d1_databases: [{ ...s, binding: "DB", database_name: "db" }], durable_objects: { bindings: [{ ...s, name: "S", class_name: "Slot" }] } };',
    });
    const spread = norm({ value: p.value, dynamic: p.dynamic, lineOf: () => null, errors: [] }, "cloudflare-config-ts");
    // "": the spread may set database_id (which then decides the database) or script_name (another Worker's class).
    expect(env(spread, "default").bindings).toMatchObject([{ database_id: "", database_name: "db" }, { class_name: "Slot", script_name: "" }]);
  });

  it("vars: digit-only values of non-secret names are kept, secret-looking names never", () => {
    const c = norm(readJsonc('{"vars":{"KILL_SWITCH_CACHE_MS":"30000","API_TOKEN":"12345","NAME":"abc","NESTED":{"a":1}}}'));
    const v = (n: string) => env(c, "default").bindings.find((b) => b.name === n);
    expect(v("KILL_SWITCH_CACHE_MS")).toMatchObject({ kept_value: "30000", value_type: "string" });
    expect(v("API_TOKEN")).toMatchObject({ kept_value: null });
    expect(v("NAME")).toMatchObject({ kept_value: null });
    expect(v("NESTED")).toMatchObject({ kept_value: null, value_type: "object" });
  });

  it("dangerous values never appear in the result", () => {
    const text = '{"account_id":"0000000000000000000000000000a001","r2_buckets":[{"binding":"F","bucket_name":"b","experimental_s3_credentials":{"accessKeyId":"AKIA_CANARY","secretAccessKey":"SECRET_CANARY"}}],"d1_databases":[{"binding":"D","localConnectionString":"postgres://CANARY"}],"define":{"X":"DEFINE_CANARY"},"unsafe":{"bindings":[{"name":"U","secret":"UNSAFE_CANARY"}]}}';
    const out = JSON.stringify(norm(readJsonc(text)));
    for (const s of ["AKIA_CANARY", "SECRET_CANARY", "postgres", "DEFINE_CANARY", "UNSAFE_CANARY", "0000000000000000000000000000a001"]) expect(out).not.toContain(s);
  });

  it("an unknown top-level key lands in unknown_keys with its line", () => {
    const c = norm(readJsonc('{\n  "name": "w",\n  "foo": 1,\n  "env": { "s": { "bar": 2 } }\n}'));
    expect(c.unknown_keys).toEqual([
      { path: "foo", line: 3 },
      { path: "env.s.bar", line: 4 },
    ]);
  });

  it("other binding kinds keep only the name, the config key and remote", () => {
    const c = norm(readJsonc('{"ai":{"binding":"AI"},"vectorize":[{"binding":"V","index_name":"i"}],"hyperdrive":[{"binding":"H","id":"x","localConnectionString":"CANARY"}],"services":[{"binding":"S","service":"other"}],"queues":{"producers":[{"binding":"Q","queue":"q"}],"consumers":[{"queue":"q","max_retries":3,"dead_letter_queue":"dlq"}]}}'));
    expect(env(c, "default").bindings).toEqual([
      { type: "queue_producer", name: "Q", queue: "q" },
      { type: "service", name: "S", service: "other" },
      { type: "other", name: "AI", config_key: "ai", remote: false },
      { type: "other", name: "H", config_key: "hyperdrive", remote: false },
      { type: "other", name: "V", config_key: "vectorize", remote: false },
    ]);
    expect(env(c, "default").queue_consumers).toEqual([{ queue: "q", max_retries: 3, dead_letter_queue: "dlq" }]);
  });

  it("name-keyed kinds, assets, unsafe bindings and legacy module maps are read; top-level-only ones reach named environments", () => {
    const c = norm(readJsonc('{"assets":{"binding":"A","directory":"d"},"send_email":[{"name":"M"}],"ratelimits":[{"name":"R"}],"workflows":[{"name":"w","binding":"W","class_name":"X"}],"unsafe":{"bindings":[{"name":"U","type":"x","secret":"CANARY"}]},"wasm_modules":{"WM":"./a.wasm"},"env":{"s":{}}}'));
    const names = (n: string) => env(c, n).bindings.map((b) => `${b.type === "other" ? b.config_key : b.type}:${b.name}`).sort();
    expect(names("default")).toEqual(["assets:A", "ratelimits:R", "send_email:M", "unsafe:U", "wasm_modules:WM", "workflows:W"]);
    // Wrangler's validator inherits assets; wasm_modules is top-level-only and applies to every environment.
    expect(names("s")).toEqual(["assets:A", "wasm_modules:WM"]);
    expect(JSON.stringify(c)).not.toContain("CANARY");
  });

  it("a binding without a literal name is unresolved, not dropped silently", () => {
    const c = norm(readJsonc('{"kv_namespaces":[{"id":"1"}]}'));
    expect(env(c, "default").bindings).toEqual([]);
    expect(env(c, "default").unresolved).toEqual([{ key: "kv_namespaces", reason: expect.any(String) }]);
  });

  it("an environment that is not an object is unresolved with no Worker name; an env that is not a map is reported", () => {
    const c = norm(readJsonc('{"name":"w","env":{"s":"oops","t":null,"u":{}}}'));
    for (const name of ["s", "t"]) {
      expect(env(c, name).worker_name).toBeNull();
      expect(env(c, name).unresolved).toEqual([{ key: "*", reason: expect.any(String) }]);
    }
    expect(env(c, "u")).toMatchObject({ worker_name: "w-u", unresolved: [] });
    const list = norm(readJsonc('{"name":"w","env":[{"name":"s"}]}'));
    expect(list.environments.map((e) => e.name)).toEqual(["default"]);
    expect(env(list, "default").unresolved).toEqual([{ key: "env", reason: expect.any(String) }]);
  });

  it("looks keys up as own properties only: constructor and toString are unknown keys with no line", async () => {
    const c = norm(readJsonc('{"constructor":1,"toString":2,"env":{"s":{"hasOwnProperty":3}}}'));
    expect(c.unknown_keys.map((k) => k.path)).toEqual(["constructor", "toString", "env.s.hasOwnProperty"]);
    vi.mocked(runConfigParser).mockResolvedValue({ ok: true, value: {}, dynamic: [], lines: {} });
    expect((await readConfigTs("x")).lineOf(["constructor"])).toBeNull();
  });

  it("does not mutate the read it is given", () => {
    const r = readJsonc('{"kv_namespaces":[{"binding":"A"}]}');
    r.dynamic.push({ path: "kv_namespaces[0].id", line: 1 });
    norm(r);
    expect(r.value).toEqual({ kv_namespaces: [{ binding: "A" }] });
  });
});

describe("cloudflare.config.ts through the parser child", () => {
  const parsed = (over: Partial<ParsedConfig>): ParsedConfig => ({ ok: true, value: {}, dynamic: [], lines: {}, ...over });

  it("a spread makes that object's keys unknown, here the whole top level", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ value: { name: "w", kv_namespaces: [{ binding: "A", id: "1" }] }, dynamic: [{ path: "", line: 3 }], lines: { name: 2 } }));
    const r = await readConfigTs("export default {}");
    const c = norm(r, "cloudflare-config-ts");
    expect(env(c, "default").bindings).toEqual([]);
    expect(env(c, "default").worker_name).toBeNull();
    // The spread may set env as well, so which environments there are is not known either (review of PR #19, C4).
    expect(env(c, "default").unresolved).toEqual([{ key: "*", reason: expect.any(String) }, { key: "d1_databases", reason: expect.any(String) }, { key: "env", reason: expect.any(String) }]);
    expect(c.dynamic).toEqual([{ path: "", line: 3 }]);
  });

  it("a non-literal id keeps the other keys of that entry out and flags the key in its environment only", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(
      parsed({
        value: { name: "w", kv_namespaces: [{ binding: "A", id: "1" }], env: { staging: { kv_namespaces: [{ binding: "A", id: "2" }] } } },
        dynamic: [{ path: "env.staging.kv_namespaces[0].id", line: 9 }],
        lines: { "kv_namespaces[0].binding": 4 },
      }),
    );
    const r = await readConfigTs("export default {}");
    expect(r.lineOf(["kv_namespaces", 0, "binding"])).toBe(4);
    const c = norm(r, "cloudflare-config-ts");
    expect(env(c, "default").bindings).toHaveLength(1);
    expect(env(c, "staging").bindings).toEqual([]);
    expect(env(c, "staging").unresolved).toEqual([{ key: "kv_namespaces", reason: expect.any(String) }, { key: "kv_namespaces", reason: expect.any(String) }]);
  });

  it("a top-level spread of one key makes named environments unresolved for an inheritable key", () => {
    const c = norm({ value: { name: "w", triggers: {}, env: { staging: {} } }, lineOf: () => null, errors: [], dynamic: [{ path: "triggers.crons", line: 2 }] }, "cloudflare-config-ts");
    expect(env(c, "staging").unresolved).toEqual([{ key: "triggers", reason: expect.any(String) }]);
  });

  it("a spread inside one entry empties that entry; a spread inside one environment spares the others", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(
      parsed({
        value: { name: "w", kv_namespaces: [{ binding: "A", id: "1" }, { binding: "B", id: "2" }], env: { staging: { kv_namespaces: [{ binding: "A", id: "3" }] }, production: { kv_namespaces: [{ binding: "A", id: "4" }] } } },
        dynamic: [{ path: "kv_namespaces[0]", line: 3 }, { path: "env.staging", line: 8 }],
      }),
    );
    const c = norm(await readConfigTs("x"), "cloudflare-config-ts");
    expect(env(c, "default").bindings.map((b) => b.name)).toEqual(["B"]);
    expect(env(c, "default").unresolved).toEqual([{ key: "kv_namespaces", reason: expect.any(String) }, { key: "kv_namespaces", reason: expect.any(String) }]);
    expect(env(c, "staging").bindings).toEqual([]);
    expect(env(c, "staging").unresolved).toEqual([{ key: "*", reason: expect.any(String) }, { key: "d1_databases", reason: expect.any(String) }]);
    expect(env(c, "production").bindings).toHaveLength(1);
    expect(c.environments.map((e) => e.name)).toEqual(["default", "staging", "production"]);
  });

  // Later properties win in JavaScript: what comes after the last spread is certain; the rest of that object is not.
  it("a top-level spread keeps the keys written after it and leaves every other top-level key unknown", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(
      parsed({
        value: { name: "w", main: "src/index.ts", kv_namespaces: [{ binding: "A", id: "1" }], d1_databases: [{ binding: "D" }], env: { staging: {} } },
        dynamic: [{ path: "", line: 3, kept: ["kv_namespaces", "env"] }],
      }),
    );
    const c = norm(await readConfigTs("x"), "cloudflare-config-ts");
    expect(env(c, "default").bindings).toEqual([{ type: "kv", name: "A", id: "1", remote: false }]);
    expect(env(c, "default").unresolved).toEqual([{ key: "*", reason: expect.any(String) }, { key: "d1_databases", reason: expect.any(String) }]);
    // `name` and `main` came before the spread: unknown, so no worker name is guessed from them.
    expect(c.main).toBeNull();
    expect(env(c, "default").worker_name).toBeNull();
    expect(env(c, "staging").worker_name).toBeNull();
    expect(env(c, "staging").unresolved).toContainEqual({ key: "*", reason: expect.any(String) });
    expect(c.dynamic).toEqual([{ path: "", line: 3 }]);
  });

  it("a kept top-level name still names the Worker and its environments", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ value: { name: "w", env: { staging: {} } }, dynamic: [{ path: "", line: 2, kept: ["name", "env"] }] }));
    const c = norm(await readConfigTs("x"), "cloudflare-config-ts");
    expect(env(c, "default").worker_name).toBe("w");
    expect(env(c, "staging")).toMatchObject({ worker_name: "w-staging", worker_name_provenance: "inferred" });
  });

  it("a spread inside one entry or one environment keeps the keys written after it", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(
      parsed({
        value: { name: "w", kv_namespaces: [{ binding: "A", id: "1" }], env: { staging: { name: "s", kv_namespaces: [{ binding: "B", id: "2" }] } } },
        dynamic: [
          { path: "kv_namespaces[0]", line: 3, kept: ["binding"] },
          { path: "env.staging", line: 6, kept: ["kv_namespaces"] },
        ],
      }),
    );
    const c = norm(await readConfigTs("x"), "cloudflare-config-ts");
    // The spread came before `remote` too: it may set `remote: true`, so the flag is not known (null), never false.
    expect(env(c, "default").bindings).toEqual([{ type: "kv", name: "A", id: null, remote: null }]);
    expect(env(c, "default").unresolved).toEqual([{ key: "kv_namespaces", reason: expect.any(String) }]);
    // A list written after the environment's spread is literal whole: its entry's missing `remote` is false.
    expect(env(c, "staging").bindings).toEqual([{ type: "kv", name: "B", id: "2", remote: false }]);
    // The spread may set `name`, written before it: the environment's Worker name is not known.
    expect(env(c, "staging").worker_name).toBeNull();
    expect(env(c, "staging").unresolved).toContainEqual({ key: "*", reason: expect.any(String) });
  });

  // The parser child writes a key that is not an identifier as `env["eu-west"]`; normalization must read that path
  // back, or it clears the wrong object. Runs the child's own reader in-process (no mocked paths).
  it("reads the parser's paths for environment names that are not identifiers", async () => {
    vi.mocked(runConfigParser).mockImplementation(async (f) => analyzeConfig(f));
    const kv = (n: number) => `kv_namespaces: [{ binding: "KV", id: "0000000000000000000000000000a00${n}" }]`;
    const r = await readConfigTs(
      [
        'import { defineConfig } from "cf/config";',
        "const extra = {};",
        "const region = process.env.REGION;",
        "export default defineConfig({",
        '  name: "w",',
        `  ${kv(1)},`,
        "  env: {",
        `    "eu-west": { ...extra, ${kv(2)} },`,
        `    "eu.west": { ${kv(3)}, ...extra },`,
        `    "ap-south": { name: region, ${kv(4)} },`,
        `    staging: { ${kv(5)} },`,
        "  },",
        "});",
      ].join("\n"),
    );
    const c = norm(r, "cloudflare-config-ts");
    const ids = (name: string) => env(c, name).bindings.map((b) => (b.type === "kv" ? b.id : null));
    expect(c.environments.map((e) => e.name)).toEqual(["default", "eu-west", "eu.west", "ap-south", "staging"]);
    // Written after the spread: certain. Written before it: unknown, so not kept.
    expect(ids("eu-west")).toEqual(["0000000000000000000000000000a002"]);
    expect(ids("eu.west")).toEqual([]);
    // A value that is not a literal leaves every key of its object unknown (spec §8.1), and no Worker name is guessed.
    expect(ids("ap-south")).toEqual([]);
    expect(env(c, "ap-south").worker_name).toBeNull();
    for (const name of ["eu-west", "eu.west", "ap-south"]) expect(env(c, name).unresolved, name).toContainEqual({ key: "*", reason: expect.any(String) });
    expect(ids("staging")).toEqual(["0000000000000000000000000000a005"]);
    expect(env(c, "staging").unresolved).toEqual([]);
    expect(ids("default")).toEqual(["0000000000000000000000000000a001"]);
    expect(r.lineOf(["env", "eu-west", "kv_namespaces", 0, "id"])).toBe(8);
    expect(r.lineOf(["env", "staging", "kv_namespaces", 0, "id"])).toBe(11);
  });

  it("keeps own keys around a prototype setter and reads computed __proto__ as an own key", () => {
    const proto = analyzeConfig({ path: "cloudflare.config.ts", text: 'export default { name: "w",\n  __proto__: { d1_databases: [] } };' });
    expect(proto).toMatchObject({ ok: true, value: { name: "w" }, dynamic: [{ path: "", line: 2, kept: ["name"] }] });
    expect(Object.getPrototypeOf(proto.value)).toBe(Object.prototype);
    const own = analyzeConfig({ path: "cloudflare.config.ts", text: 'export default { name: "w", ["__proto__"]: { d1_databases: [] } };' });
    expect(own.dynamic).toEqual([]);
    expect(Object.hasOwn(own.value as object, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(own.value)).toBe(Object.prototype);
  });

  it("an environment whose own name is not a literal has no guessed Worker name", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ value: { name: "w", env: { staging: { kv_namespaces: [] } } }, dynamic: [{ path: "env.staging.name", line: 5 }] }));
    const c = norm(await readConfigTs("x"), "cloudflare-config-ts");
    expect(env(c, "staging").worker_name).toBeNull();
    expect(env(c, "staging").unresolved).toEqual([{ key: "*", reason: expect.any(String) }, { key: "d1_databases", reason: expect.any(String) }]);
  });

  it("a spread among the environments makes the environment list unknown", async () => {
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ value: { name: "w", env: { staging: {} } }, dynamic: [{ path: "env", line: 4 }] }));
    const c = norm(await readConfigTs("x"), "cloudflare-config-ts");
    expect(c.environments.map((e) => e.name)).toEqual(["default"]);
    expect(env(c, "default").unresolved).toEqual([{ key: "env", reason: expect.any(String) }]);
  });

  it("a throw or ok:false is not examined with a reason, never guessed", async () => {
    vi.mocked(runConfigParser).mockRejectedValue(new Error("SECRET parser text"));
    expect((await readConfigTs("x")).unreadable).toEqual({ reason: "parser_crash" });
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ ok: false, reason: "too_deep" }));
    expect((await readConfigTs("x")).unreadable).toEqual({ reason: "too_deep" });
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ ok: false, reason: "no_default_export" }));
    expect((await readConfigTs("x")).unreadable).toEqual({ reason: "unsupported_syntax" });
    vi.mocked(runConfigParser).mockResolvedValue(parsed({ ok: false, reason: "timeout" }));
    expect((await readConfigTs("x")).unreadable).toEqual({ reason: "parser_crash" });
  });
});

describe("loadProjectConfig", () => {
  it("reports a parse failure as not examined without source text, keeping the file digest", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), '{ "name": "FLAREPLAN_CANARY", ');
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l.config).toBeNull();
    expect(l.file?.path).toBe("wrangler.jsonc");
    expect(l.notExamined).toEqual([{ item: "wrangler.jsonc", reason: "unsupported_syntax" }]);
  });

  it("several configs: none is read, each file is named", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), "{}");
    await writeFile(join(repo, "wrangler.toml"), "");
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l).toMatchObject({
      config: null,
      file: null,
      notExamined: [
        { item: "wrangler.jsonc", reason: "not_configured" },
        { item: "wrangler.toml", reason: "not_configured" },
      ],
    });
  });

  // A placeholder, not a file name: a question listing the candidates must not offer a file that was never found.
  it("no config at all is reported without naming a file that does not exist", async () => {
    expect((await loadProjectConfig(repo, { project: "p" })).notExamined).toEqual([{ item: "wrangler config", reason: "not_configured" }]);
  });

  it("a config file it may not read is not examined, never a crash", async () => {
    await writeFile(join(repo, "wrangler.toml"), 'name = "w"');
    await chmod(join(repo, "wrangler.toml"), 0o000);
    try {
      // Skipped when the test runs as a user that can read anything.
      if (process.getuid?.() !== 0) expect(await loadProjectConfig(repo, { project: "p" })).toEqual({ config: null, file: null, notExamined: [{ item: "wrangler.toml", reason: "other" }] });
    } finally {
      await chmod(join(repo, "wrangler.toml"), 0o644);
    }
  });

  it("one config found by a scan that could not finish is named, not chosen", async () => {
    await mkdir(join(repo, "apps/a"), { recursive: true });
    await writeFile(join(repo, "apps/a/wrangler.jsonc"), "{}");
    await mkdir(join(repo, "locked"));
    await chmod(join(repo, "locked"), 0o000);
    try {
      // Skipped when the test runs as a user that can read anything.
      if (process.getuid?.() !== 0) expect((await loadProjectConfig(repo, { project: "p" })).notExamined).toEqual([{ item: "apps/a/wrangler.jsonc", reason: "not_configured" }]);
    } finally {
      await chmod(join(repo, "locked"), 0o755);
    }
  });

  it.each([
    ["wrangler.jsonc", "[".repeat(120_000)],
    ["wrangler.jsonc", `{"a":${"[".repeat(1001)}${"]".repeat(1001)}}`],
    ["wrangler.toml", `a = ${"[".repeat(1001)}${"]".repeat(1001)}\n`],
  ])("a %s nested too deep is not examined, and the run goes on", async (name, text) => {
    await writeFile(join(repo, name), text);
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l).toMatchObject({ config: null, file: { path: name }, notExamined: [{ item: name, reason: "too_deep" }] });
  });

  it("reads a toml config and lists every candidate", async () => {
    await writeFile(join(repo, "wrangler.toml"), await fx("equivalent.toml"));
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l.config?.format).toBe("wrangler-toml");
    expect(l.config?.candidates).toEqual(["wrangler.toml"]);
    expect(l.notExamined).toEqual([]);
  });

  it("examines named environments and exports, and reports what stays unresolved", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), await fx("two-envs.jsonc"));
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l.config?.environments.map((e) => e.name)).toEqual(["default", "staging", "production"]);
    expect(l.notExamined).toContainEqual({ item: "wrangler.jsonc#env.staging.migrations", reason: "other" });
    expect(l.notExamined.some((n) => n.item.endsWith("#exports"))).toBe(false);
    expect(l.notExamined.some((n) => n.item.endsWith("#env.staging"))).toBe(false);
  });

  it("a cloudflare.config.ts whose parser fails is not examined with a reason", async () => {
    await writeFile(join(repo, "cloudflare.config.ts"), "export default {}");
    vi.mocked(runConfigParser).mockRejectedValue(new Error("not built yet"));
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l.config).toBeNull();
    expect(l.notExamined).toEqual([{ item: "cloudflare.config.ts", reason: "parser_crash" }]);
  });

  it("an oversized config is not read", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), `{"name":"${"a".repeat(300_000)}"}`);
    const l = await loadProjectConfig(repo, { project: "p" });
    expect(l).toMatchObject({ config: null, file: null, notExamined: [{ item: "wrangler.jsonc", reason: "too_large" }] });
  });
});

it("finds a project-owned Worker in a directory named vendor", async () => {
  await mkdir(join(repo, "apps/vendor"), { recursive: true });
  await writeFile(join(repo, "wrangler.toml"), "");
  await writeFile(join(repo, "apps/vendor/wrangler.toml"), "");
  expect(await detectConfig(repo)).toEqual({ chosen: null, candidates: ["wrangler.toml", "apps/vendor/wrangler.toml"] });
});
