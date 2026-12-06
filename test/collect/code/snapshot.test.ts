import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import { digestText } from "../../../src/core/canonical.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectConfig } from "../../../src/core/schema/config.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

// The real loader, wrapped so one test can add an environment the Task 7 stub does not read yet.
vi.mock("../../../src/collect/config/load.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/collect/config/load.ts")>();
  return { ...real, loadProjectConfig: vi.fn(real.loadProjectConfig) };
});

const workers = (name: string) => fileURLToPath(new URL(`../../../fixtures/workers/${name}`, import.meta.url));
const NOW = "2026-12-06T12:00:00.000Z";
const settings = { project: "booking-app" };

let base: string;
let repo: string;

async function useFixture(name: string): Promise<void> {
  await cp(workers(name), repo, { recursive: true });
}

async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(repo, rel, ".."), { recursive: true });
  await writeFile(join(repo, rel), text);
}

const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) => facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-snap-")));
  repo = join(base, "repo");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("code snapshot: config and digests", () => {
  beforeEach(() => useFixture("booking-kv"));

  it("normalizes the default environment without keeping secrets or the raw account ID", async () => {
    const s = await buildCodeSnapshot(repo, settings, NOW);
    const env = s.config?.environments[0];
    expect(env?.account_id_hash).toBe(digestText("00000000000000000000000000000001"));
    expect(env?.bindings).toContainEqual({ type: "kv", name: "BOOKINGS", id: "0000000000000000000000000000000a", remote: false });
    expect(env?.bindings).toContainEqual({ type: "var", name: "API_TOKEN", kept_value: null, value_type: "string", length: 27 });
    const text = JSON.stringify(s);
    expect(text).not.toContain("FLAREPLAN_CANARY_TOKEN_0001");
    expect(text).not.toContain("00000000000000000000000000000001");
  });

  it("keeps a digit-only var value whose name does not look secret", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), '{ "name": "x", "main": "src/index.ts", "vars": { "KILL_SWITCH_CACHE_MS": "30000", "SESSION_TTL_TOKEN": "123" } }');
    const vars = (await buildCodeSnapshot(repo, settings, NOW)).config?.environments[0]?.bindings;
    expect(vars).toContainEqual(expect.objectContaining({ name: "KILL_SWITCH_CACHE_MS", kept_value: "30000" }));
    expect(vars).toContainEqual(expect.objectContaining({ name: "SESSION_TTL_TOKEN", kept_value: null }));
  });

  it("digests content only: the clock does not change it, an edit does", async () => {
    const a = await buildCodeSnapshot(repo, settings, NOW);
    const b = await buildCodeSnapshot(repo, settings, "2027-01-01T00:00:00.000Z");
    expect(b.digest).toBe(a.digest);
    expect(b.id).toBe(a.id);
    await appendFile(join(repo, "src/booking.ts"), "\n// a comment only\n");
    expect((await buildCodeSnapshot(repo, settings, NOW)).digest).not.toBe(a.digest);
  });

  it("never picks one of several configs silently, and never follows a symlink", async () => {
    await writeFile(join(repo, "wrangler.toml"), 'name = "x"\n');
    await symlink(join(base, "elsewhere.ts"), join(repo, "src", "linked.ts"));
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.config).toBeNull();
    expect(s.scope.not_examined).toContainEqual({ item: "wrangler.jsonc", reason: "not_configured" });
    expect(s.scope.not_examined).toContainEqual({ item: "wrangler.toml", reason: "not_configured" });
    expect(s.scope.not_examined).toContainEqual({ item: "src/linked.ts", reason: "outside_root" });
  });

  it("cuts a scope item longer than 300 characters instead of failing the snapshot", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), '{ "name": "example-worker" }');
    const dir = `${"a".repeat(150)}/${"b".repeat(150)}`;
    await mkdir(join(repo, dir), { recursive: true });
    await symlink(join(base, "elsewhere.ts"), join(repo, dir, "linked.ts"));
    const item = `${dir}/linked.ts`;
    expect(item.length).toBeGreaterThan(300);
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.scope.not_examined).toContainEqual({ item: item.slice(0, 300), reason: "outside_root" });
  });

  it("shows an invisible character of a file name as an escape in the scope, never raw", async () => {
    await writeFile(join(repo, "wrangler.jsonc"), '{ "name": "example-worker" }');
    await put("src/index.ts", "export default {};\n");
    await put("src/pay\u{E0041}\uFE0F.ts", "export {};\n");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.scope.not_examined).toContainEqual({ item: "src/pay\\u{E0041}\\u{FE0F}.ts", reason: "other" });
    expect(JSON.stringify(s.scope)).not.toMatch(/[\u{E0000}-\u{E007F}\uFE0F]/u);
  });
});

describe("code snapshot: facts from the fixtures", () => {
  it("booking-kv: follows main's imports and keys env.use once per file and binding (spec §6.4)", async () => {
    await useFixture("booking-kv");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.files.map((f) => f.path)).toEqual(["src/booking.ts", "src/index.ts", "wrangler.jsonc"]);
    expect(ofKind(s.facts, "env.use").map((f) => [f.key, f.fn, f.loc])).toEqual([
      ["env.use:src/booking.ts#BOOKINGS", "claimSlot", { file: "src/booking.ts", line: 8, column: 27 }],
      ["env.use:src/index.ts#API_TOKEN", "fetch", { file: "src/index.ts", line: 10, column: 51 }],
    ]);
    expect(ofKind(s.facts, "kv.read-then-write").map((f) => f.key)).toEqual(["kv.read-then-write:src/booking.ts#claimSlot"]);
    // Both Env members are declared in the config (a KV namespace and a var), so neither is a secret candidate.
    expect(s.secret_names).toEqual([]);
    expect(s.scope.not_examined).toEqual([]);
  });

  it("booking-kv: keys stay the same when lines are added above", async () => {
    await useFixture("booking-kv");
    const keys = async () => (await buildCodeSnapshot(repo, settings, NOW)).facts.map((f) => f.key);
    const before = await keys();
    const text = await readFile(join(repo, "src/booking.ts"), "utf8");
    await writeFile(join(repo, "src/booking.ts"), `// moved down\n\nexport const LIMIT = 3;\n\n${text}`);
    expect(await keys()).toEqual(before);
  });

  it("notify-queue: the consumer fetches per message without acking or deduplicating", async () => {
    await useFixture("notify-queue");
    const s = await buildCodeSnapshot(repo, { project: "notify-app" }, NOW);
    expect(ofKind(s.facts, "queue.consumer")).toEqual([
      expect.objectContaining({ key: "queue.consumer:src/index.ts#queue", side_effects: ["external_fetch"], per_message_ack: false, dedup_signals: [] }),
    ]);
    expect(ofKind(s.facts, "queue.produce").map((f) => f.binding)).toEqual(["NOTIFY_QUEUE"]);
  });

  it("booking-d1: reads migrations_dir, records the migration's digest, and lists no primary key as a UNIQUE constraint", async () => {
    await useFixture("booking-d1");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    // slots.id is a PRIMARY KEY only: the list holds UNIQUE constraints (spec §8.1).
    expect(s.unique_constraints).toEqual([]);
    expect(s.files.map((f) => f.path)).toContain("migrations/0001_slots.sql");
    expect(ofKind(s.facts, "d1.statement").map((f) => [f.key, f.op, f.conditional, f.returning])).toEqual([["d1.statement:src/booking.ts#claimSlot", "update", true, true]]);
    expect(ofKind(s.facts, "d1.check-then-act")).toEqual([]);
  });
});

describe("code snapshot: constraints, secrets, and what it cannot see", () => {
  beforeEach(() => useFixture("booking-d1"));

  it("a check-then-act whose INSERT covers a UNIQUE column gains unique_constraint; one that skips it does not", async () => {
    await put("migrations/0002_holds.sql", "CREATE TABLE holds (id INTEGER PRIMARY KEY, slot TEXT NOT NULL, note TEXT, -- one hold per slot\n  UNIQUE (slot));\n");
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env, slot, user) {",
        '  if (await env.DB.prepare("SELECT 1 FROM holds WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO holds (slot) VALUES (?)").bind(slot).run();',
        "  return true;",
        "}",
        "export async function remark(env, slot, text) {",
        '  if (await env.DB.prepare("SELECT 1 FROM holds WHERE slot = ?").bind(slot).first()) return;',
        '  await env.DB.prepare("INSERT INTO holds (note) VALUES (?)").bind(text).run();',
        "}",
      ].join("\n"),
    );
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.unique_constraints).toEqual([{ table: "holds", columns: ["slot"] }]);
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => [f.fn, f.mitigations])).toEqual([
      ["claimSlot", ["unique_constraint"]],
      ["remark", []],
    ]);
  });

  const claimWith = (select: string, insert: string, binding = "DB") =>
    put(
      "src/booking.ts",
      [
        "export async function claimSlot(env, slot, user) {",
        `  if (await env.${binding}.prepare("${select}").bind(slot).first()) return false;`,
        `  await env.${binding}.prepare("${insert}").bind(crypto.randomUUID(), slot, user).run();`,
        "  return true;",
        "}",
      ].join("\n"),
    );
  const mitigations = async () => ofKind((await buildCodeSnapshot(repo, settings, NOW)).facts, "d1.check-then-act").map((f) => f.mitigations);

  // A constraint stops two bookings only if it is on what the SELECT tested and the INSERT can collide on it.
  it.each([
    ["a random primary key", "id TEXT PRIMARY KEY, slot TEXT, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (id, slot, user) VALUES (?, ?, ?)"],
    ["an unrelated UNIQUE column", "id INTEGER PRIMARY KEY, slot TEXT, email TEXT UNIQUE", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, email) VALUES (?, ?)"],
    ["an INSERT without a column list", "id TEXT PRIMARY KEY, slot TEXT, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings VALUES (?, ?, ?)"],
    ["a SELECT with OR", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ? OR user = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["an INSERT OR IGNORE whose result is not checked", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)"],
    ["an INSERT OR REPLACE", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT OR REPLACE INTO bookings (slot, user) VALUES (?, ?)"],
    ["an upsert", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?) ON CONFLICT(slot) DO UPDATE SET user = excluded.user"],
    [
      "an upsert whose end is past the fact's SQL cap",
      "slot TEXT UNIQUE, user TEXT",
      "SELECT 1 FROM bookings WHERE slot = ?",
      `INSERT INTO bookings (slot, user) VALUES (?, ?) /* ${"x".repeat(500)} */ ON CONFLICT(slot) DO UPDATE SET user = excluded.user`,
    ],
  ])("gives no unique_constraint for %s", async (_, columns, select, insert) => {
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (${columns});\n`);
    await claimWith(select, insert);
    expect(await mitigations()).toEqual([[]]);
  });

  it("a primary key the SELECT pins and the INSERT supplies is a mitigation, though not listed as UNIQUE", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT PRIMARY KEY, user TEXT);\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
    expect((await buildCodeSnapshot(repo, settings, NOW)).unique_constraints).toEqual([]);
  });

  it("counts a composite UNIQUE when the SELECT tests every column of it with =", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (date TEXT, time TEXT, user TEXT, UNIQUE (date, time));\n");
    await claimWith("SELECT 1 FROM bookings WHERE date = ? AND \\\"time\\\" = ?", "INSERT INTO bookings (date, time, user) VALUES (?, ?, ?)");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  // INSERT OR IGNORE / DO NOTHING skips a duplicate only when a UNIQUE or PRIMARY KEY makes it conflict; without one
  // every racer inserts, and `changes` is 1 for each of them.
  const ignoringClaim = (insert: string) =>
    put(
      "src/booking.ts",
      [
        "export async function claimSlot(env, slot, user) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        `  const r = await env.DB.prepare("${insert}").bind(slot, user).run();`,
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n"),
    );
  it.each([
    ["no constraint the INSERT can conflict on", "id INTEGER PRIMARY KEY, slot TEXT, user TEXT", []],
    ["a UNIQUE column the INSERT supplies", "id INTEGER PRIMARY KEY, slot TEXT UNIQUE, user TEXT", ["checks_changes", "unique_constraint", "on_conflict"]],
  ])("a checked INSERT OR IGNORE keeps its mitigations only with %s", async (_, columns, expected) => {
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (${columns});\n`);
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([expected]);
  });

  // drizzle-kit and Prisma change a SQLite table by rebuilding it, so the constraints of the new table end up under the
  // old name; a later migration may move it across files. Fed to the rule, the claim the UNIQUE guards stays silent.
  it.each([
    [
      "a UNIQUE in the new table's CREATE",
      "CREATE TABLE __new_bookings (id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE, user TEXT);\nINSERT INTO __new_bookings SELECT id, slot, user FROM bookings;\nDROP TABLE bookings;\nALTER TABLE __new_bookings RENAME TO bookings;\n",
    ],
    [
      "a unique index made after the rename, as drizzle-kit writes it",
      [
        "PRAGMA foreign_keys=OFF;--> statement-breakpoint",
        "CREATE TABLE `__new_bookings` (\n\t`id` integer PRIMARY KEY NOT NULL,\n\t`slot` text NOT NULL,\n\t`user` text\n);\n--> statement-breakpoint",
        'INSERT INTO `__new_bookings`("id", "slot", "user") SELECT "id", "slot", "user" FROM `bookings`;--> statement-breakpoint',
        "DROP TABLE `bookings`;--> statement-breakpoint",
        "ALTER TABLE `__new_bookings` RENAME TO `bookings`;--> statement-breakpoint",
        "PRAGMA foreign_keys=ON;--> statement-breakpoint",
        "CREATE UNIQUE INDEX `bookings_slot_unique` ON `bookings` (`slot`);",
      ].join("\n"),
    ],
  ])("follows a table rebuild that adds %s", async (_, rebuild) => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT, user TEXT);\n");
    await put("migrations/0003_rebuild.sql", rebuild);
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.unique_constraints).toEqual([{ table: "bookings", columns: ["slot"] }]);
    const [fact] = ofKind(s.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual(["checks_changes", "unique_constraint", "on_conflict"]);
    const m = heuristicModel("d1-race-linked");
    const linked = { ...m, code: s, requirements: m.requirements.map((r) => ({ ...r, input: { ...r.input, links: { code: [fact!.key] } } })) };
    expect(d1CheckThenAct.evaluate(linked)).toEqual([]);
  });

  // The dangerous direction: a constraint the migrations dropped must not still guard a claim.
  it("drops a table's constraints, unique indexes included, when a rebuild drops the table", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT, user TEXT);\nCREATE UNIQUE INDEX bookings_slot ON bookings (slot);\n");
    await put("migrations/0003_rebuild.sql", "CREATE TABLE new_bookings (id INTEGER PRIMARY KEY, slot TEXT, user TEXT);\nINSERT INTO new_bookings SELECT * FROM bookings;\nDROP TABLE bookings;\nALTER TABLE new_bookings RENAME TO bookings;\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.unique_constraints).toEqual([]);
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  // A unique index the replay cannot read as plain columns (on an expression, or partial) still makes some duplicates
  // conflict: the table is not known whole, so no mitigation of the claim is dropped, and none is added on its account.
  // A comment marker inside a seed string hides none of the statements after it.
  it.each([
    ["a unique index on an expression", "CREATE UNIQUE INDEX bookings_slot ON bookings (lower(slot));", [], ["checks_changes", "on_conflict"]],
    ["a partial unique index", "CREATE UNIQUE INDEX bookings_slot ON bookings (slot) WHERE user IS NOT NULL;", [], ["checks_changes", "on_conflict"]],
    [
      "a seed string with a comment marker before a unique index",
      "INSERT INTO routes VALUES ('/api/*');\nCREATE UNIQUE INDEX bookings_slot ON bookings (slot);\n/* done */",
      [{ table: "bookings", columns: ["slot"] }],
      ["checks_changes", "unique_constraint", "on_conflict"],
    ],
  ])("reads a checked INSERT OR IGNORE's table with %s", async (_, more, unique, expected) => {
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT, user TEXT);\n${more}\n`);
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.unique_constraints).toEqual(unique);
    const [fact] = ofKind(s.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual(expected);
    // Fed to the rule with a single-winner requirement linked, the claim the index guards stays silent.
    const m = heuristicModel("d1-race-linked");
    const linked = { ...m, code: s, requirements: m.requirements.map((r) => ({ ...r, input: { ...r.input, links: { code: [fact!.key] } } })) };
    expect(d1CheckThenAct.evaluate(linked)).toEqual([]);
  });

  // Its constraints before the rename are not in the migrations read: no claim is dropped on a guess.
  it("keeps a checked INSERT OR IGNORE's mitigations for a table renamed from one the migrations do not create", async () => {
    await put("migrations/0002_rename.sql", "ALTER TABLE legacy_bookings RENAME TO bookings;\n");
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["checks_changes", "on_conflict"]]);
  });

  // Nothing read says which constraints the table has: no claim is dropped on a guess.
  it("keeps a checked INSERT OR IGNORE's mitigations when no migration of its database was read", async () => {
    await rm(join(repo, "migrations"), { recursive: true });
    await ignoringClaim("INSERT INTO bookings (slot, user) VALUES (?, ?) ON CONFLICT DO NOTHING");
    expect(await mitigations()).toEqual([["checks_changes", "on_conflict"]]);
  });

  it("keeps a checked INSERT OR IGNORE's mitigations when the migrations read do not create its table", async () => {
    // booking-d1's migrations create `slots` only; `bookings` is made somewhere FlarePlan does not read.
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["checks_changes", "on_conflict"]]);
  });

  it("takes constraints from the binding's own migrations_dir only", async () => {
    await put(
      "wrangler.jsonc",
      JSON.stringify({
        name: "booking-api",
        main: "src/index.ts",
        d1_databases: [
          { binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: "migrations" },
          { binding: "AUDIT", database_name: "audit", database_id: "00000000-0000-4000-8000-0000000000d2", migrations_dir: "audit-migrations" },
        ],
      }),
    );
    await put("migrations/0002_holds.sql", "CREATE TABLE holds (slot TEXT, user TEXT);\n");
    await put("audit-migrations/0001_holds.sql", "CREATE TABLE holds (slot TEXT UNIQUE, user TEXT);\n");
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([[]]);
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)", "AUDIT");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  it("gives none when the binding's environments use different migrations dirs", async () => {
    await put("migrations/0002_holds.sql", "CREATE TABLE holds (slot TEXT UNIQUE, user TEXT);\n");
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
    const loaded = await loadProjectConfig(repo, settings);
    const top = loaded.config!.environments[0]!;
    const staging = { ...top, name: "staging", bindings: top.bindings.map((b) => (b.type === "d1" ? { ...b, migrations_dir: "migrations-staging" } : b)) };
    vi.mocked(loadProjectConfig).mockResolvedValueOnce({ ...loaded, config: ProjectConfig.parse({ ...loaded.config, environments: [top, staging] }) });
    expect(await mitigations()).toEqual([[]]);
  });

  it("interface Env { A?: string; KV: KVNamespace } with the config declaring KV gives the secret name A only", async () => {
    await put("wrangler.jsonc", '{ "name": "example-worker", "main": "src/index.ts", "kv_namespaces": [{ "binding": "KV", "id": "0000000000000000000000000000a001" }] }');
    await put("src/index.ts", "export interface Env { A?: string; KV: KVNamespace }\nexport default { async fetch() { return new Response(); } };\n");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.secret_names).toEqual([{ name: "A", source: "src/index.ts" }]);
  });

  it("oversized and deeply nested files are skipped with reasons, and the snapshot stays valid", async () => {
    await put("src/index.ts", 'import "./broken";\nimport "./deep";\nimport "./予約";\nimport "./big";\nimport "./missing";\nexport default { async fetch() { return new Response("ok"); } };\n');
    await put("src/broken.ts", "export const = ;\n");
    await put("src/deep.ts", `export const x = ${"[".repeat(5000)}${"]".repeat(5000)};\n`);
    await put("src/予約.ts", "export async function 予約(env) { return env['x y']; }\n");
    await put("src/big.ts", `export const blob = "${"x".repeat(2 * 1024 * 1024)}";\n`);
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.scope.not_examined).toEqual(
      expect.arrayContaining([
        { item: "src/big.ts", reason: "too_large" },
        { item: "src/broken.ts", reason: "unsupported_syntax" },
        { item: "src/deep.ts", reason: "too_deep" },
        { item: "src/index.ts: ./missing", reason: "other" },
      ]),
    );
    // A file that could not be parsed is not examined, though its digest still counts.
    expect(s.scope.examined.filter((p) => p.startsWith("src/"))).toEqual(["src/index.ts", "src/予約.ts"]);
    expect(s.files.map((f) => f.path)).toEqual(expect.arrayContaining(["src/broken.ts", "src/deep.ts"]));
    expect(ofKind(s.facts, "env.use").map((f) => f.key)).toContain("env.use:src/予約.ts#x$u0020y");
  });
});
