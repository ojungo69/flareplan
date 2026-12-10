import { describe, expect, it } from "vitest";
import { digestText } from "../../../src/core/canonical.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { DYNAMIC_REASON, type EnvTsconfig, HOME_PATH_REASON, normalizeConfig } from "../../../src/collect/config/normalize.ts";
import { readJsonc, type RawConfigRead } from "../../../src/collect/config/read.ts";
import type { ProjectConfig } from "../../../src/core/schema/config.ts";

// Decision 21 (docs/superpowers/specs/2026-12-11-home-path-decisions.md): a config string, key or value, that holds a
// home path is not read. It never enters the model; its key is listed in `unresolved` with the home-path reason.

const table = loadInheritanceTable();
const read = (cfg: object, meta?: { tsconfigs?: EnvTsconfig[] }) =>
  normalizeConfig(readJsonc(JSON.stringify(cfg)), "wrangler.jsonc", "wrangler-jsonc", table, digestText("x"), meta);
const HOME = { reason: HOME_PATH_REASON };
const unresolvedOf = (c: ProjectConfig, env = "default") => c.environments.find((e) => e.name === env)!.unresolved;
const names = (c: ProjectConfig, env = "default") => c.environments.find((e) => e.name === env)!.bindings.map((b) => b.name);
const ID = "0000000000000000000000000000000a";

describe("the config reader does not read a string that holds a home path", () => {
  it("an environment name: the environment is not read, and env is unresolved at the top level", () => {
    const c = read({ name: "w", main: "src/index.ts", env: { "/Users/x": { vars: { A: "1" } }, staging: { vars: { B: "2" } } } });
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    expect(c.environments.map((e) => e.name)).toEqual(["default", "staging"]);
    expect(unresolvedOf(c)).toContainEqual({ key: "env", ...HOME });
  });

  it("a binding name: the entry is not read", () => {
    const c = read({ name: "w", kv_namespaces: [{ binding: "/Users/x", id: ID }, { binding: "KV", id: ID }] });
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    expect(names(c)).toEqual(["KV"]);
    expect(unresolvedOf(c)).toEqual([{ key: "kv_namespaces", ...HOME }]);
  });

  it("a var name: the var is not read", () => {
    const c = read({ name: "w", vars: { "/Users/x": "on", PLAIN: "1" } });
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    expect(names(c)).toEqual(["PLAIN"]);
    expect(unresolvedOf(c)).toEqual([{ key: "vars", ...HOME }]);
  });

  it("a KV id: the binding stays, its id reads as one the config does not state literally", () => {
    const c = read({ name: "w", kv_namespaces: [{ binding: "KV", id: "/Users/x" }] });
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    expect(c.environments[0]!.bindings).toEqual([{ type: "kv", name: "KV", id: null, remote: false }]);
    // The field, not the key: the binding is read, so nothing that reads kv_namespaces as hiding a binding should.
    expect(unresolvedOf(c)).toEqual([{ key: "kv_namespaces.id", ...HOME }]);
  });

  it("a migrations_pattern that climbs out of the repository into a home directory", () => {
    const c = read({ name: "w", d1_databases: [{ binding: "DB", database_id: ID, migrations_pattern: "../Users/x/*.sql" }] });
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    // "": a pattern is set, so the default directory is not read, but which one is not known (C4 of the review).
    expect(c.environments[0]!.bindings[0]).toMatchObject({ migrations_pattern: "" });
    expect(unresolvedOf(c)).toEqual([{ key: "d1_databases.migrations_pattern", ...HOME }]);
  });

  it("a main that climbs out with backslashes, as a Windows path does", () => {
    const c = read({ name: "w", main: "..\\Users\\x\\index.ts" });
    expect(c.main).toBeNull();
    expect(unresolvedOf(c)).toEqual([{ key: "main", ...HOME }]);
  });

  it("every other string the reader keeps, each listed under its key", () => {
    const meta: { tsconfigs?: EnvTsconfig[] } = {};
    const c = read(
      {
        name: "/Users/x/worker",
        main: "../Users/x/index.ts",
        compatibility_date: "/Users/x",
        tsconfig: "../Users/x/tsconfig.json",
        "/Users/x": true,
        d1_databases: [
          { binding: "D1A", database_id: "/Users/x" },
          { binding: "D1B", database_id: ID, database_name: "/Users/x" },
          { binding: "D1C", database_id: ID, migrations_dir: "/Users/x/migrations" },
        ],
        r2_buckets: [{ binding: "R2A", bucket_name: "/Users/x" }, { binding: "R2B", bucket_name: "b", jurisdiction: "/Users/x" }],
        queues: {
          producers: [{ binding: "QP", queue: "/Users/x" }],
          consumers: [{ queue: "/Users/x" }, { queue: "q", dead_letter_queue: "/Users/x" }],
        },
        services: [{ binding: "SVC", service: "/Users/x" }],
        durable_objects: { bindings: [{ name: "DOA", class_name: "/Users/x" }, { name: "DOB", class_name: "B", script_name: "/Users/x" }] },
        exports: { "/Users/x": { type: "durable-object" }, Kept: { type: "durable-object", state: "/Users/x" } },
        migrations: [{ tag: "/Users/x", new_classes: ["A"] }, { tag: "v2", new_classes: ["/Users/x"] }],
        secrets: { required: ["/Users/x", "S"] },
        triggers: { crons: ["/Users/x"] },
        wasm_modules: { "/Users/x": "a.wasm" },
        ai: { binding: "/Users/x" },
        unsafe: { bindings: [{ name: "/Users/x", type: "x" }] },
        env: { staging: { "/Users/x": 1 } },
      },
      meta,
    );
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    const top = c.environments[0]!;
    expect(top.main).toBeNull();
    expect(c.main).toBeNull();
    expect(top.worker_name).toBeNull();
    expect(c.compatibility_date).toBeNull();
    expect(meta.tsconfigs?.[0]).toEqual({ env: "default", path: null, unresolved: true });
    expect(c.unknown_keys).toEqual([]);
    expect(top.bindings).toEqual([
      { type: "d1", name: "D1A", database_id: "", database_name: null, migrations_dir: null, remote: false },
      { type: "d1", name: "D1B", database_id: ID, database_name: null, migrations_dir: null, remote: false },
      // Not read, so its own migration files are not known; "" never falls back to the default directory (C4).
      { type: "d1", name: "D1C", database_id: ID, database_name: null, migrations_dir: "", remote: false },
      { type: "r2", name: "R2A", bucket_name: null, jurisdiction: "default", remote: false },
      { type: "r2", name: "R2B", bucket_name: "b", jurisdiction: null, remote: false },
      { type: "queue_producer", name: "QP", queue: "" },
      { type: "durable_object", name: "DOA", class_name: "", script_name: null },
      { type: "durable_object", name: "DOB", class_name: "B", script_name: "" },
      { type: "service", name: "SVC", service: "" },
    ]);
    // Both consumers are read: a queue or a dead letter queue that holds a home path reads as "" (C1 of the review).
    expect(top.queue_consumers).toEqual([{ queue: "", max_retries: null, dead_letter_queue: null }, { queue: "q", max_retries: null, dead_letter_queue: "" }]);
    expect(top.do).toEqual({ exports: [], migrations: [] });
    expect(top.secrets_required).toEqual(["S"]);
    expect(top.crons).toEqual([]);
    const keys = [
      ...["name", "main", "compatibility_date", "tsconfig", "unknown_keys", "d1_databases.migrations_dir", "d1_databases.database_id", "d1_databases.database_name"],
      ...["r2_buckets.bucket_name", "r2_buckets.jurisdiction", "queues.queue", "queues.consumers", "services.service", "durable_objects.class_name"],
      ...["durable_objects.script_name", "exports", "migrations", "secrets", "triggers", "wasm_modules", "ai", "unsafe"],
    ];
    expect(top.unresolved.map((u) => u.key).sort()).toEqual(keys.sort());
    expect(top.unresolved.every((u) => u.reason === HOME_PATH_REASON)).toBe(true);
    expect(unresolvedOf(c, "staging")).toContainEqual({ key: "unknown_keys", ...HOME });
  });

  it("a name with a hidden character, which output drops, is checked as output shows it", () => {
    const zw = "/U\u200Bsers/alice/ns";
    const c = read({ name: "w", env: { [zw]: { vars: { A: "1" } } }, kv_namespaces: [{ binding: zw, id: ID }] });
    expect(JSON.stringify(c)).not.toContain("sers/alice");
    expect(c.environments.map((e) => e.name)).toEqual(["default"]);
    expect(unresolvedOf(c)).toEqual(expect.arrayContaining([{ key: "env", ...HOME }, { key: "kv_namespaces", ...HOME }]));
  });

  it("a key under an environment, and a name that holds one once FlarePlan joins it with a dot", () => {
    // Labels join keys with dots (wrangler.jsonc#env.<name>.main), where a home path after a dot is easy to miss.
    const c = read({ name: "w", env: { staging: { "/Users/alice/work": { main: "src/index.ts" } }, "prod./Users/alice/p": { vars: { A: "1" } } } });
    expect(JSON.stringify(c)).not.toContain("/Users/alice");
    expect(c.environments.map((e) => e.name)).toEqual(["default", "staging"]);
    expect(c.unknown_keys).toEqual([]);
    expect(unresolvedOf(c, "staging")).toContainEqual({ key: "unknown_keys", ...HOME });
    expect(unresolvedOf(c)).toContainEqual({ key: "env", ...HOME });
  });

  it("a computed part under a key that holds a home path is reported at the key above it", () => {
    const raw: RawConfigRead = {
      value: { name: "w", vars: { "/Users/x": null, A: "1" }, env: { "/Users/x": { kv_namespaces: [{ binding: "K", id: null }] } } },
      lineOf: () => 1,
      errors: [],
      dynamic: [{ path: 'vars["/Users/x"]', line: 2 }, { path: 'env["/Users/x"].kv_namespaces[0].id', line: 3 }],
    };
    const c = normalizeConfig(raw, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    expect(c.dynamic).toEqual([{ path: "vars", line: 2 }, { path: "env", line: 3 }]);
    expect(unresolvedOf(c)).toEqual(expect.arrayContaining([{ key: "vars", reason: DYNAMIC_REASON }, { key: "env", reason: DYNAMIC_REASON }, { key: "env", ...HOME }]));
  });

  it("a key that holds a home path over a computed value lists the home path as well (C14)", () => {
    const raw: RawConfigRead = { value: { name: "w", vars: { "/Users/x/key": null } }, lineOf: () => 1, errors: [], dynamic: [{ path: 'vars["/Users/x/key"]', line: 2 }] };
    const c = normalizeConfig(raw, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));
    expect(unresolvedOf(c)).toEqual([{ key: "vars", reason: DYNAMIC_REASON }, { key: "vars", ...HOME }]);
  });

  it("a spread inside a key that holds a home path leaves the rest of its scope read (C5)", () => {
    const raw: RawConfigRead = {
      value: { name: "w", vars: { MODE: "on" }, "/Users/x/ignored": {}, env: { prod: { vars: { A: "1" }, "/Users/x/k": {} } } },
      lineOf: () => 1,
      errors: [],
      dynamic: [{ path: '["/Users/x/ignored"]', line: 2, kept: [] }, { path: 'env.prod["/Users/x/k"]', line: 3, kept: [] }],
    };
    const c = normalizeConfig(raw, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    expect(unresolvedOf(c)).toEqual([{ key: "unknown_keys", ...HOME }]);
    expect(unresolvedOf(c, "prod")).toEqual([{ key: "unknown_keys", ...HOME }]);
    expect(names(c)).toEqual(["MODE"]);
    expect(names(c, "prod")).toEqual(["A"]);
    expect(c.dynamic).toEqual([{ path: "unknown_keys", line: 2 }, { path: "env.prod", line: 3 }]);
  });

  it("a repository path that only looks like a home directory once rooted is still read", () => {
    // `home/index.ts` and `Users/app/migrations` stay inside the repository: rooted, they would read as /home/… and /Users/….
    const c = read({ name: "w", main: "home/index.ts", d1_databases: [{ binding: "DB", database_id: ID, migrations_dir: "Users/app/migrations" }] });
    expect(c.main).toBe("home/index.ts");
    expect(c.environments[0]!.bindings[0]).toMatchObject({ migrations_dir: "Users/app/migrations" });
    expect(unresolvedOf(c)).toEqual([]);
  });
});
