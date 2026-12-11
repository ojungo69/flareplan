import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { analyzeFile } from "../../../src/collect/code/analyze.ts";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { migratedSchema } from "../../../src/collect/code/sql.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T00:00:00.000Z";
const SETTINGS = { project: "codex-r2" };
const scan = (text: string, kinds: Record<string, "kv" | "d1" | "queue_producer" | "r2" | "durable_object"> = { DB: "d1", KV: "kv" }) => {
  const r = analyzeFile({ path: "src/index.ts", text, lang: "ts" }, kinds);
  if (!r.ok) throw new Error("parse failed");
  return r;
};
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) => facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-2 findings: code scanner and rules", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr2-code-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFiles(files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(dir, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }
  }

  it("R2-1 tracks reads strictly before reassignment and records uncertain env/binding reads as not_examined", async () => {
    // 1. Pre-reassignment read of an undeclared env property (`e.MISSING`) still emits `env.use` and is checked by binding.declared-vs-used.
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "r2-1-worker",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
      }),
      "src/index.ts": [
        "export default {",
        "  fetch(req: Request, env: Record<string, any>) {",
        "    let e = env;",
        "    const value = e.MISSING;",
        "    e = {};",
        "    return new Response(String(value));",
        "  },",
        "};",
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    expect(code.facts).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "env.use", binding: "MISSING" })]),
    );
    const loaded = await loadProjectConfig(dir, SETTINGS);
    const ruleResults = bindingDeclaredVsUsed.evaluate(detModel({ config: loaded.config!, code }));
    expect(ruleResults).toEqual(
      expect.arrayContaining([expect.objectContaining({ subject: "default.MISSING", status: "unknown" })]),
    );

    // 2. Post-reassignment, conditional, loop, and closure reads of env aliases are NOT emitted as env.use,
    // AND even when the property name is absent from config (`MISSING`), they appear in notExamined.
    for (const body of [
      `let e = env; e = {}; return e.MISSING;`,
      `let e = env; if (req.url) e = {}; return e.MISSING;`,
      `let e = env; for (const _x of [1, 2]) { const v = e.MISSING; e = {}; }`,
      `let e = env; const read = () => e.MISSING; e = {}; return read();`,
      `let e = env; e = {}; const { MISSING } = e; return MISSING;`,
    ]) {
      const r = scan(`export default { fetch(req: Request, env: any) { ${body} } };`);
      expect(ofKind(r.facts, "env.use")).toEqual([]);
      expect(r.notExamined).toContainEqual({ item: "src/index.ts:1", reason: "unresolved_binding_read" });
    }

    // 3. Reassigning an ordinary non-env local variable must NOT pollute notExamined.
    const plain = scan(`export default { fetch() { let o: any = {}; o = {}; return o.MISSING; } };`);
    expect(ofKind(plain.facts, "env.use")).toEqual([]);
    expect(plain.notExamined ?? []).toEqual([]);

    // 4. Pre-reassignment read of a KV binding alias emits kv.op; post-reassignment read goes to notExamined instead.
    const kvSplit = scan(`export default { async fetch(req: Request, env: any) {
      let kv = env.KV;
      const a = await kv.get("before");
      kv = mockKv;
      const b = await kv.get("after");
      return a ?? b;
    } };`);
    expect(ofKind(kvSplit.facts, "kv.op").map((f) => f.key_expr)).toEqual(['"before"']);
    expect(kvSplit.notExamined?.some((n) => n.reason === "other")).toBe(true);
  });

  it("R2-2 treats non-rowid STRICT PRIMARY KEY columns as implicitly NOT NULL", async () => {
    const schema = migratedSchema([
      [
        "CREATE TABLE bookings_strict (slot TEXT PRIMARY KEY) STRICT;",
        "CREATE TABLE pair_strict (a TEXT, b TEXT, PRIMARY KEY (a, b)) STRICT;",
        "CREATE TABLE rowid_strict (id INTEGER PRIMARY KEY) STRICT;",
        "CREATE TABLE desc_strict (id INTEGER PRIMARY KEY DESC) STRICT;",
        "CREATE TABLE int_strict (id INT PRIMARY KEY) STRICT;",
        "CREATE TABLE without_rowid_strict (id INTEGER PRIMARY KEY) STRICT, WITHOUT ROWID;",
        "CREATE TABLE to_rename (slot TEXT PRIMARY KEY) STRICT;",
        "ALTER TABLE to_rename RENAME TO renamed_strict;",
      ].join("\n"),
    ]);
    expect(schema.tables.get("bookings_strict")?.constraints[0]).toMatchObject({ primaryKey: true, allNotNull: true });
    expect(schema.tables.get("pair_strict")?.constraints[0]).toMatchObject({ primaryKey: true, allNotNull: true });
    expect(schema.tables.get("rowid_strict")?.constraints[0]).toMatchObject({ primaryKey: true, rowidAlias: true, allNotNull: false });
    expect(schema.tables.get("desc_strict")?.constraints[0]).toMatchObject({ primaryKey: true, allNotNull: true });
    expect(schema.tables.get("int_strict")?.constraints[0]).toMatchObject({ primaryKey: true, allNotNull: true });
    expect(schema.tables.get("without_rowid_strict")?.constraints[0]).toMatchObject({ primaryKey: true, allNotNull: true });
    expect(schema.tables.get("renamed_strict")?.constraints[0]).toMatchObject({ primaryKey: true, allNotNull: true });

    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "strict-d1-worker",
        main: "src/index.ts",
        d1_databases: [{ binding: "DB", database_name: "db", database_id: "00000000-0000-0000-0000-000000000001" }],
      }),
      "migrations/0001_init.sql": "CREATE TABLE bookings (slot TEXT PRIMARY KEY, owner TEXT NOT NULL) STRICT;\n",
      "src/index.ts": [
        "export default {",
        "  async fetch(req: Request, env: { DB: D1Database }) {",
        '    const existing = await env.DB.prepare("SELECT owner FROM bookings WHERE slot = ?").bind("s1").first();',
        "    if (existing) return new Response(\"taken\", { status: 409 });",
        '    await env.DB.prepare("INSERT INTO bookings (slot, owner) VALUES (?, ?)").bind("s1", "u1").run();',
        '    return new Response("ok");',
        "  },",
        "};",
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const checkFact = code.facts.find((f) => f.kind === "d1.check-then-act");
    expect(checkFact?.kind === "d1.check-then-act" && checkFact.mitigations).toEqual(["unique_constraint"]);
    const base = heuristicModel("clean-d1-booking");
    const m = {
      ...base,
      code,
      requirements: base.requirements.map((r) => ({ ...r, input: { ...r.input, links: { code: [checkFact!.key] } } })),
    };
    expect(d1CheckThenAct.evaluate(m)).toEqual([]);
  });

  it("R2-5 resolves mutual cyclic star re-exports regardless of export order and preserves star namespace conflicts", async () => {
    for (const order of ["other-first", "counter-first"] as const) {
      const subDir = join(dir, order);
      const write = async (files: Record<string, string>) => {
        for (const [rel, body] of Object.entries(files)) {
          const full = join(subDir, rel);
          await mkdir(join(full, ".."), { recursive: true });
          await writeFile(full, body);
        }
      };
      await write({
        "wrangler.jsonc": JSON.stringify({
          name: "cyclic-star-do",
          main: "src/index.ts",
          durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
          migrations: [{ tag: "v1", new_classes: ["Counter"] }],
        }),
        "src/index.ts":
          order === "other-first"
            ? 'export { Other } from "./a";\nexport { Counter } from "./b";\nexport default { fetch() { return new Response("ok"); } };\n'
            : 'export { Counter } from "./b";\nexport { Other } from "./a";\nexport default { fetch() { return new Response("ok"); } };\n',
        "src/a.ts": 'import { DurableObject } from "cloudflare:workers";\nexport * from "./b";\nexport class Counter extends DurableObject {}\nexport const Other = 1;\n',
        "src/b.ts": 'export * from "./a";\n',
      });
      const code = await buildCodeSnapshot(subDir, SETTINGS, NOW);
      const doFact = code.facts.find((f) => f.kind === "do.class" && f.class_name === "Counter");
      expect(doFact?.kind === "do.class" ? doFact.exported_names : undefined, `order=${order}`).toEqual(["Counter"]);
    }

    // Conflicting `export * as Counter` vs `export class Counter` across two `export *` targets is ambiguous (not exported).
    const conflictDir = join(dir, "ns-conflict");
    await mkdir(join(conflictDir, "src"), { recursive: true });
    await writeFile(
      join(conflictDir, "wrangler.jsonc"),
      JSON.stringify({ name: "ns-conflict", main: "src/index.ts" }),
    );
    await writeFile(join(conflictDir, "src/index.ts"), 'export * from "./b";\nexport * from "./c";\nexport default { fetch() { return new Response("ok"); } };\n');
    await writeFile(join(conflictDir, "src/b.ts"), 'export * as Counter from "./ns";\n');
    await writeFile(join(conflictDir, "src/ns.ts"), "export const x = 1;\n");
    await writeFile(join(conflictDir, "src/c.ts"), 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n');
    const conflictCode = await buildCodeSnapshot(conflictDir, SETTINGS, NOW);
    const conflictDo = conflictCode.facts.find((f) => f.kind === "do.class" && f.class_name === "Counter");
    expect(conflictDo?.kind === "do.class" ? conflictDo.exported_names : undefined).toBeUndefined();
  });

  it("R2-6 matches exported Durable Object class expressions by variable binding rather than inner class_name", async () => {
    await writeFiles({
      "wrangler.jsonc": JSON.stringify({
        name: "class-expr-do",
        main: "src/index.ts",
        durable_objects: {
          bindings: [
            { name: "C1", class_name: "Counter" },
            { name: "C2", class_name: "Renamed" },
            { name: "C3", class_name: "PublicAlias" },
          ],
        },
        migrations: [{ tag: "v1", new_classes: ["Counter", "Renamed", "PublicAlias"] }],
      }),
      "src/index.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "const Impl = class Counter extends DurableObject {};",
        "export { Impl as Counter };",
        "const OtherImpl = class InnerName extends DurableObject {};",
        "export { OtherImpl as Renamed };",
        "class Base extends DurableObject {}",
        "const Alias = Base;",
        "export { Alias as PublicAlias };",
        "export function hidden() {",
        "  class NotExported extends DurableObject {}",
        "  return NotExported;",
        "}",
        "export const NotExported = 1;",
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(dir, SETTINGS, NOW);
    const loaded = await loadProjectConfig(dir, SETTINGS);
    const byClass = new Map(
      ofKind(code.facts, "do.class").map((f) => [`${f.class_name}@${f.loc.line}`, f.exported_names]),
    );
    expect(byClass.get("Counter@2")).toEqual(["Counter"]);
    expect(byClass.get("InnerName@4")).toEqual(["Renamed"]);
    expect(byClass.get("Base@6")).toEqual(["PublicAlias"]);
    expect(byClass.get("NotExported@10")).toBeUndefined();

    const results = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: loaded.config, code });
    expect(results.every((r) => r.status === "not_applicable")).toBe(true);
  });
});
