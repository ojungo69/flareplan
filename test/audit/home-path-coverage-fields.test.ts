// Audit, decision 21: a config string the reader leaves unread because it holds a home path must leave the run open
// and never be printed; the same config without the home path must reach complete. One row per key the reader lists
// (HOME_CHECKED), path fields in each spelling, and code that reads a binding by such a name. Harness and rows in
// ./home-path-coverage.ts; binding names are in ./home-path-coverage-bindings.test.ts.
import { describe, expect, it, vi } from "vitest";
import { BINDING_KEYS, HOME_CHECKED } from "../../src/collect/config/normalize.ts";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import { checkResults, D1, expectReadUnshown, expectUnread, FIELD_ROWS, H, PATH_ROWS, runAll, SHOWN_ROWS, TOP } from "./home-path-coverage.ts";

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

it("a migrations_dir in a repository directory that spells a home path once rooted is read, and inspect does not show it", async () => {
  const out = await runAll({ config: { ...TOP, d1_databases: [{ binding: "DB", ...D1, migrations_dir: "Users/x/migrations" }] } }, ["inspect"]);
  const snap = CodeSnapshot.parse(out.inspect!.env.results[0]);
  // Shown neither as written nor resolved (both root to /Users/x/...); the directory itself is a repository path.
  expect(snap.config!.environments[0]!.bindings.find((b) => b.type === "d1")).toMatchObject({ migrations_dir: "" });
});

describe("code that reads a binding by a name that holds a home path", () => {
  const home = { config: TOP, code: `export default { fetch(r, env) { return new Response(String(env["${H}/K"])); } };\n` };
  const computed = { config: TOP, code: "export default { fetch(r, env) { const k = r.url; return new Response(String(env[k])); } };\n" };
  const summary = (out: Awaited<ReturnType<typeof runAll>>) => checkResults(out.check).map((r) => `${r.rule} ${r.subject} ${r.status}`);

  it("never prints it, and ends as a computed name does", async () => {
    const [h, c] = [await runAll(home), await runAll(computed, ["inspect", "check"])];
    for (const [command, out] of Object.entries(h)) expect.soft(out.raw, command).not.toContain(H);
    expect(summary(h)).toEqual(summary(c));
    expect(h.check!.env.state).toBe(c.check!.env.state);
  });

  // Known gap (issue #18): code names follow the computed env[x], which no rule reports, so the run ends complete; before
  // decision 21 the name was read and reported as undeclared, and printed. This starts passing once #18 is fixed.
  it.fails("leaves the run open", async () => {
    const h = await runAll(home);
    for (const command of ["check", "next", "report"] as const) expect.soft(h[command]!.env.state, command).not.toBe("complete");
  });
});
