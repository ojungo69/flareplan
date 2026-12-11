import { afterEach, describe, expect, it } from "vitest";
import { digestText } from "../../../src/core/canonical.ts";
import { setHome } from "../../../src/core/home-path.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { DYNAMIC_REASON, type EnvTsconfig, HOME_PATH_REASON, HOME_UNKNOWN_KEY, normalizeConfig } from "../../../src/collect/config/normalize.ts";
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

  // Decision 20 reads these, and keeps one only when the config writes it, so other configs keep their digests.
  const decision20 = (v: string) => ({
    name: "w",
    kv_namespaces: [{ binding: "KV", id: ID, preview_id: v }],
    d1_databases: [{ binding: "DB", database_id: ID, preview_database_id: v }],
    r2_buckets: [{ binding: "R2", bucket_name: "b", preview_bucket_name: v }],
    durable_objects: { bindings: [{ name: "DO", class_name: "C", environment: v }] },
    services: [{ binding: "SVC", service: "s", environment: v, entrypoint: v }],
  });
  const decision20Bindings = (v: string) => [
    { type: "kv", name: "KV", id: ID, preview_id: v, remote: false },
    { type: "d1", name: "DB", database_id: ID, database_name: null, preview_database_id: v, migrations_dir: null, remote: false },
    { type: "r2", name: "R2", bucket_name: "b", preview_bucket_name: v, jurisdiction: "default", remote: false },
    { type: "durable_object", name: "DO", class_name: "C", script_name: null, environment: v },
    { type: "service", name: "SVC", service: "s", environment: v, entrypoint: v },
  ];

  it("a preview resource, an environment or an entrypoint: the binding stays, the field is not read (\"\") and is listed under it", () => {
    const c = read(decision20("/Users/x"));
    expect(JSON.stringify(c)).not.toContain("/Users/x");
    // Written, so kept, as "": not read, never left out as if the config did not write it.
    expect(c.environments[0]!.bindings).toEqual(decision20Bindings(""));
    const keys = ["kv_namespaces.preview_id", "d1_databases.preview_database_id", "r2_buckets.preview_bucket_name", "durable_objects.environment", "services.environment", "services.entrypoint"];
    expect(unresolvedOf(c).map((u) => u.key).sort()).toEqual(keys.sort());
    expect(unresolvedOf(c).every((u) => u.reason === HOME_PATH_REASON)).toBe(true);
  });

  it("the same fields without a home path are read as written, and nothing is unresolved", () => {
    const c = read(decision20("example-value"));
    expect(c.environments[0]!.bindings).toEqual(decision20Bindings("example-value"));
    expect(unresolvedOf(c)).toEqual([]);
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
    // A class or a migration is kept when only its state, its tag or another class holds a home path (PR #19, C10).
    expect(top.do).toEqual({ exports: [{ class_name: "Kept", state: "unspecified", storage: null }], migrations: [{ tag: "", classes: ["A"] }, { tag: "v2", classes: [] }] });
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
    expect(unresolvedOf(c)).toEqual(expect.arrayContaining([{ key: "vars", reason: DYNAMIC_REASON }, { key: "env", ...HOME }]));
    // The part sits in an environment that is not read: the other environments are read (CodeRabbit on PR #19, 4).
    expect(unresolvedOf(c)).not.toContainEqual({ key: "env", reason: DYNAMIC_REASON });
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
    // Never cut to an environment's own path, which would read as a part over the whole environment (PR #19, C2).
    expect(c.dynamic).toEqual([{ path: "unknown_keys", line: 2 }, { path: "env.prod.unknown_keys", line: 3 }]);
  });

  it("a repository path that only looks like a home directory once rooted is still read", () => {
    // `home/index.ts` and `Users/app/migrations` stay inside the repository: rooted, they would read as /home/… and /Users/….
    const c = read({ name: "w", main: "home/index.ts", d1_databases: [{ binding: "DB", database_id: ID, migrations_dir: "Users/app/migrations" }] });
    expect(c.main).toBe("home/index.ts");
    expect(c.environments[0]!.bindings[0]).toMatchObject({ migrations_dir: "Users/app/migrations" });
    expect(unresolvedOf(c)).toEqual([]);
  });
});

describe("review of PR #19: the reader", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));

  it("an environment that inherits a top-level tsconfig holding a home path lists it, as the top-level key (C9, CR5)", () => {
    const meta: { tsconfigs?: EnvTsconfig[] } = {};
    const c = read({ name: "w", tsconfig: "/Users/x/tsconfig.json", env: { staging: {} } }, meta);
    expect(unresolvedOf(c, "staging")).toContainEqual({ key: "tsconfig", ...HOME, inherited: true });
    expect(meta.tsconfigs).toContainEqual({ env: "staging", path: null, unresolved: true });
  });

  it("each environment's own compatibility_date is checked, and one it inherits (CR4)", () => {
    const own = read({ name: "w", compatibility_date: "2026-11-01", env: { staging: { compatibility_date: "/Users/x" } } });
    expect(unresolvedOf(own, "staging")).toContainEqual({ key: "compatibility_date", ...HOME });
    expect(unresolvedOf(own)).toEqual([]);
    const inherited = read({ name: "w", compatibility_date: "/Users/x", env: { staging: {} } });
    expect(unresolvedOf(inherited, "staging")).toContainEqual({ key: "compatibility_date", ...HOME, inherited: true });
    expect(JSON.stringify([own, inherited])).not.toContain("/Users/x");
  });

  it("a migration keeps its readable classes when its tag or one class holds a home path (C10)", () => {
    const c = read({ name: "w", migrations: [{ tag: "/Users/x/v1", new_classes: ["C", "/Users/x/D"], new_sqlite_classes: ["E"] }] });
    expect(c.environments[0]!.do.migrations).toEqual([{ tag: "", classes: ["C", "E"] }]);
    expect(unresolvedOf(c)).toEqual([{ key: "migrations", ...HOME }]);
  });

  it("an export keeps its class when its state or storage holds a home path (C10)", () => {
    const c = read({ name: "w", exports: { C: { type: "durable-object", state: "/Users/x/s", storage: "/Users/x/t" } } });
    expect(c.environments[0]!.do.exports).toEqual([{ class_name: "C", state: "unspecified", storage: null }]);
    expect(unresolvedOf(c)).toEqual([{ key: "exports", ...HOME }]);
    expect(JSON.stringify(c)).not.toContain("/Users/x");
  });

  it("a literal key or value that holds a home path, cleared by a sibling that is not literal, is listed for it (C11)", () => {
    const vars = ts({ name: "w", vars: { "/Users/x/K": "v", other: null } }, [{ path: "vars.other", line: 2 }]);
    expect(unresolvedOf(vars)).toEqual([{ key: "vars", reason: DYNAMIC_REASON }, { key: "vars", ...HOME }]);
    const kv = ts({ name: "w", kv_namespaces: [{ binding: "/Users/x/KV", id: ID }] }, [{ path: "kv_namespaces", line: 2, kept: [] }]);
    expect(unresolvedOf(kv)).toContainEqual({ key: "kv_namespaces", ...HOME });
    // A spread over a whole scope drops its keys: each that holds a home path is listed by its own name.
    const top = ts({ name: "w", main: "/Users/x/index.ts", "/Users/x/k": 1 }, [{ path: "", line: 2, kept: ["name"] }]);
    expect(unresolvedOf(top)).toEqual(expect.arrayContaining([{ key: "main", ...HOME }, { key: HOME_UNKNOWN_KEY, ...HOME }]));
    for (const c of [vars, kv, top]) expect(JSON.stringify(c)).not.toContain("/Users/x");
  });

  it("a home-path key in a known section that declares no binding is listed by the section's name (C16)", () => {
    const c = ts({ name: "w", observability: { enabled: true, "/Users/alice/key": null } }, [{ path: 'observability["/Users/alice/key"]', line: 2 }]);
    expect(unresolvedOf(c)).toEqual([{ key: "observability", reason: DYNAMIC_REASON }, { key: "observability", ...HOME }]);
  });
});

describe("delta review of PR #19: the reader", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));

  it("a string split by a control character that spells a home path once it is deleted is not read (C2)", () => {
    const c = read({ name: "w", r2_buckets: [{ binding: "R2", bucket_name: "/Us\ners/alice/file sk-abcdefghij\nklmnopqrst" }] });
    expect(unresolvedOf(c)).toEqual([{ key: "r2_buckets.bucket_name", ...HOME }]);
    expect(c.environments[0]!.bindings[0]).toMatchObject({ bucket_name: null });
  });

  it("a var's value that holds a home path, cleared by a part that is not literal, does not make the vars unread for it (C5)", () => {
    expect(unresolvedOf(ts({ name: "w", vars: { CACHE_DIR: "/home/alice/cache" } }, [{ path: "vars", line: 2, kept: [] }]))).toEqual([{ key: "vars", reason: DYNAMIC_REASON }]);
    expect(unresolvedOf(ts({ name: "w", vars: { DIR: "/home/alice/x" } }, [{ path: "", line: 2, kept: ["name"] }]))).not.toContainEqual({ key: "vars", ...HOME });
    const nested = ts({ name: "w", env: { prod: { vars: { DIR: "/home/alice/x" } } } }, [{ path: "", line: 2, kept: ["name"] }]);
    expect(unresolvedOf(nested)).not.toContainEqual({ key: "env", ...HOME });
    // A var's name that holds one is still listed.
    expect(unresolvedOf(ts({ name: "w", vars: { "/home/alice/K": "v" } }, [{ path: "vars", line: 2, kept: [] }]))).toContainEqual({ key: "vars", ...HOME });
  });

  it("a producer under a part that is not literal is listed under queues, as a producer is (C13, C15)", () => {
    const c = ts({ name: "w", queues: { producers: [{ binding: "/Users/alice/Q" }] } }, [{ path: "queues.producers[0]", line: 2, kept: [] }]);
    expect(unresolvedOf(c)).toContainEqual({ key: "queues", ...HOME });
    expect(unresolvedOf(c)).not.toContainEqual({ key: "unknown_keys", ...HOME });
  });
});

describe("second delta review of PR #19: the reader", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));

  it("C5: an environment named vars is an environment: its main that holds a home path, cleared by a spread, is listed", () => {
    const c = ts({ name: "w", env: { vars: { main: "/Users/alice/index.ts" } } }, [{ path: "env", line: 2, kept: [] }]);
    expect(unresolvedOf(c)).toContainEqual({ key: "env", ...HOME });
  });

  it("C6: a key that holds a home path inside a var's value, over a computed value, leaves the vars read for the home path", () => {
    const c = ts({ name: "w", vars: { SETTINGS: { "/home/alice/cache": null } } }, [{ path: 'vars.SETTINGS["/home/alice/cache"]', line: 2 }]);
    expect(unresolvedOf(c)).toEqual([{ key: "vars", reason: DYNAMIC_REASON }]);
  });

  it("C7: a literal key named queues.producers is a key FlarePlan does not know, not the producer list", () => {
    const c = ts({ name: "w", "queues.producers": "/home/alice/data", queues: { producers: [] } }, [{ path: "", line: 2, kept: ["queues"] }]);
    expect(unresolvedOf(c)).toContainEqual({ key: HOME_UNKNOWN_KEY, ...HOME });
    expect(unresolvedOf(c)).not.toContainEqual({ key: "queues", ...HOME });
  });
});

describe("final delta review of PR #19: the reader", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));

  it("a key named env inside an environment is that environment's data, not a map of environments", () => {
    const c = ts({ name: "w", env: { prod: { env: { nested: { vars: { DIR: "/home/alice/x" } } } } } }, [{ path: "env.prod", line: 2, kept: [] }]);
    expect(unresolvedOf(c, "prod").some((u) => u.reason === HOME_PATH_REASON)).toBe(true);
  });

  it("a literal key named queues.producers, cleared by a part inside it, is a key FlarePlan does not know", () => {
    const c = ts({ name: "w", "queues.producers": { a: "/home/alice/x" } }, [{ path: '["queues.producers"]', line: 2, kept: [] }]);
    expect(unresolvedOf(c)).toContainEqual({ key: HOME_UNKNOWN_KEY, ...HOME });
    expect(unresolvedOf(c)).not.toContainEqual({ key: "queues", ...HOME });
  });

  it("vars written as a list are no map of var names: a home path in them is listed", () => {
    const c = ts({ name: "w", vars: [{ "/home/alice/cache": null }] }, [{ path: 'vars[0]["/home/alice/cache"]', line: 2 }]);
    expect(unresolvedOf(c)).toContainEqual({ key: "vars", ...HOME });
  });
});

describe("CodeRabbit on PR #19, second pass: the reader", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));
  afterEach(() => setHome(null));

  it("an environment that builds its Worker name from a top-level name that holds a home path lists that name (2)", () => {
    expect(unresolvedOf(read({ name: "/Users/x", env: { prod: {} } }), "prod")).toContainEqual({ key: "name", ...HOME, inherited: true });
    expect(unresolvedOf(read({ name: "/Users/x", env: { prod: { name: "p" } } }), "prod")).toEqual([]);
    // One whose own keys are not all read may name itself: not asserted to take the top level's.
    const open = ts({ name: "/Users/x", env: { prod: {} } }, [{ path: "env.prod", line: 2, kept: [] }]);
    expect(unresolvedOf(open, "prod")).not.toContainEqual({ key: "name", ...HOME, inherited: true });
  });

  it("a path field cleared by a later spread is checked as the reader checks it, against the config's directory (3)", () => {
    setHome("/srv/profiles/alice");
    const spread = (main: string) => ts({ name: "w", main }, [{ path: "", line: 2, kept: ["name"] }]);
    expect(unresolvedOf(spread("../Users/x/index.ts"))).toContainEqual({ key: "main", ...HOME });
    expect(unresolvedOf(spread("../srv/profiles/x/../alice/index.ts"))).toContainEqual({ key: "main", ...HOME });
    // A path that stays inside the repository is read, so it is not unread for a home path when it is cleared either.
    expect(unresolvedOf(spread("./Users/a/../../src/x.ts"))).not.toContainEqual({ key: "main", ...HOME });
    // A D1 binding's migrations path is one too, by its position.
    const d1 = (dir: string) =>
      ts({ name: "w", d1_databases: [{ binding: "DB", database_name: "d", database_id: "i", migrations_dir: dir }] }, [{ path: "d1_databases[0]", line: 2, kept: ["binding"] }]);
    expect(unresolvedOf(d1("../srv/profiles/x/../alice/m"))).toContainEqual({ key: "d1_databases", ...HOME });
    expect(unresolvedOf(d1("./Users/a/../../m"))).not.toContainEqual({ key: "d1_databases", ...HOME });
    // Anywhere else a key named main is a plain string, checked as written.
    const nested = ts({ name: "w", build: { main: "./Users/a/../../src/x.ts" } }, [{ path: "", line: 2, kept: ["name"] }]);
    expect(unresolvedOf(nested).filter((u) => u.reason === HOME.reason)).toHaveLength(1);
  });

  it("a non-literal value under an environment whose name holds a home path keeps the other environments (4)", () => {
    const c = ts({ name: "w", env: { prod: {} } }, [{ path: 'env["/Users/x"]', line: 2 }]);
    expect(c.environments.map((e) => e.name)).toEqual(["default", "prod"]);
    expect(unresolvedOf(c)).toEqual([{ key: "env", ...HOME }]);
    // A part that is not literal over the whole env map still clears it.
    const spread = ts({ name: "w", env: { prod: {} } }, [{ path: "env", line: 2, kept: [] }]);
    expect(spread.environments.map((e) => e.name)).toEqual(["default"]);
  });

  it("an env, or an environment, written as a string that holds a home path is listed for it, and never kept (5)", () => {
    const top = read({ name: "w", env: "/Users/x" });
    expect(unresolvedOf(top)).toContainEqual({ key: "env", ...HOME });
    const named = read({ name: "w", env: { prod: "/Users/x" } });
    expect(unresolvedOf(named)).toContainEqual({ key: "env", ...HOME });
    const list = read({ name: "w", env: { prod: ["/Users/x"] } });
    expect(unresolvedOf(list)).toContainEqual({ key: "env", ...HOME });
    expect(JSON.stringify([top, named, list])).not.toContain("/Users/x");
    // An environment that is read reports its own parts: one with no home path leaves env read.
    expect(unresolvedOf(read({ name: "w", env: { prod: "p" } }))).not.toContainEqual({ key: "env", ...HOME });
  });
});

describe("last delta review of PR #19: the reader", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));

  it("an environment that is no object and holds a home path is listed though a spread clears it", () => {
    const c = ts({ name: "w", env: { prod: ["/Users/alice"] } }, [{ path: "env.prod[1]", line: 2 }, { path: "env", line: 3, kept: [] }]);
    expect(unresolvedOf(c)).toContainEqual({ key: "env", ...HOME });
  });

  it("a top-level name that holds a home path, cleared by a spread, is still the name an environment builds on", () => {
    const c = ts({ name: "/Users/alice", env: { prod: {} } }, [{ path: "", line: 2, kept: ["env"] }]);
    expect(unresolvedOf(c, "prod")).toContainEqual({ key: "name", ...HOME, inherited: true });
  });

  it("an environment's name that is no string is not its own: the top-level name it builds on is listed", () => {
    const c = ts({ name: "/Users/alice", env: { prod: { name: null } } }, []);
    expect(unresolvedOf(c, "prod")).toContainEqual({ key: "name", ...HOME, inherited: true });
  });
});

