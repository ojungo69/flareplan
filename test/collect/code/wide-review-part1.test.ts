import { chmod, cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeFile } from "../../../src/collect/code/analyze.ts";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { listFiles, readInside } from "../../../src/collect/code/walk.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const workers = (name: string) => fileURLToPath(new URL(`../../../fixtures/workers/${name}`, import.meta.url));
const NOW = "2026-12-06T12:00:00.000Z";
const settings = { project: "booking-app" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) => facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

const scan = (text: string, kinds: Record<string, "kv" | "d1" | "queue_producer" | "r2" | "durable_object"> = { DB: "d1", KV: "kv" }) => {
  const r = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, kinds);
  if (!r.ok) throw new Error("parse failed");
  return r;
};

describe("wide-review Commit 1a: AST and analyze fixes", () => {
  it("OCR-34/CR-22 does not attribute a reassigned single-declaration alias to a binding", () => {
    const r = scan(`export default { async fetch(req, env) { let e = env; e = mock; return e.KV.put("k", "v"); } };`);
    expect(ofKind(r.facts, "kv.op")).toEqual([]);
    expect(r.notExamined?.some((n) => n.reason === "other")).toBe(true);
  });

  it("CR-15 lets a parameter shadow a named function expression self-name", () => {
    const r = scan(`export default { fetch: function env(req, env) { return env.KV.get("k"); } };`);
    expect(ofKind(r.facts, "kv.op")).toHaveLength(1);
  });

  it("CR-21 preserves an unwritten parameter's env binding through an uninitialized body var", () => {
    const r = scan(`export default { fetch(req = null, env) { var env; return env.KV.get("k"); } };`);
    expect(ofKind(r.facts, "kv.op")).toHaveLength(1);
  });

  it("CR-12 treats compound assignment LHS as a read for bindingsOffOther", () => {
    const r = scan(`export function f(e, fallback) { e.DB ??= fallback; }`);
    expect(r.notExamined).toContainEqual({ item: "src/index.ts:1", reason: "other" });
  });

  it("CR-23 walks process.env chains for ObjectPattern destructuring", () => {
    const r = scan(`export function f() { const { DB } = process.env.config; return DB; }`);
    expect(r.notExamined ?? []).toEqual([]);
  });

  it("OCR-8 matches a SQL numeric literal against a JS numeric bind", () => {
    const r = scan(`export async function claim(env: Env, user: string) {
      if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1").first()) return false;
      await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(1, user).run();
      return true;
    }`);
    expect(ofKind(r.facts, "d1.check-then-act")[0]?.same_value_columns).toEqual(["slot"]);
  });

  it("CR-20 does not emit returning mitigation when only meta.changes is checked", () => {
    const r = scan(`export async function claim(env: Env, slot: string) {
      if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;
      const res = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot) VALUES (?) RETURNING id").bind(slot).run();
      return res.meta.changes === 1;
    }`);
    const mitigations = ofKind(r.facts, "d1.check-then-act")[0]?.mitigations ?? [];
    expect(mitigations).toContain("checks_changes");
    expect(mitigations).not.toContain("returning");
  });

  it("CR-25 refuses to equate repeated member reads on getters or untrusted parameter objects", () => {
    const getter = scan(`export async function claim(env: Env) {
      let i = 0;
      const row = { get id() { return ++i; } };
      if (await env.DB.prepare("SELECT 1 FROM bookings WHERE id = ?").bind(row.id).first()) return false;
      await env.DB.prepare("INSERT INTO bookings (id) VALUES (?)").bind(row.id).run();
      return true;
    }`);
    expect(ofKind(getter.facts, "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();

    const unknownParam = scan(`export async function claim(env: Env, key: any) {
      if (await env.DB.prepare("SELECT 1 FROM bookings WHERE id = ?").bind(key.id).first()) return false;
      await env.DB.prepare("INSERT INTO bookings (id) VALUES (?)").bind(key.id).run();
      return true;
    }`);
    expect(ofKind(unknownParam.facts, "d1.check-then-act")[0]?.same_value_columns).toBeUndefined();
  });

  it("CR-28 pairs D1 check-then-act by execution scope rather than prepare scope", () => {
    const r = scan(`
      export function setup(env: Env) {
        const sel = env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?");
        const ins = env.DB.prepare("INSERT INTO bookings (slot) VALUES (?)");
        async function check(slot: string) { return sel.bind(slot).first(); }
        async function write(slot: string) { return ins.bind(slot).run(); }
        return { check, write };
      }
    `);
    expect(ofKind(r.facts, "d1.check-then-act")).toEqual([]);
  });
});

describe("wide-review Commit 1a: SQL, snapshot, walker and DO export fixes", () => {
  let base: string;
  let repo: string;

  const put = async (rel: string, text: string) => {
    await mkdir(join(repo, rel, ".."), { recursive: true });
    await writeFile(join(repo, rel), text);
  };

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-wr1a-")));
    repo = join(base, "repo");
    await cp(workers("booking-kv"), repo, { recursive: true });
    await put("wrangler.jsonc", '{ "name": "x", "main": "src/booking.ts", "d1_databases": [{ "binding": "DB", "database_name": "b", "database_id": "00000000-0000-0000-0000-000000000001" }] }');
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const ignoringClaim = (insertSql: string, selectSql = "SELECT 1 FROM bookings WHERE slot = ?") =>
    put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot: string, user: string) {",
        `  if (await env.DB.prepare("${selectSql}").bind(slot).first()) return false;`,
        `  const r = await env.DB.prepare("${insertSql}").bind(slot, user).run();`,
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n"),
    );

  it("S0R3-1 compares D1 identifiers with SQLite ASCII-only case folding (clé vs clÉ)", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (clé TEXT NOT NULL UNIQUE, clÉ TEXT, user TEXT);");
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot: string, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE clÉ = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (clÉ, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(snap.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);
  });

  it("S0R3-2 parses ALTER TABLE RENAME without space before quote and scopes unparsed RENAME", async () => {
    await put(
      "migrations/0002_bookings.sql",
      [
        "CREATE TABLE audit (x TEXT);",
        'ALTER TABLE audit RENAME"x" TO y;',
        "CREATE TABLE bookings (slot TEXT, user TEXT);",
      ].join("\n"),
    );
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual([]);
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [fact!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snap })).toMatchObject([{ status: "fail" }]);
  });

  it("S0R3-3 preserves table-defined UNIQUE when an unrelated DROP INDEX cannot be parsed", async () => {
    await put(
      "migrations/0002_bookings.sql",
      [
        "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE, user TEXT);",
        "DROP INDEX 'audit_x';",
      ].join("\n"),
    );
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot: string, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(snap.facts, "d1.check-then-act")[0]?.mitigations).toEqual(["unique_constraint"]);
  });

  it("S0R3-3b keeps plain INSERT unknown rather than unestablished fail when unparsed DROP INDEX may have left an explicit UNIQUE INDEX intact", async () => {
    await put(
      "migrations/0002_bookings.sql",
      [
        "CREATE TABLE bookings (slot TEXT NOT NULL, user TEXT);",
        "CREATE UNIQUE INDEX idx_bookings_slot ON bookings(slot);",
        "DROP INDEX 'audit_x';",
      ].join("\n"),
    );
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot: string, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [fact!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snap })).toMatchObject([{ status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("S0R3-2b marks unparsed table RENAME TO globally unknown so renamed target tables do not silently pass", async () => {
    await put(
      "migrations/0002_bookings.sql",
      [
        "CREATE TABLE audit (slot TEXT, user TEXT);",
        "ALTER TABLE audit RENAME TO 'bookings';",
      ].join("\n"),
    );
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [fact!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snap })).toMatchObject([{ status: "unknown", actions: [{ kind: "run_obligation" }] }]);
  });

  it("S0R3-4 handles SQLite 3.46 numeric underscores (1_000.) inside trigger CASE expressions", async () => {
    await put(
      "migrations/0002_bookings.sql",
      [
        "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE, user TEXT);",
        "CREATE TABLE audit (x INT);",
        "CREATE TRIGGER log AFTER UPDATE ON audit BEGIN SELECT CASE WHEN 1 THEN 1_000. END; END;",
      ].join("\n"),
    );
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual(["checks_changes", "unique_constraint", "on_conflict"]);
    expect(fact).not.toHaveProperty("conflict_trigger_unknown");
  });

  it.each([
    ["column-level INTEGER PRIMARY KEY DEFAULT 1", "CREATE TABLE bookings (id INTEGER PRIMARY KEY DEFAULT 1, slot TEXT, user TEXT);"],
    ["table-level PRIMARY KEY (id) on INTEGER DEFAULT 1", "CREATE TABLE bookings (id INTEGER DEFAULT 1, slot TEXT, user TEXT, PRIMARY KEY (id));"],
  ])("CB-1 does not treat omitted %s as conflicting on INSERT OR IGNORE", async (_, ddl) => {
    await put("migrations/0002_bookings.sql", ddl);
    await ignoringClaim("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)");
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact?.mitigations).toEqual([]);
  });

  it("CR-31 does not treat targeted ON CONFLICT(request_id) DO NOTHING as overriding slot UNIQUE ON CONFLICT REPLACE", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (request_id TEXT NOT NULL UNIQUE, slot TEXT NOT NULL UNIQUE ON CONFLICT REPLACE, user TEXT);");
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, requestId: string, slot: string, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  const r = await env.DB.prepare("INSERT INTO bookings (request_id, slot, user) VALUES (?, ?, ?) ON CONFLICT(request_id) DO NOTHING").bind(requestId, slot, user).run();',
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n"),
    );
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact?.mitigations).not.toContain("unique_constraint");
  });

  it("CR-33 scopes ON CONFLICT clauses to their individual constraint in a column definition", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT UNIQUE NOT NULL ON CONFLICT IGNORE, user TEXT);");
    await put(
      "src/booking.ts",
      [
        "export async function claimSlot(env: Env, slot: string, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
        "export async function claimGuarded(env: Env, slot: string, user: string) {",
        "  if (!slot) return false;",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const facts = ofKind(snap.facts, "d1.check-then-act");
    expect(facts.find((f) => f.fn === "claimSlot")?.mitigations).toEqual([]);
    expect(facts.find((f) => f.fn === "claimGuarded")?.mitigations).toEqual(["unique_constraint"]);
  });

  it("CR-34 does not open subdirectories under migrations_dir", async () => {
    await put("migrations/0001_bookings.sql", "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE, user TEXT);");
    await mkdir(join(repo, "migrations/archive"), { recursive: true });
    await writeFile(join(repo, "migrations/archive/old.sql"), "DROP TABLE bookings;");
    await chmod(join(repo, "migrations/archive"), 0o000);
    try {
      await put(
        "src/booking.ts",
        [
          "export async function claimSlot(env: Env, slot: string, user: string) {",
          '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
          '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
          "  return true;",
          "}",
        ].join("\n"),
      );
      const snap = await buildCodeSnapshot(repo, { ...settings, config: "wrangler.jsonc" }, NOW);
      expect(ofKind(snap.facts, "d1.check-then-act")[0]?.mitigations).toEqual(["unique_constraint"]);
    } finally {
      await chmod(join(repo, "migrations/archive"), 0o755);
    }
  });

  it("OCR-35 does not publish unique_constraints from a partial migration history", async () => {
    await put("migrations/0001_init.sql", "CREATE TABLE bookings (slot TEXT NOT NULL UNIQUE, user TEXT);");
    await symlink(join(base, "missing.sql"), join(repo, "migrations/0002_drop.sql"));
    await put("src/booking.ts", "export default { fetch() { return new Response('ok'); } };");
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    expect(snap.unique_constraints).toEqual([]);
  });

  it("OCR-37 requires non-nullability (schema NOT NULL or proven non-null JS value) for unique_constraint", async () => {
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT);");
    await put(
      "src/booking.ts",
      [
        "export async function claimNullable(env: Env, slot: string | null, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const nullableSnap = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(nullableSnap.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);

    // INTEGER PRIMARY KEY NOT NULL still auto-assigns rowids on NULL in SQLite.
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot INTEGER PRIMARY KEY NOT NULL, user TEXT);");
    const intPkSnap = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(intPkSnap.facts, "d1.check-then-act")[0]?.mitigations).toEqual([]);

    // A non-null guard in JS makes even a nullable UNIQUE safe.
    await put("migrations/0002_bookings.sql", "CREATE TABLE bookings (slot TEXT UNIQUE, user TEXT);");
    await put(
      "src/booking.ts",
      [
        "export async function claimGuarded(env: Env, slot: string | null, user: string) {",
        "  if (!slot) return false;",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = ?").bind(slot).first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    );
    const guardedSnap = await buildCodeSnapshot(repo, settings, NOW);
    expect(ofKind(guardedSnap.facts, "d1.check-then-act")[0]?.mitigations).toEqual(["unique_constraint"]);
  });

  it("OCR-9 bounds visited entries and notExamined omissions independently of accepted files", async () => {
    const dir = join(repo, "links");
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 600; i++) await symlink("missing.ts", join(dir, `bad-${String(i).padStart(4, "0")}.ts`));
    const notExamined: { item: string; reason: "too_large" | "outside_root" | "other" | "not_configured" | "unsupported_syntax" | "parser_crash" | "too_deep" | "orm_or_dynamic_sql" | "unknown_binding_kind" }[] = [];
    await listFiles(repo, "links", (n) => n.endsWith(".ts"), notExamined, 5000);
    expect(notExamined.length).toBeLessThanOrEqual(501);
    expect(notExamined.at(-1)).toMatchObject({ reason: "too_large" });
  });

  it("CR-43 blocks .envrc and .env-backup in walk readInside", async () => {
    await put(".envrc", "export SECRET=1");
    await put(".env-backup", "SECRET=1");
    const notes: any[] = [];
    expect(await readInside(repo, ".envrc", 1024, notes)).toBeNull();
    expect(await readInside(repo, ".env-backup", 1024, notes)).toBeNull();
    expect(notes).toHaveLength(2);
  });

  it("OCR-12 records exported_names on do.class only when exported by config.main", async () => {
    await put("wrangler.jsonc", '{ "name": "x", "main": "src/index.ts" }');
    await put("src/helper.ts", "export class HiddenRoom extends DurableObject {} export class SharedRoom extends DurableObject {}");
    await put("src/index.ts", 'export { SharedRoom } from "./helper"; class LocalOnly extends DurableObject {} export default { fetch() { return new Response("ok"); } };');
    const snap = await buildCodeSnapshot(repo, settings, NOW);
    const dos = ofKind(snap.facts, "do.class");
    expect(dos.find((f) => f.class_name === "SharedRoom")?.exported_names).toEqual(["SharedRoom"]);
    expect(dos.find((f) => f.class_name === "LocalOnly")?.exported_names).toBeUndefined();
    expect(dos.find((f) => f.class_name === "HiddenRoom")?.exported_names).toBeUndefined();
  });
});
