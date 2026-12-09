import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { updateAssignments } from "../../../src/collect/code/sql.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { Decision } from "../../../src/core/schema/records.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { evidenceIntegrity } from "../../../src/rules/evidence-integrity.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r19" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

const baseDecision = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../../fixtures/schema/Decision.json", import.meta.url)), "utf8"),
);

describe("Codex round-19 code & D1 findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr19-"));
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

  describe("R19-1 UPDATE OR REPLACE with INDEXED BY / NOT INDEXED", () => {
    it("parses orReplace, targetNames and self-assignments when INDEXED BY or NOT INDEXED precedes SET", () => {
      expect(
        updateAssignments("UPDATE OR REPLACE reservations INDEXED BY idx_slot SET slot = 1 WHERE slot = 2"),
      ).toMatchObject({
        orReplace: true,
        targetNames: ["reservations"],
      });

      expect(
        updateAssignments("UPDATE OR REPLACE reservations AS r NOT INDEXED SET slot = 1 WHERE slot = 2"),
      ).toMatchObject({
        orReplace: true,
        targetNames: ["r"],
      });

      expect(
        updateAssignments('UPDATE reservations INDEXED BY "idx slot" SET slot = reservations.slot WHERE slot = 2'),
      ).toMatchObject({
        orReplace: false,
        targetNames: ["reservations"],
        assignments: [{ column: "slot", selfAssign: true }],
      });
    });

    it("refuses disjoint mitigation for intervening UPDATE OR REPLACE with INDEXED BY or NOT INDEXED", async () => {
      const scanAndEval = async (name: string, betweenSql: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
          }),
          "migrations/0001_init.sql": [
            "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE);",
            "CREATE INDEX idx_slot ON reservations(slot);",
          ].join("\n"),
          "src/index.ts": [
            "async function touch(env: { DB: D1Database }) {",
            `  await env.DB.prepare(${JSON.stringify(betweenSql)}).run();`,
            "}",
            "export async function reserve(env: { DB: D1Database }) {",
            '  if (await env.DB.prepare("SELECT id FROM reservations WHERE slot = 1").first()) return false;',
            "  await touch(env);",
            '  const r = await env.DB.prepare("INSERT OR IGNORE INTO reservations (slot) VALUES (1)").run();',
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
        const m = heuristicModel("d1-race-linked");
        m.requirements[0]!.input.links = { code: [fact.key] };
        return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
      };

      const indexedBy = await scanAndEval(
        "update-or-replace-indexed-by",
        "UPDATE OR REPLACE reservations INDEXED BY idx_slot SET slot = 1 WHERE slot = 2",
      );
      expect(indexedBy.fact.mitigations).toEqual([]);
      expect(indexedBy.fact.intervening_clear_unknown).toBe(true);
      expect(indexedBy.results).toMatchObject([{ status: "unknown" }]);

      const notIndexed = await scanAndEval(
        "update-or-replace-not-indexed",
        "UPDATE OR REPLACE reservations NOT INDEXED SET slot = 1 WHERE slot = 2",
      );
      expect(notIndexed.fact.mitigations).toEqual([]);
      expect(notIndexed.fact.intervening_clear_unknown).toBe(true);
      expect(notIndexed.results).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R19-2 dynamic default main with literal env.staging.main", () => {
    it("marks evidence in skipped default files as unknown (never fail) while still failing missing evidence in scanned staging", async () => {
      const sub = join(dir, "partial-entry-worker");
      await writeFiles(sub, {
        "cloudflare.config.ts": [
          'const base = { main: "src/default.ts" };',
          "export default {",
          "  ...base,",
          '  name: "partial-entry-worker",',
          '  kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],',
          '  env: { staging: { main: "src/staging.ts" } },',
          "};",
        ].join("\n"),
        "src/default.ts": [
          "export async function claimSlot(env: { KV: KVNamespace }, key: string) {",
          "  if (await env.KV.get(key)) return false;",
          '  await env.KV.put(key, "1");',
          "  return true;",
          "}",
        ].join("\n"),
        "src/staging.ts": 'export default { fetch() { return new Response("ok"); } };\n',
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.config).not.toBeNull();
      expect(snap.files.some((f) => f.path === "src/staging.ts")).toBe(true);
      expect(snap.files.some((f) => f.path === "src/default.ts")).toBe(false);
      expect(snap.scope.not_examined).toContainEqual({
        item: "cloudflare.config.ts: unresolved main entrypoint",
        reason: "other",
      });

      const makeDecision = (codeKey: string) => {
        const d = Decision.parse(baseDecision);
        return {
          ...d,
          candidates: [
            {
              ...d.candidates[0]!,
              claims: [{ ...d.candidates[0]!.claims[0]!, evidence: [{ code: codeKey }] }],
            },
          ],
          judgments: [],
        };
      };

      const unexaminedRes = evidenceIntegrity.evaluate(
        detModel({
          config: snap.config!,
          code: snap,
          decisions: [makeDecision("kv.read-then-write:src/default.ts#claimSlot")],
        }),
      );
      expect(unexaminedRes).toMatchObject([
        {
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "code_not_examined" }) })],
        },
      ]);

      // Positive control: a missing key inside the completely examined staging entrypoint still fails.
      const scannedMissingRes = evidenceIntegrity.evaluate(
        detModel({
          config: snap.config!,
          code: snap,
          decisions: [makeDecision("kv.read-then-write:src/staging.ts#missingFn")],
        }),
      );
      expect(scannedMissingRes).toMatchObject([{ status: "fail" }]);
    });
  });

  describe("R19-6 embedded NUL in COLLATE NOCASE valuesDisjoint", () => {
    it("refuses disjointness for strings containing embedded NUL bytes while keeping normal disjoint strings working", async () => {
      const scanAndEval = async (name: string, clearSlotExpr: string, rowSlotExpr: string) => {
        const sub = join(dir, name);
        await writeFiles(sub, {
          "wrangler.jsonc": JSON.stringify({
            name,
            main: "src/index.ts",
            d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
          }),
          "migrations/0001_init.sql":
            "CREATE TABLE reservations (id INTEGER PRIMARY KEY, slot TEXT NOT NULL UNIQUE COLLATE NOCASE);",
          "src/index.ts": [
            "async function cleanup(env: { DB: D1Database }) {",
            `  await env.DB.prepare("DELETE FROM reservations WHERE slot = ?").bind(${clearSlotExpr}).run();`,
            "}",
            "export async function reserve(env: { DB: D1Database }) {",
            `  if (await env.DB.prepare("SELECT id FROM reservations WHERE slot = ?").bind(${rowSlotExpr}).first()) return false;`,
            "  await cleanup(env);",
            `  const r = await env.DB.prepare("INSERT OR IGNORE INTO reservations (slot) VALUES (?)").bind(${rowSlotExpr}).run();`,
            "  return r.meta.changes === 1;",
            "}",
          ].join("\n"),
        });
        const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
        const fact = ofKind(snap.facts, "d1.check-then-act")[0]!;
        const m = heuristicModel("d1-race-linked");
        m.requirements[0]!.input.links = { code: [fact.key] };
        return { fact, results: d1CheckThenAct.evaluate({ ...m, code: snap }) };
      };

      const nulCase = await scanAndEval("nocase-nul", '"slot\\0old"', '"slot\\0new"');
      expect(nulCase.fact.mitigations).toEqual([]);
      expect(nulCase.fact.intervening_clear_unknown).toBe(true);
      expect(nulCase.results).toMatchObject([{ status: "unknown" }]);

      // Positive control: NUL-free distinct strings remain disjoint.
      const normalCase = await scanAndEval("nocase-clean-disjoint", '"slot-old"', '"slot-new"');
      expect(normalCase.fact.mitigations).toContain("unique_constraint");
      expect(normalCase.fact.intervening_clear_unknown).toBeUndefined();
      expect(normalCase.results).toEqual([]);
    });
  });
});
