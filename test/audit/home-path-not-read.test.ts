import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../src/collect/code/snapshot.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { normalizeConfig } from "../../src/collect/config/normalize.ts";
import { readJsonc } from "../../src/collect/config/read.ts";
import { digestText } from "../../src/core/canonical.ts";
import type { Action } from "../../src/core/schema/actions.ts";
import { CodeSnapshot } from "../../src/core/schema/code.ts";
import type { ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { remoteRefusal } from "../../src/protocol/attest.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { bindingDeclaredVsUsed } from "../../src/rules/binding-declared-vs-used.ts";
import { bindingRemoteToProd } from "../../src/rules/binding-remote-to-prod.ts";
import { doClassDeclaration } from "../../src/rules/do-class-declaration.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { type ExecCall, fakeRunner, run, sandbox, seedDecision, writeUserConfig } from "../protocol/helpers-15b.ts";
import { codeUsing, model } from "../rules/deterministic-model.ts";

// Decision 21 (docs/superpowers/specs/2026-12-11-home-path-decisions.md): a home path in a config string, or in a
// binding name the code reads off the env, is not read. Not read is not absent: what may sit there still counts, as a
// computed part does, and every Action this asks for can become true with a value that holds no home path.

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

const NOW = "2026-12-11T09:00:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "home-paths" });
const ID = "0000000000000000000000000000000a";
const HOME_DONE_WHEN = /holds? no home-directory path/;
const table = loadInheritanceTable();
const config = (cfg: object): ProjectConfig =>
  normalizeConfig(readJsonc(JSON.stringify(cfg)), "wrangler.jsonc", "wrangler-jsonc", table, digestText("x"));
const doneWhen = (results: CheckResult[], template: string) =>
  results.flatMap((r) => r.actions).filter((a) => a.why.template === template).map((a) => a.done_when);

async function scan(files: Record<string, string>): Promise<CodeSnapshot> {
  const repo = await mkdtemp(join(tmpdir(), "fp-home-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, rel)), { recursive: true });
      await writeFile(join(repo, rel), text);
    }
    return await buildCodeSnapshot(repo, SETTINGS, NOW);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

describe("a binding name the code reads off the env", () => {
  it("is not read when it holds a home path: each read is a gap of its own, with no name (review of PR #19, CR2)", async () => {
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts", kv_namespaces: [{ binding: "KV", id: ID }] }),
      "src/index.ts": [
        'interface Env { "/Users/x/SECRET": string; KV: KVNamespace }',
        "export default {",
        "  async fetch(request: Request, env: Env): Promise<Response> {",
        '    await env["/Users/x/KV"].get("k");',
        '    await env["/Users/x/Q"].send("m");',
        '    const { "/Users/x/D": d } = env;',
        '    return new Response(String(d) + (await env.KV.get("k")));',
        "  },",
        "};",
      ].join("\n"),
    });
    expect(JSON.stringify(snap)).not.toContain("/Users/x");
    expect(snap.facts.filter((f) => f.kind === "env.use").map((f) => (f.kind === "env.use" ? f.binding : ""))).toEqual(["KV"]);
    for (const line of [4, 5, 6]) {
      expect(snap.scope.not_examined).toContainEqual({ item: `src/index.ts:${line}: home-path binding name omitted`, reason: "outside_root" });
    }
  });
});

describe("not read is not absent", () => {
  it("attest refuses before running anything when a remote binding's name holds a home path", async () => {
    const s = await sandbox("booking-kv");
    try {
      await writeUserConfig(s);
      await writeFile(
        join(s.repo, "wrangler.jsonc"),
        JSON.stringify({ name: "booking-api", main: "src/index.ts", kv_namespaces: [{ binding: "/Users/x/BOOKINGS", id: ID, remote: true }] }),
      );
      const { obligation } = await seedDecision(s);
      const calls: ExecCall[] = [];
      const { exit, env, raw } = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
      expect(exit).toBe(2);
      expect(calls).toHaveLength(0);
      expect(env.errors[0]).toMatchObject({
        code: "E_REMOTE_BINDING",
        path: "wrangler.jsonc#kv_namespaces",
        got: "config_unresolved",
        fix: { why: { template: "attest_config_dynamic", params: { keys: "kv_namespaces" } } },
      });
      expect(env.errors[0]!.fix!.done_when).toMatch(HOME_DONE_WHEN);
      expect(raw).not.toContain("/Users/x");
    } finally {
      await s.cleanup();
    }
  });

  it("attest refuses for a key that holds a home path, as for any key it does not know, without naming it", () => {
    const c = config({ name: "w", kv_namespaces: [{ binding: "KV", id: ID }], "/Users/x": [{ binding: "B", remote: true }] });
    const refusal = remoteRefusal(model({ config: c }), [], new Set(), "OBL-single-winner-0001");
    expect(JSON.stringify(refusal?.infos)).not.toContain("/Users/x");
    expect(refusal?.infos).toEqual([
      // The key has no name to point at, so the error names the config file (review round 3, C9).
      expect.objectContaining({ code: "E_REMOTE_BINDING", path: "wrangler.jsonc", got: "config_unresolved", fix: expect.objectContaining({ done_when: expect.stringMatching(HOME_DONE_WHEN) }) }),
    ]);
    // The key itself holds the home path, so values alone could all be clean and the refusal stay: the Action asks
    // for key names without one, in fixed words (C20 of the review), not for a key called unknown_keys.
    expect(refusal?.infos[0]?.fix?.done_when).toContain("every key name in the Wrangler config holds no home-directory path");
  });

  it("binding.declared-vs-used is unknown, never pass, for a binding declared only where the config is not read", async () => {
    // The only declaration of KV sits in an environment whose name holds a home path.
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts", env: { "/Users/x": { kv_namespaces: [{ binding: "KV", id: ID }] } } }),
      "src/index.ts": 'export default { async fetch(r: Request, env: { KV: KVNamespace }) { return new Response(await env.KV.get("k")); } };\n',
    });
    const results = bindingDeclaredVsUsed.evaluate(model({ config: snap.config!, code: snap }));
    expect(JSON.stringify(results)).not.toContain("/Users/x");
    expect(results.filter((r) => r.status === "pass")).toEqual([]);
    expect(results).toContainEqual(expect.objectContaining({ subject: "default.KV", status: "unknown" }));
    expect(doneWhen(results, "config_unresolved")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
  });
});

describe("an unread field leaves the rest of its binding read", () => {
  it.each([
    ["its database_name holds one", [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", database_name: "/Users/x" }]],
    ["a sibling left out for its name holds one", [{ binding: "/Users/x/OTHER", database_id: "00000000-0000-4000-8000-0000000000d2" }, { binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }]],
  ])("a D1 binding keeps its migrations when %s", async (_, d1) => {
    // Hidden migrations would drop the UNIQUE constraint below, and a linked check-then-act would fail unestablished.
    const files = () => ({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts", d1_databases: d1 }),
      "migrations/0001_init.sql": "CREATE TABLE slots (id TEXT NOT NULL, booked_by TEXT, UNIQUE (id));",
      "src/index.ts": [
        "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
        '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
        "  if (row) return false;",
        '  await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
        "export default { async fetch(r: Request, env: { DB: D1Database }) { await claim(env, 's', 'u'); return new Response('ok'); } };",
      ].join("\n"),
    });
    const snap = await scan(files());
    expect(JSON.stringify(snap)).not.toContain("/Users/x");
    expect(snap.facts.find((f) => f.kind === "d1.check-then-act")).toMatchObject({ mitigations: ["unique_constraint"] });
  });
});

describe("two different home paths never compare equal", () => {
  it("a code use and a declaration whose names hold different home paths do not match", async () => {
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts", kv_namespaces: [{ binding: "/Users/a/K", id: ID }] }),
      "src/index.ts": 'export default { async fetch(r: Request, env: any) { return new Response(await env["/Users/b/K"].get("k")); } };\n',
    });
    expect(JSON.stringify(snap)).not.toContain("/Users/");
    const results = bindingDeclaredVsUsed.evaluate(model({ config: snap.config!, code: snap }));
    expect(results.filter((r) => r.status === "pass")).toEqual([]);
    expect(JSON.stringify(results)).not.toContain("/Users/");
  });

  it("a Durable Object class and an export whose names hold different home paths do not match", () => {
    const c = config({
      name: "w",
      main: "src/index.ts",
      durable_objects: { bindings: [{ name: "DO", class_name: "/Users/a/C" }] },
      exports: { "/Users/b/C": { type: "durable-object" } },
    });
    const results = doClassDeclaration.evaluate(model({ config: c, code: codeUsing([]) }));
    expect(JSON.stringify(results)).not.toContain("/Users/");
    expect(results.filter((r) => r.status !== "unknown")).toEqual([]);
    expect(results.length).toBeGreaterThan(0);
  });
});

describe("an Action asked because of a home path can become true", () => {
  const all = (actions: Action[]) => actions.map((a) => a.done_when);

  it("binding.remote-to-prod asks for literal values that hold no home path", () => {
    const c = config({ name: "w", kv_namespaces: [{ binding: "KV", id: "/Users/x", remote: true }, { binding: "/Users/x", id: ID }] });
    const results = bindingRemoteToProd.evaluate(model({ config: c }));
    expect(doneWhen(results, "remote_binding_unread")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
    expect(doneWhen(results, "remote_binding_resource_unknown")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
    // An environment name is no value: the Action asks for names too.
    const envHome = bindingRemoteToProd.evaluate(model({ config: config({ name: "w", env: { "/Users/x": {} } }) }));
    expect(doneWhen(envHome, "remote_binding_unread")).toEqual([expect.stringContaining("names and values that hold no home-directory path")]);
  });

  it("queues.consumer-dlq asks for producers that hold no home path", () => {
    const c = config({ name: "w", queues: { producers: [{ binding: "/Users/x", queue: "jobs" }], consumers: [{ queue: "jobs", dead_letter_queue: "dlq" }, { queue: "dlq" }] } });
    const results = queuesConsumerDlq.evaluate(model({ config: c }));
    expect(doneWhen(results, "dlq_producers_unresolved")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
  });

  it("do.class-declaration asks for exports, migrations, script_name and class_name that hold no home path", () => {
    const exportsHome = config({ name: "w", main: "src/index.ts", exports: { "/Users/x": { type: "durable-object" } }, migrations: [{ tag: "v1", new_classes: ["A"] }] });
    // A migration whose tag holds a home path is kept (PR #19, C10): a class name that holds one leaves the class bound unknown.
    const migrationsHome = config({ name: "w", main: "src/index.ts", durable_objects: { bindings: [{ name: "D", class_name: "D" }] }, migrations: [{ tag: "v1", new_classes: ["/Users/x"] }] });
    const scriptHome = config({ name: "w", main: "src/index.ts", durable_objects: { bindings: [{ name: "D", class_name: "D", script_name: "/Users/x" }] } });
    const classHome = config({ name: "w", main: "src/index.ts", durable_objects: { bindings: [{ name: "D", class_name: "/Users/x" }] } });
    const evaluate = (c: ProjectConfig) => doClassDeclaration.evaluate(model({ config: c, code: codeUsing([]) }));
    expect(doneWhen(evaluate(exportsHome), "do_exports_unresolved")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
    expect(doneWhen(evaluate(migrationsHome), "do_class_undeclared")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
    expect(doneWhen(evaluate(scriptHome), "do_script_unresolved")).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
    const classResults = evaluate(classHome);
    expect(classResults).toHaveLength(1);
    expect(all(classResults[0]!.actions)).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
  });
});

describe("commands on a config that holds home paths", () => {
  it("inspect, check, next and report never print them, and stay honest about what is not read", async () => {
    const s = await sandbox("booking-kv");
    try {
      // booking-kv's code uses BOOKINGS: renamed to a home path, its declaration is not read, so real unknowns remain.
      await writeFile(
        join(s.repo, "wrangler.jsonc"),
        JSON.stringify({
          name: "booking-api",
          main: "src/index.ts",
          compatibility_date: "2026-11-01",
          kv_namespaces: [{ binding: "/Users/x/BOOKINGS", id: ID }, { binding: "CACHE", id: "/Users/x/cache" }],
          vars: { "/Users/x/MODE": "on" },
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_pattern: "../Users/x/*.sql" }],
          // An environment name that holds a home path, one with a hidden character output drops, one that holds it
          // after a dot, and a key that holds one under an environment that is read.
          env: { "/Users/x/staging": { vars: { A: "1" } }, "/U\u200Bsers/x/zw": {}, "qa./Users/x/qa": {}, prod: { "/Users/x/work": { main: "src/index.ts" } } },
        }),
      );
      const inspected = await run(s, ["inspect"]);
      expect(inspected.raw).not.toContain("/Users/x");
      const snap = CodeSnapshot.parse(inspected.env.results[0]);
      expect(snap.config!.environments[0]!.unresolved.map((u) => u.key).sort()).toEqual(["d1_databases.migrations_pattern", "env", "kv_namespaces", "kv_namespaces.id", "vars"]);
      for (const argv of [["check"], ["next"], ["report"], ["report", "--format", "json"]]) {
        const { exit, env, raw } = await run(s, argv);
        expect(raw, argv.join(" ")).not.toContain("/Users/x");
        expect(env.state, argv.join(" ")).not.toBe("complete");
        expect(exit, argv.join(" ")).toBe(4);
      }
    } finally {
      await s.cleanup();
    }
  });

  // The Markdown report shows a hidden character as a space, so "prefix\u200B/Users/x/key" would show as a home path
  // there, after a space (review of PR #19, C4): such a name is not read, in the config or in the code.
  it("the Markdown report never shows a name that spells a home path once a hidden character is a space", async () => {
    const s = await sandbox("booking-kv");
    const name = "prefix\u200B/Users/x/key";
    try {
      await writeFile(join(s.repo, "wrangler.jsonc"), JSON.stringify({ name: "booking-api", main: "src/index.ts", compatibility_date: "2026-11-01", kv_namespaces: [{ binding: name, id: ID }] }));
      await writeFile(join(s.repo, "src/index.ts"), `export default { async fetch(r: Request, env: any) { return new Response(await env[${JSON.stringify(name)}].get("k")); } };\n`);
      const { env, raw } = await run(s, ["report"]);
      const markdown = (env.results[0] as { report: { content: string } }).report.content;
      expect(markdown).not.toContain("Users/x");
      expect(raw).not.toContain("Users/x");
      expect(env.state).not.toBe("complete");
    } finally {
      await s.cleanup();
    }
  });
});
