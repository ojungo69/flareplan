// Audit, decision 21: a config string the reader leaves unread because it holds a home path must leave the run open
// and never be printed; the same config without the home path must reach complete. One row per key the reader lists
// (HOME_CHECKED), path fields in each spelling, and code that reads a binding by such a name. Harness and rows in
// ./home-path-coverage.ts; binding names are in ./home-path-coverage-bindings.test.ts.
import { describe, expect, it, vi } from "vitest";
import { BINDING_KEYS, HOME_CHECKED } from "../../src/collect/config/normalize.ts";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import { CODE, D1, expectReadUnshown, expectUnread, FIELD_ROWS, H, PATH_ROWS, runAll, SHOWN_ROWS, TOP } from "./home-path-coverage.ts";

const CODE_HOME_DONE_WHEN = "the code reads no env binding by a name that holds a home-directory path";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

it("every key the reader lists for a home path has a row", () => {
  const covered = new Set([...BINDING_KEYS, ...FIELD_ROWS.map((r) => r.key), ...PATH_ROWS.map((r) => r.key)]);
  expect(HOME_CHECKED.filter((k) => !covered.has(k))).toEqual([]);
});

describe("a config string that holds a home path", () => {
  it.each(FIELD_ROWS.map((r) => [r.what, r] as const))("%s", async (_, row) => {
    await expectUnread(row);
  });
});

describe("a path field spelled to reach a home directory", () => {
  it.each(PATH_ROWS.map((r) => [r.what, r] as const))("%s", async (_, row) => {
    await expectUnread(row);
  });
});

describe("a path that spells a home path on its way into the repository is read, and never printed", () => {
  it.each(SHOWN_ROWS.map((r) => [r.what, r] as const))("%s", async (_, row) => {
    await expectReadUnshown(row);
  });
});

// What inspect shows of a config's D1 binding and main, for a config at `configFile`.
const shownConfig = async (setup: Parameters<typeof runAll>[0]) => {
  const out = await runAll(setup, ["inspect"]);
  const config = CodeSnapshot.parse(out.inspect!.env.results[0]).config!;
  return { main: config.main, d1: config.environments[0]!.bindings.find((b) => b.type === "d1") };
};

it("a path inside the repository that starts with no dot segment shows as written, a home directory's name or not (PR #19, C14)", async () => {
  const home = await shownConfig({ config: { ...TOP, main: "home/index.ts", d1_databases: [{ binding: "DB", ...D1, migrations_dir: "home/migrations" }] }, files: { "home/index.ts": CODE } });
  expect(home.main).toBe("home/index.ts");
  expect(home.d1).toMatchObject({ migrations_dir: "home/migrations" });
  const users = await shownConfig({ config: { ...TOP, d1_databases: [{ binding: "DB", ...D1, migrations_dir: "Users/x/migrations" }] } });
  expect(users.d1).toMatchObject({ migrations_dir: "Users/x/migrations" });
});

it("a migrations_dir in a repository directory that spells a home path as written and from its config is read, and inspect does not show it", async () => {
  // From a config in deploy/, ../Users/x/migrations is the repository's Users/x/migrations: read, yet it spells a home
  // path both as written and relative to the config, so it is not shown.
  const sub = await shownConfig({ config: { ...TOP, main: "../src/index.ts", d1_databases: [{ binding: "DB", ...D1, migrations_dir: "../Users/x/migrations" }] }, configFile: "deploy/wrangler.jsonc" });
  expect(sub.d1).toMatchObject({ migrations_dir: "" });
});

describe("code that reads a binding by a name that holds a home path", () => {
  // Every way the scanner reads a binding off the env. Unlike a computed env[x], such a name can be renamed, so it is a
  // gap of its own that leaves the run open (review of PR #19, CR2).
  const READS: [string, string][] = [
    ["a member", `export default { fetch(r, env) { return new Response(String(env["${H}/K"])); } };\n`],
    ["a destructured name", `export default { fetch(r, env) { const { "${H}/K": k } = env; return new Response(String(k)); } };\n`],
    ["a destructuring assignment", `export default { fetch(r, env) { let k; ({ "${H}/K": k } = env); return new Response(String(k)); } };\n`],
    ["a handler's parameter", `export default { fetch(r, { "${H}/K": k }) { return new Response(String(k)); } };\n`],
    ["an alias of env", `export default { fetch(r, env) { const e = env; return new Response(String(e["${H}/K"])); } };\n`],
    ["a receiver that may be env", `export default { fetch(r, env) { const e = r.url ? env : {}; return new Response(String(e["${H}/K"])); } };\n`],
    ["a typed helper's parameter", `interface Env { K: string }\nfunction get(e: Env) { return e["${H}/K"]; }\nexport default { fetch(r: Request, env: Env) { return new Response(String(get(env))); } };\n`],
    ["a KV read", `export default { async fetch(r, env) { return new Response(await env["${H}/KV"].get("k")); } };\n`],
    ["a queue send", `export default { async fetch(r, env) { await env["${H}/Q"].send("m"); return new Response("ok"); } };\n`],
  ];
  it.each(READS)("%s: never printed, and the run stays open with its own question", async (_, code) => {
    const h = await runAll({ config: TOP, code });
    for (const [command, out] of Object.entries(h)) expect.soft(out.raw, command).not.toContain(H);
    for (const command of ["check", "next", "report"] as const) {
      const env = h[command]!.env;
      expect.soft(env.errors, command).toEqual([]);
      expect.soft(["needs_input", "blocked_on_human"], command).toContain(env.state);
      expect.soft(env.actions.filter((a) => a.why.template === "code_home_binding_name").map((a) => a.done_when), command).toEqual([CODE_HOME_DONE_WHEN]);
    }
  });

  const open = async (code: string) => {
    const c = await runAll({ config: TOP, code });
    for (const command of ["check", "next", "report"] as const) {
      const { env, raw } = c[command]!;
      expect.soft(env.errors, command).toEqual([]);
      expect.soft(["needs_input", "blocked_on_human"], command).toContain(env.state);
      expect.soft(env.actions.filter((a) => a.why.template === "code_binding_read_unresolved"), command).toHaveLength(1);
      expect.soft(raw, command).not.toContain(H);
    }
  };
  it("a computed name leaves the run open (#18)", async () => {
    await open("export default { fetch(r, env) { const k = r.url; return new Response(String(env[k])); } };\n");
  });
  it("a name read through an untyped helper's parameter leaves the run open (#20)", async () => {
    await open(`function get(e) { return e["${H}/K"]; }\nexport default { fetch(r, env) { return new Response(String(get(env))); } };\n`);
  });
  it("passing a declared binding to a helper by a literal name resolves the question", async () => {
    const code = "function get(value) { return value; } export default { fetch(r, env) { return new Response(get(env.K)); } };";
    const c = await runAll({ config: { ...TOP, vars: { K: "ok" } }, code });
    for (const command of ["check", "next", "report"] as const) {
      expect(c[command]!.env.errors).toEqual([]);
      expect(c[command]!.env.state).toBe("complete");
    }
  });
});
