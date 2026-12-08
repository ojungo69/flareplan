import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T05:15:00.000Z";
const SETTINGS = { project: "codex-r28" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-28 D1 constant PK, unknown fallback & reachability performance findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr28-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFiles(base: string, files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(base, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }
  }

  async function runD1Module(name: string, ddl: string, code: string) {
    const sub = join(dir, name);
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name,
        main: "src/index.ts",
        d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
      }),
      "migrations/0001_init.sql": ddl,
      "src/index.ts": code,
    });
    const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
    const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [fact.key] };
    return { snap, fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
  }

  function wrapClaim(bodyLines: string[]): string {
    return [
      "function getId(): number { return Date.now(); }",
      "export async function claim(env: { DB: D1Database }, id: number | null, reqId: number, note: string) {",
      ...bodyLines.map((l) => `  ${l}`),
      "}",
    ].join("\n");
  }

  describe("R28-1 resolves unchanging integer constants for D1 PK conflict checks and leaves unresolved keys unknown", () => {
    it.each([
      [
        "local const integer bound to explicit INTEGER PRIMARY KEY",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const fixedId = 42;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(fixedId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "chained const integers bound to explicit INTEGER PRIMARY KEY",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const baseId = 42;",
          "const fixedId = baseId;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(fixedId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "module-level const integer bound to explicit INTEGER PRIMARY KEY",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        [
          "const FIXED_ID = 42;",
          "export async function claim(env: { DB: D1Database }, note: string) {",
          '  if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(FIXED_ID, note).run();',
          "  return r.meta.changes === 1;",
          "}",
        ].join("\n"),
      ],
      [
        "negative integer constant bound to explicit INTEGER PRIMARY KEY",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const fixedId = -7;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(fixedId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "plain non-escaping object property holding integer constant",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const cfg = { id: 42 };",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(cfg.id, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "const integer bound via rowid alias on INTEGER PRIMARY KEY",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const fixedId = 42;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)").bind(fixedId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "const integer bound via rowid on implicit-rowid table",
        "CREATE TABLE slots (slot TEXT, note TEXT);",
        wrapClaim([
          "const fixedId = 42;",
          'if (await env.DB.prepare("SELECT rowid FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (rowid, slot, note) VALUES (?, ?, ?)").bind(fixedId, note, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "const integer bound to columnless INSERT OR IGNORE",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const fixedId = 42;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, ?)").bind(fixedId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
    ])("keeps checks_changes and on_conflict for %s", async (label, ddl, code) => {
      const { fact, results } = await runD1Module(`r28-const-ok-${label.replace(/\W+/g, "-")}`, ddl, code);
      expect(fact.mitigations, label).toContain("checks_changes");
      expect(fact.mitigations, label).toContain("on_conflict");
      expect(results, label).toEqual([]);
    });

    it.each([
      [
        "reassigned let integer",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "let fixedId = 42;",
          "fixedId = 43;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(fixedId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "function call return value",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const dynId = getId();",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(dynId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "non-integer float constant",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          "const floatId = 1.5;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(floatId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "string literal constant",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          'const strId = "42";',
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(strId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "SQL expression in explicit INTEGER PRIMARY KEY",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (abs(1), ?)").bind(note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "multi-row explicit-column INSERT OR IGNORE",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        wrapClaim([
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (1, ?), (2, ?)").bind(note, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "unguarded nullable param in explicit id column",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        wrapClaim([
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(id, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "guarded non-matching param in explicit rowid alias",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        wrapClaim([
          "if (!reqId) return false;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)").bind(reqId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
    ])("leaves conflict_default_unknown (status unknown, never fail or pass) for %s", async (label, ddl, code) => {
      const { fact, results } = await runD1Module(`r28-const-unk-${label.replace(/\W+/g, "-")}`, ddl, code);
      expect(fact.mitigations, label).toEqual([]);
      expect(fact.conflict_default_unknown, label).toBe(true);
      expect(results, label).toMatchObject([{ status: "unknown" }]);
    });

    it.each([
      [
        "const id = null bound to explicit (id, note)",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        wrapClaim([
          "const nullId = null;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (?, ?)").bind(nullId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "const id = null bound to explicit (rowid, note)",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        wrapClaim([
          "const nullId = null;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (rowid, note) VALUES (?, ?)").bind(nullId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "const id = null bound to columnless INSERT OR IGNORE",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        wrapClaim([
          "const nullId = null;",
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots VALUES (?, ?)").bind(nullId, note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
      [
        "omitted INTEGER PRIMARY KEY DEFAULT 42",
        "CREATE TABLE slots (id INTEGER PRIMARY KEY DEFAULT 42, note TEXT);",
        wrapClaim([
          'if (await env.DB.prepare("SELECT id FROM slots WHERE note = ?").bind(note).first()) return false;',
          'const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (note) VALUES (?)").bind(note).run();',
          "return r.meta.changes === 1;",
        ]),
      ],
    ])("reports fail when PK is proven NULL or omitted (%s)", async (label, ddl, code) => {
      const { fact, results } = await runD1Module(`r28-const-fail-${label.replace(/\W+/g, "-")}`, ddl, code);
      expect(fact.mitigations, label).toEqual([]);
      expect(fact.conflict_default_unknown, label).toBeUndefined();
      expect(results, label).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R28-3 reuses binding-level clear reachability across many D1 writes and deep helpers", () => {
    it("scans 1,100 INSERTs and a 1,100-deep clear helper chain without hitting the 2s file budget", async () => {
      const helperCount = 1100;
      const insertCount = 1100;
      const helpers: string[] = [];
      for (let i = 0; i < helperCount - 1; i++) {
        helpers.push(`async function h${i}(env: { DB: D1Database }, note: string) { await h${i + 1}(env, note); }`);
      }
      helpers.push(
        `async function h${helperCount - 1}(env: { DB: D1Database }, note: string) { await env.DB.prepare("DELETE FROM slots WHERE note = ?").bind(note).run(); }`,
      );
      const inserts: string[] = [];
      for (let i = 0; i < insertCount; i++) {
        inserts.push(`await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (1, ?)").bind(note).run();`);
      }
      const code = [
        ...helpers,
        "export async function bulkClaim(env: { DB: D1Database }, note: string) {",
        '  if (await env.DB.prepare("SELECT id FROM slots WHERE id = ?").bind(1).first()) return false;',
        ...inserts.map((s) => `  ${s}`),
        "  return true;",
        "}",
        "export async function raceWithClear(env: { DB: D1Database }, note: string) {",
        '  if (await env.DB.prepare("SELECT id FROM slots WHERE id = ?").bind(1).first()) return false;',
        "  await h0(env, note);",
        '  const r = await env.DB.prepare("INSERT OR IGNORE INTO slots (id, note) VALUES (1, ?)").bind(note).run();',
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n");

      const sub = join(dir, "r28-perf-deep-clear");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "r28-perf-deep-clear",
          main: "src/index.ts",
          d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
        }),
        "migrations/0001_init.sql": "CREATE TABLE slots (id INTEGER PRIMARY KEY, note TEXT);",
        "src/index.ts": code,
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.scope.not_examined.filter((n) => n.item === "src/index.ts")).toEqual([]);
      const facts = ofKind(snap.facts, "d1.check-then-act");
      expect(facts).toHaveLength(insertCount + 1);
      const deepFact = facts.find((f) => f.fn === "raceWithClear");
      expect(deepFact).toBeDefined();
      expect(deepFact!.mitigations).toEqual([]);
      expect(deepFact!.intervening_clear_unknown).toBe(true);
    });
  });
});
