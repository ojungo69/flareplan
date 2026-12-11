import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted } from "../../../src/collect/code/snapshot.ts";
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
        "export async function claimSlot(env: Env, slot, user) {",
        '  if (await env.DB.prepare("SELECT 1 FROM holds WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO holds (slot) VALUES (?)").bind(slot).run();',
        "  return true;",
        "}",
        "export async function remark(env: Env, slot, text) {",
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

  // The check binds `check`, the INSERT `write`: a constraint counts only on a column both bind to the same value.
  const claimWith = (select: string, insert: string, binding = "DB", check = "slot", write = "slot, user") =>
    put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot, user, date, time) {",
        `  if (await env.${binding}.prepare("${select}").bind(${check}).first()) return false;`,
        `  await env.${binding}.prepare("${insert}").bind(${write}).run();`,
        "  return true;",
        "}",
      ].join("\n"),
    );
  const mitigations = async () => ofKind((await buildCodeSnapshot(repo, settings, NOW)).facts, "d1.check-then-act").map((f) => f.mitigations);
  const random = "crypto.randomUUID(), slot, user";

  // A constraint stops two bookings only if it is on what the SELECT tested and the INSERT can collide on it.
  it.each([
    ["a random primary key", "id TEXT PRIMARY KEY, slot TEXT, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (id, slot, user) VALUES (?, ?, ?)", random],
    ["an unrelated UNIQUE column", "id INTEGER PRIMARY KEY, slot TEXT, email TEXT UNIQUE", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, email) VALUES (?, ?)"],
    ["an INSERT without a column list", "id TEXT PRIMARY KEY, slot TEXT, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings VALUES (?, ?, ?)", random],
    ["a SELECT with OR", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ? OR user = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["a SELECT that compares the UNIQUE column with another column", "id INTEGER PRIMARY KEY, slot TEXT, owner TEXT UNIQUE, creator TEXT", "SELECT 1 FROM bookings WHERE slot = ? AND owner = creator", "INSERT INTO bookings (slot, owner, creator) VALUES (?, ?, ?)", "slot, user, user"],
    ["an INSERT of a quoted column whose name holds a space", 'id INTEGER PRIMARY KEY, "slot day" TEXT, slot TEXT UNIQUE, user TEXT', "SELECT 1 FROM bookings WHERE slot = ?", 'INSERT INTO bookings (\\"slot day\\", user) VALUES (?, ?)'],
    ["a DEFAULT string that reads UNIQUE", "id INTEGER PRIMARY KEY, slot TEXT NOT NULL DEFAULT 'UNIQUE', user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["a CHECK that lists 'unique'", "id INTEGER PRIMARY KEY, slot TEXT CHECK (slot IN ('unique', 'shared')), user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["a DEFAULT string that reads primary key", "slot TEXT DEFAULT 'primary key', user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["a UNIQUE with its own ON CONFLICT REPLACE", "slot TEXT UNIQUE ON CONFLICT REPLACE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["a table UNIQUE with its own ON CONFLICT IGNORE", "slot TEXT, user TEXT, UNIQUE (slot) ON CONFLICT IGNORE", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["a PRIMARY KEY with its own ON CONFLICT REPLACE", "slot TEXT PRIMARY KEY ON CONFLICT REPLACE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)"],
    ["an INSERT OR IGNORE whose result is not checked", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)"],
    ["an INSERT OR REPLACE", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT OR REPLACE INTO bookings (slot, user) VALUES (?, ?)"],
    ["an upsert", "slot TEXT UNIQUE, user TEXT", "SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?) ON CONFLICT(slot) DO UPDATE SET user = excluded.user"],
    [
      "an upsert whose end is past the fact's SQL cap",
      "slot TEXT UNIQUE, user TEXT",
      "SELECT 1 FROM bookings WHERE slot = ?",
      `INSERT INTO bookings (slot, user) VALUES (?, ?) /* ${"x".repeat(500)} */ ON CONFLICT(slot) DO UPDATE SET user = excluded.user`,
    ],
  ])("gives no unique_constraint for %s", async (_, columns, select, insert, write?: string) => {
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (${columns});\n`);
    await claimWith(select, insert, "DB", "slot", write);
    expect(await mitigations()).toEqual([[]]);
  });

  it("a primary key the SELECT pins and the INSERT supplies is a mitigation, though not listed as UNIQUE", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT NOT NULL PRIMARY KEY, user TEXT);\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
    expect((await buildCodeSnapshot(repo, settings, NOW)).unique_constraints).toEqual([]);
  });

  it.each([
    ["the same bind", "WHERE id = ?", "if (a) return;", ["id"], []],
    ["a different bind on the same statement", "WHERE id = ?", 'if (await select.bind("B").first()) return;', undefined, ["fail"]],
    ["an equality inside BETWEEN", "WHERE active BETWEEN 0 AND id = ?", "if (a) return;", undefined, ["fail"]],
  ] as const)("SCAN-19/20 gives the linked D1 rule only established equalities for %s", async (_, where, gate, columns, statuses) => {
    await put("migrations/0002_claims.sql", "CREATE TABLE claims (id TEXT UNIQUE, active INTEGER);");
    await put("src/booking.ts", `export async function claimSlot(env: Env) {
      const select = env.DB.prepare("SELECT id FROM claims ${where}");
      const a = await select.bind("A").first();
      ${gate}
      await env.DB.prepare("INSERT INTO claims(id,active) VALUES (?,0)").bind("A").run();
    }`);
    const code = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(code.facts, "d1.check-then-act");
    expect(fact?.same_value_columns).toEqual(columns);
    const model = heuristicModel("d1-race-linked");
    model.code = code;
    model.requirements[0]!.input.links = { code: [fact!.key] };
    expect(d1CheckThenAct.evaluate(model).map((r) => r.status)).toEqual(statuses);
  });

  it("counts a composite UNIQUE when the SELECT tests every column of it with =", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (date TEXT NOT NULL, time TEXT NOT NULL, user TEXT, UNIQUE (date, time));\n");
    await claimWith("SELECT 1 FROM bookings WHERE date = ? AND \\\"time\\\" = ?", "INSERT INTO bookings (date, time, user) VALUES (?, ?, ?)", "DB", "date, time", "date, time, user");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  // The INSERT's own OR clause overrides the constraint's: the second INSERT fails again.
  it("counts a constraint with its own ON CONFLICT REPLACE for an INSERT OR ABORT", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE ON CONFLICT REPLACE, user TEXT);\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT OR ABORT INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  // Rotation checks the old token and inserts a new one: the PRIMARY KEY never sees one key twice, so two requests with
  // one stolen token both pass the check and fork it.
  it("gives no unique_constraint when the INSERT writes another key than the one the check tested", async () => {
    await put("migrations/0002_tokens.sql", "CREATE TABLE refresh_tokens (token TEXT PRIMARY KEY, user_id TEXT);\n");
    await put(
      "src/booking.ts",
      [
        "export async function rotate(env: Env, oldToken) {",
        '  const row = await env.DB.prepare("SELECT user_id FROM refresh_tokens WHERE token = ?").bind(oldToken).first();',
        "  if (!row) return null;",
        '  await env.DB.prepare("DELETE FROM refresh_tokens WHERE token = ?").bind(oldToken).run();',
        "  const next = crypto.randomUUID();",
        '  await env.DB.prepare("INSERT INTO refresh_tokens (token, user_id) VALUES (?, ?)").bind(next, row.user_id).run();',
        "  return next;",
        "}",
      ].join("\n"),
    );
    expect(await mitigations()).toEqual([[]]);
  });

  // Two requests both pass the check, then each clears the key before its INSERT: the second deletes the first one's
  // row, both INSERTs succeed, and the UNIQUE never fires.
  it.each([
    ["a DELETE of the key", "DELETE FROM bookings WHERE slot = ?", []],
    ["an UPDATE that sets the key's column", "UPDATE bookings SET slot = NULL WHERE slot = ?", []],
    ["an UPDATE of another column", "UPDATE bookings SET user = NULL WHERE slot = ?", ["unique_constraint"]],
  ])("counts unique_constraint with %s between the check and the INSERT only when the key stays", async (_, between, expected) => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE, user TEXT);\n");
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot, user) {",
        '  if (await env.DB.prepare("SELECT user FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        `  await env.DB.prepare("${between}").bind(slot).run();`,
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const facts = ofKind((await buildCodeSnapshot(repo, settings, NOW)).facts, "d1.check-then-act");
    expect(facts.filter((f) => f.write_loc.line === 4).map((f) => f.mitigations)).toEqual([expected]);
  });

  it("reads UNIQUE and PRIMARY KEY only as constraints, not as words in a string or in a column's name", async () => {
    await put(
      "migrations/0002_bookings.sql",
      "CREATE TABLE bookings (id INTEGER PRIMARY KEY, \"unique\" TEXT, slot TEXT NOT NULL DEFAULT 'UNIQUE', kind TEXT CHECK (kind IN ('unique', 'shared')), user TEXT);\n",
    );
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.unique_constraints).toEqual([]);
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  // Wrangler applies `migrations_dir/*.sql`, never a sub-directory, in the order of the files' leading numbers.
  it("replays only the files Wrangler applies, in its order", async () => {
    await put("migrations/1_bookings.sql", "CREATE TABLE bookings (slot TEXT NOT NULL, user TEXT);\n");
    await put("migrations/2_unique.sql", "CREATE UNIQUE INDEX bookings_slot ON bookings (slot);\n");
    await put("migrations/10_drop.sql", "DROP INDEX bookings_slot;\n");
    await put("migrations/drafts/3_unique.sql", "CREATE UNIQUE INDEX bookings_slot_again ON bookings (slot);\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.files.map((f) => f.path)).not.toContain("migrations/drafts/3_unique.sql");
    expect(s.unique_constraints).toEqual([]);
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
    await rm(join(repo, "migrations/10_drop.sql"));
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  it("reads no constraint for a binding whose migrations_pattern names other files, and says so", async () => {
    await put(
      "wrangler.jsonc",
      JSON.stringify({
        name: "booking-api",
        main: "src/index.ts",
        d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: "migrations", migrations_pattern: "migrations/*/migration.sql" }],
      }),
    );
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT);\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
    const source = "wrangler.jsonc#d1_databases[0].migrations_pattern";
    expect(s.scope.not_examined).toContainEqual({ item: source, reason: "other" });
    expect(codeSnapshotUntrusted(s)).toContainEqual({ source, provenance: "observed", text: "migrations/*/migration.sql" });
  });

  // The rebuild that drops the UNIQUE is too large to read: the replayed history is not the table's.
  it("gives no unique_constraint from a history it could not read whole", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT);\n");
    await put(
      "migrations/0003_rebuild.sql",
      `-- ${"x".repeat(1024 * 1024)}\nCREATE TABLE new_bookings (slot TEXT, user TEXT);\nDROP TABLE bookings;\nALTER TABLE new_bookings RENAME TO bookings;\n`,
    );
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.scope.not_examined).toContainEqual({ item: "migrations/0003_rebuild.sql", reason: "too_large" });
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
  });

  // Index names are schema-wide: IF NOT EXISTS on a name already taken creates nothing.
  it.each([
    ["a unique index", "CREATE UNIQUE INDEX idx ON bookings (user);", []],
    ["a plain index", "CREATE INDEX idx ON bookings (user);", []],
    ["an index dropped since", "CREATE INDEX idx ON bookings (user);\nDROP INDEX idx;", ["unique_constraint"]],
  ])("reads CREATE UNIQUE INDEX IF NOT EXISTS over %s of that name", async (_, first, expected) => {
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT NOT NULL, user TEXT);\n${first}\n`);
    await put("migrations/0003_unique.sql", "CREATE UNIQUE INDEX IF NOT EXISTS idx ON bookings (slot);\n");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([expected]);
  });

  // A trigger body holds only INSERT, UPDATE, DELETE and SELECT: split on `;`, none of it changes a table or index.
  // An AFTER INSERT trigger still blocks `unique_constraint` (`conflict_trigger_unknown`), while AFTER UPDATE does not.
  it("replays a trigger's body as no change to tables or constraints", async () => {
    await put(
      "migrations/0002_bookings.sql",
      "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE, user TEXT);\nCREATE TABLE log (x TEXT);\nCREATE TRIGGER bookings_log AFTER INSERT ON bookings BEGIN INSERT INTO log (x) VALUES (NEW.slot); DELETE FROM log WHERE x IS NULL; END;\n",
    );
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(s.unique_constraints).toEqual([{ table: "bookings", columns: ["slot"] }]);
    expect(ofKind(s.facts, "d1.check-then-act")).toMatchObject([{ mitigations: [], conflict_trigger_unknown: true }]);

    await put(
      "migrations/0002_bookings.sql",
      "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE, user TEXT);\nCREATE TABLE log (x TEXT);\nCREATE TRIGGER bookings_log AFTER UPDATE ON bookings BEGIN INSERT INTO log (x) VALUES (NEW.slot); DELETE FROM log WHERE x IS NULL; END;\n",
    );
    const updated = await buildCodeSnapshot(repo, settings, NOW);
    expect(updated.unique_constraints).toEqual([{ table: "bookings", columns: ["slot"] }]);
    expect(ofKind(updated.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([["unique_constraint"]]);
  });

  // A spread in the D1 entry may set migrations_dir or migrations_pattern: the default directory is not its history.
  it("reads no migrations for a D1 binding whose entry a spread may set them in", async () => {
    await rm(join(repo, "wrangler.jsonc"));
    await put(
      "cloudflare.config.ts",
      [
        'const base = { migrations_dir: "db/migrations" };',
        "export default {",
        '  name: "booking-api",',
        '  main: "src/index.ts",',
        '  d1_databases: [{ ...base, binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],',
        "};",
      ].join("\n"),
    );
    await put("migrations/0002_holds.sql", "CREATE TABLE holds (slot TEXT UNIQUE, user TEXT);\n");
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)");
    const s = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(s.facts, "d1.check-then-act").map((f) => f.mitigations)).toEqual([[]]);
    // The unknown is in the scope, through the config's unresolved key.
    expect(s.scope.not_examined).toContainEqual({ item: "cloudflare.config.ts#d1_databases", reason: "other" });
  });

  // Later keys win: a spread before a literal d1_databases cannot change it, so its migrations are read.
  it("reads the migrations of literal env and d1_databases written after a spread of the whole config", async () => {
    await rm(join(repo, "wrangler.jsonc"));
    await put(
      "cloudflare.config.ts",
      [
        'const base = { compatibility_date: "2026-01-01" };',
        "export default {",
        "  ...base,",
        "  env: {},",
        '  name: "booking-api",',
        '  main: "src/index.ts",',
        '  d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: "migrations" }],',
        "};",
      ].join("\n"),
    );
    await put("migrations/0002_holds.sql", "CREATE TABLE holds (slot TEXT NOT NULL UNIQUE, user TEXT);\n");
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  it("reports a default migrations directory it cannot read, and says nothing of a missing one", async () => {
    await put("wrangler.jsonc", JSON.stringify({ name: "booking-api", main: "src/index.ts", d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1" }] }));
    await rm(join(repo, "migrations"), { recursive: true });
    expect((await buildCodeSnapshot(repo, settings, NOW)).scope.not_examined.map((n) => n.item)).not.toContain("migrations");
    await put("migrations", "not a directory\n");
    expect((await buildCodeSnapshot(repo, settings, NOW)).scope.not_examined).toContainEqual({ item: "migrations", reason: "other" });
  });

  // INSERT OR IGNORE / DO NOTHING skips a duplicate only when a UNIQUE or PRIMARY KEY makes it conflict; without one
  // every racer inserts, and `changes` is 1 for each of them.
  const ignoringClaim = (insert: string) =>
    put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot, user) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        `  const r = await env.DB.prepare("${insert}").bind(slot, user).run();`,
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n"),
    );
  it.each([
    ["no constraint the INSERT can conflict on", "id INTEGER PRIMARY KEY, slot TEXT, user TEXT", []],
    ["a UNIQUE column the INSERT supplies", "id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE, user TEXT", ["checks_changes", "unique_constraint", "on_conflict"]],
    ["a UNIQUE column with a non-null DEFAULT (SCAN-37)", "id INTEGER PRIMARY KEY, slot TEXT, user TEXT, singleton INTEGER UNIQUE NOT NULL DEFAULT 1", ["checks_changes", "on_conflict"]],
    ["an FK action and no column default (R2 SCAN-10)", "id INTEGER PRIMARY KEY, slot TEXT, user TEXT, owner TEXT UNIQUE REFERENCES parent(id) ON DELETE SET DEFAULT ON UPDATE CASCADE", []],
    ["a nonconstant default (R2 SCAN-16)", "id INTEGER PRIMARY KEY, slot TEXT, user TEXT, owner INTEGER UNIQUE DEFAULT (random())", []],
  ])("a checked INSERT OR IGNORE keeps its mitigations only with %s", async (_, columns, expected) => {
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (${columns});\n`);
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([expected]);
  });

  it("R2 SCAN-12 reads the default of a column added by a later migration", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT);");
    await put("migrations/0003_owner.sql", "ALTER TABLE bookings ADD COLUMN owner TEXT DEFAULT 'x'; CREATE UNIQUE INDEX by_owner ON bookings(owner);");
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([["checks_changes", "on_conflict"]]);
  });

  it("R3-14 preserves uncertainty about a composite unique key supplied by a default expression", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT, tenant TEXT DEFAULT (lower('ACME')), UNIQUE(slot, tenant));");
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const facts = ofKind(snapshot.facts, "d1.check-then-act");
    expect(facts).toMatchObject([{ mitigations: [], conflict_default_unknown: true }]);
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [facts[0]!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snapshot })).toMatchObject([{ status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("R3-15 forgets the default of a dropped column even if the name is reused", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT); ALTER TABLE bookings ADD COLUMN owner TEXT DEFAULT 'x';");
    await put("migrations/0003_owner.sql", "ALTER TABLE bookings DROP COLUMN owner; ALTER TABLE bookings ADD COLUMN owner TEXT; CREATE UNIQUE INDEX by_owner ON bookings(owner);");
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([[]]);
  });

  it("strips mitigations for a columnless INSERT OR IGNORE when the table has no unique or primary key", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT);");
    await ignoringClaim("INSERT OR IGNORE INTO bookings VALUES (?, ?)");
    expect(await mitigations()).toEqual([[]]);
  });

  it.each([
    [
      "an unquoted BEFORE INSERT ... RAISE(IGNORE) trigger",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON bookings WHEN EXISTS (SELECT 1 FROM bookings WHERE slot = NEW.slot) BEGIN SELECT RAISE(IGNORE); END;",
      "INSERT OR IGNORE INTO bookings VALUES (?, ?)",
    ],
    [
      "a quoted BEFORE INSERT ON \"bookings\" ... RAISE(IGNORE) trigger (C2)",
      'CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON "bookings" WHEN EXISTS (SELECT 1 FROM bookings WHERE slot = NEW.slot) BEGIN SELECT RAISE(IGNORE); END;',
      "INSERT OR IGNORE INTO bookings VALUES (?, ?)",
    ],
    [
      "an AFTER INSERT audit-log trigger (no body whitelist)",
      [
        "CREATE TABLE bookings (slot TEXT, user TEXT);",
        "CREATE TABLE audit (slot TEXT);",
        "CREATE TRIGGER log_booking AFTER INSERT ON bookings BEGIN INSERT INTO audit(slot) VALUES (NEW.slot); END;",
      ].join("\n"),
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "a BEFORE INSERT trigger using DO UPDATE under outer INSERT OR IGNORE (R3-1)",
      [
        "CREATE TABLE bookings (slot TEXT, user TEXT);",
        "CREATE TABLE locks (id INT UNIQUE, slot TEXT UNIQUE);",
        "CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN INSERT INTO locks(id, slot) VALUES (1, NEW.slot) ON CONFLICT(id) DO UPDATE SET slot = excluded.slot; END;",
      ].join("\n"),
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "a BEFORE INSERT trigger using INSERT OR IGNORE under outer INSERT OR ABORT ... ON CONFLICT DO NOTHING (R3-2)",
      [
        "CREATE TABLE bookings (slot TEXT, user TEXT);",
        "CREATE TABLE locks (slot TEXT UNIQUE);",
        "CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN INSERT OR IGNORE INTO locks(slot) VALUES (NEW.slot); END;",
      ].join("\n"),
      "INSERT OR ABORT INTO bookings (slot, user) VALUES (?, ?) ON CONFLICT DO NOTHING",
    ],
    [
      "a BEFORE INSERT trigger whose target table later renames a column (R3-3)",
      [
        "CREATE TABLE bookings (slot TEXT, user TEXT);",
        "CREATE TABLE locks (slot TEXT UNIQUE);",
        "CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN INSERT INTO locks(slot) VALUES (NEW.slot); END;",
        "ALTER TABLE locks RENAME COLUMN slot TO claim_key;",
      ].join("\n"),
      "INSERT INTO bookings (slot, user) VALUES (?, ?) ON CONFLICT DO NOTHING",
    ],
    [
      "a quoted trigger name containing a dot that survives DROP TRIGGER IF EXISTS guard (R2-5)",
      'CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER "booking.guard" BEFORE INSERT ON bookings BEGIN SELECT RAISE(IGNORE); END; DROP TRIGGER IF EXISTS guard;',
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "a main trigger that survives when DROP TRIGGER drops a TEMP trigger of the same name",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN SELECT 1; END; CREATE TEMP TRIGGER guard BEFORE INSERT ON bookings BEGIN SELECT 1; END; DROP TRIGGER guard;",
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "an AFTER INSERT trigger on a plain INSERT",
      'CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard AFTER INSERT ON "bookings" BEGIN SELECT RAISE(ABORT, \'dup\'); END;',
      "INSERT INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "an AFTER INSERT trigger followed by DROP INDEX (NEW.end / case$ do not swallow DROP INDEX)",
      [
        'CREATE TABLE bookings (slot TEXT, user TEXT, "end" INT, case$ INT);',
        "CREATE UNIQUE INDEX u_slot ON bookings(slot);",
        "CREATE TRIGGER log AFTER INSERT ON bookings BEGIN SELECT NEW.end, NEW.case$; END;",
        "DROP INDEX u_slot;",
      ].join("\n"),
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "a main trigger created with IF NOT EXISTS after a same-named trigger on a TEMP table (S0-4)",
      [
        "CREATE TABLE bookings (slot TEXT, user TEXT);",
        "CREATE TEMP TABLE scratch (x INT);",
        "CREATE TRIGGER guard BEFORE INSERT ON temp.scratch BEGIN SELECT 1; END;",
        "CREATE TRIGGER IF NOT EXISTS guard BEFORE INSERT ON bookings BEGIN SELECT 1; END;",
        "DROP TRIGGER temp.guard;",
      ].join("\n"),
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "an unparsed CREATE TRIGGER whose target table cannot be established",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER weird_syntax BEFORE INSERT bookings BEGIN SELECT 1; END;",
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "an unparsed DROP TRIGGER whose target cannot be established",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN SELECT 1; END; DROP TRIGGER guard extra;",
      "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "a table renamed from an earlier table outside the migrations on a plain INSERT",
      "ALTER TABLE legacy_bookings RENAME TO bookings;",
      "INSERT INTO bookings (slot, user) VALUES (?, ?)",
    ],
  ])("leaves d1.check-then-act unknown with an action for %s", async (_, ddl, insert) => {
    await put("migrations/0002_bookings.sql", ddl);
    await ignoringClaim(insert);
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const facts = ofKind(snapshot.facts, "d1.check-then-act");
    expect(facts).toMatchObject([{ mitigations: [], conflict_trigger_unknown: true }]);
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [facts[0]!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snapshot })).toMatchObject([{ status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("uses truthful wording when an unparsed trigger prevents ruling out an INSERT trigger (S0-6)", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER bad AFTER UPDATE bookings BEGIN SELECT 1; END;");
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const facts = ofKind(snapshot.facts, "d1.check-then-act");
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [facts[0]!.key] };
    const [res] = d1CheckThenAct.evaluate({ ...m, code: snapshot });
    expect(res).toMatchObject({ status: "unknown", actions: [{ kind: "run_obligation" }] });
    expect(res?.message).toMatch(/could not rule out/i);
  });

  it.each([
    [
      "a table-level FOREIGN KEY referencing a table named unique$ (S0-1)",
      "CREATE TABLE bookings (`foreign` TEXT, slot TEXT, user TEXT, FOREIGN KEY (slot) REFERENCES unique$(id));",
      null,
      "INSERT OR IGNORE INTO bookings (`foreign`, user) VALUES (?, ?)",
    ],
    [
      "a TEMP table with UNIQUE dropped with DROP TABLE temp.bookings leaving main.bookings unconstrained (S0-2)",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TEMP TABLE bookings (slot TEXT UNIQUE, user TEXT); DROP TABLE temp.bookings;",
      null,
    ],
    [
      "a DROP INDEX followed by an unterminated block comment at EOF (S0-3)",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE UNIQUE INDEX u_slot ON bookings(slot); DROP INDEX u_slot /* note",
      null,
    ],
    [
      "a table created in migrations with a partial index and then renamed (S0-5)",
      "CREATE TABLE old_bookings (slot TEXT, user TEXT); CREATE UNIQUE INDEX u_none ON old_bookings(slot) WHERE 0; ALTER TABLE old_bookings RENAME TO bookings;",
      null,
      "INSERT INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "a BEFORE INSERT trigger dropped by a later migration (C1)",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON bookings WHEN EXISTS (SELECT 1 FROM bookings WHERE slot = NEW.slot) BEGIN SELECT RAISE(IGNORE); END;",
      "DROP TRIGGER guard;",
    ],
    [
      "a BEFORE INSERT trigger dropped when the table is rebuilt",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN SELECT RAISE(IGNORE); END;",
      "CREATE TABLE __new_bookings (slot TEXT, user TEXT); DROP TABLE bookings; ALTER TABLE __new_bookings RENAME TO bookings;",
    ],
    [
      "a table renamed away with its INSERT trigger before a fresh table of the same name is created",
      "CREATE TABLE bookings (slot TEXT, user TEXT); CREATE TRIGGER guard BEFORE INSERT ON bookings BEGIN SELECT RAISE(IGNORE); END;",
      "ALTER TABLE bookings RENAME TO bookings_old; CREATE TABLE bookings (slot TEXT, user TEXT);",
    ],
    [
      "a non-ASCII column rename followed by re-adding the old column name (S0R2-1)",
      "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT); ALTER TABLE bookings RENAME COLUMN slot TO archivés; ALTER TABLE bookings ADD COLUMN slot TEXT;",
      null,
      "INSERT INTO bookings (slot, user) VALUES (?, ?)",
    ],
    [
      "an UPDATE trigger (not INSERT) followed by DROP INDEX referencing case$",
      [
        "CREATE TABLE bookings (slot TEXT, user TEXT, case$ INT);",
        "CREATE UNIQUE INDEX u_slot ON bookings(slot);",
        "CREATE TRIGGER log AFTER UPDATE ON bookings BEGIN SELECT NEW.case$; END;",
        "DROP INDEX u_slot;",
      ].join("\n"),
      null,
    ],
  ])("still fails a linked single-winner requirement for %s", async (_, firstSql, secondSql, insertSql = "INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)") => {
    await put("migrations/0002_bookings.sql", firstSql);
    if (secondSql) await put("migrations/0003_drop.sql", secondSql);
    await ignoringClaim(insertSql);
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const facts = ofKind(snapshot.facts, "d1.check-then-act");
    expect(facts).toMatchObject([{ mitigations: [] }]);
    expect(facts[0]).not.toHaveProperty("conflict_trigger_unknown");
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [facts[0]!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snapshot })).toMatchObject([{ status: "fail" }]);
  });

  it("drops pre-rename UNIQUE constraints when an ALTER TABLE RENAME cannot be parsed (S0R2-1)", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT); ALTER TABLE bookings RENAME weird_syntax;");
    await claimWith("SELECT 1 FROM bookings WHERE slot = ?", "INSERT INTO bookings (slot, user) VALUES (?, ?)");
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snapshot.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual([]);
  });

  it("recognizes UNIQUE on a column named check$ instead of skipping it as a CHECK constraint (S0R2-2)", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (check$ TEXT NOT NULL UNIQUE, user TEXT);");
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot, user) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE check$ = ?").bind(slot).first()) return false;',
        '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (check$, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n"),
    );
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snapshot.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual(["checks_changes", "unique_constraint", "on_conflict"]);
  });

  it("distinguishes numeric decimal points from qualified names inside trigger CASE expressions (S0R2-3)", async () => {
    await put(
      "migrations/0002_bookings.sql",
      [
        "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE, user TEXT);",
        "CREATE TABLE audit (x INT);",
        "CREATE TRIGGER log AFTER UPDATE ON audit BEGIN SELECT CASE WHEN 1 THEN 1. END; END;",
      ].join("\n"),
    );
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snapshot = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snapshot.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual(["checks_changes", "unique_constraint", "on_conflict"]);
    expect(fact).not.toHaveProperty("conflict_trigger_unknown");
  });

  it("parses parenthesized column defaults written without a space after DEFAULT", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT, tenant TEXT DEFAULT(lower('ACME')), UNIQUE(slot, tenant));");
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const unknownSnap = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(unknownSnap.facts, "d1.check-then-act")).toMatchObject([{ mitigations: [], conflict_default_unknown: true }]);

    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT, user TEXT, tenant TEXT DEFAULT('ACME'), UNIQUE(slot, tenant));");
    expect(await mitigations()).toEqual([["checks_changes", "on_conflict"]]);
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
    await put("migrations/0002_bookings.sql", `CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot TEXT NOT NULL, user TEXT);\n${more}\n`);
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

  // Nothing read says which constraints the table has: no claim is dropped on a guess. That holds for the default
  // directory, missing and so known empty; booking-d1 configures migrations_dir, and a configured directory that is
  // missing is not read, so the claim is unknown, not mitigated (decision 22).
  it("keeps a checked INSERT OR IGNORE's mitigations when no migration of its database was read", async () => {
    await rm(join(repo, "migrations"), { recursive: true });
    await ignoringClaim("INSERT INTO bookings (slot, user) VALUES (?, ?) ON CONFLICT DO NOTHING");
    expect(ofKind((await buildCodeSnapshot(repo, settings, NOW)).facts, "d1.check-then-act")).toMatchObject([
      { mitigations: [], conflict_trigger_unknown: true, migrations_unread: [{ cause: "dir_missing", env_index: 0, config_path: "d1_databases[0].migrations_dir" }] },
    ]);
    await put("wrangler.jsonc", JSON.stringify({ name: "booking-api", main: "src/index.ts", d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1" }] }));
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
    await put("audit-migrations/0001_holds.sql", "CREATE TABLE holds (slot TEXT NOT NULL UNIQUE, user TEXT);\n");
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)");
    expect(await mitigations()).toEqual([[]]);
    await claimWith("SELECT 1 FROM holds WHERE slot = ?", "INSERT INTO holds (slot, user) VALUES (?, ?)", "AUDIT");
    expect(await mitigations()).toEqual([["unique_constraint"]]);
  });

  it("gives none when the binding's environments use different migrations dirs", async () => {
    await put("migrations/0002_holds.sql", "CREATE TABLE holds (slot TEXT NOT NULL UNIQUE, user TEXT);\n");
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
    await put("src/予約.ts", "export async function 予約(env: Env) { return env['x y']; }\n");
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
