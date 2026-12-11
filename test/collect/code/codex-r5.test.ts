import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, resolveEnvMain } from "../../../src/collect/code/snapshot.ts";
import { isFileNotExamined, listFiles } from "../../../src/collect/code/walk.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { loadProjectConfig } from "../../../src/collect/config/load.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { type Scope, UNSAFE_CHARS } from "../../../src/core/schema/common.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { Decision } from "../../../src/core/schema/records.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { evidenceIntegrity } from "../../../src/rules/evidence-integrity.ts";
import { codeUsing, model, settings } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r5" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-5 findings: code scanner, walk caps and rules", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr5-code-"));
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

  it("R5-2 lets explicit destructured exports override star re-exports of the same name", async () => {
    const sub = join(dir, "destructured-export");
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name: "destructured-export",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
        exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
      }),
      "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
      "src/index.ts": [
        'export * from "./counter";',
        "export const { Counter } = { Counter: null };",
        "export const [Shadow] = [null];",
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const code = await buildCodeSnapshot(sub, SETTINGS, NOW);
    const loaded = await loadProjectConfig(sub, SETTINGS);
    const cls = ofKind(code.facts, "do.class").find((c) => c.class_name === "Counter");
    expect(cls?.exported_names).toBeUndefined();
    expect(cls?.exported_by?.["src/index.ts"]).toBeUndefined();

    const res = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: loaded.config, code });
    expect(res[0]).toMatchObject({ status: "unknown" });
  });

  it("R5-3 preserves literal env.main written after a spread in both binding.declared-vs-used and do.class-declaration", async () => {
    const subA = join(dir, "spread-before-main");
    await writeFiles(subA, {
      "cloudflare.config.ts": [
        'const base = { compatibility_date: "2025-01-01" };',
        "export default {",
        '  name: "app",',
        '  main: "src/prod.ts",',
        '  kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],',
        "  env: {",
        "    staging: {",
        "      ...base,",
        '      main: "src/staging.ts",',
        '      kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000002" }],',
        '      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },',
        '      exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },',
        "    },",
        "  },",
        "};",
      ].join("\n"),
      "src/prod.ts": 'export default { async fetch(_req: Request, env: { KV: KVNamespace }) { return new Response(await env.KV.get("k")); } };\n',
      "src/staging.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "export class Counter extends DurableObject {}",
        'export default { async fetch(_req: Request, env: { KV: KVNamespace }) { return new Response(await env.KV.get("k")); } };',
      ].join("\n"),
    });
    const codeA = await buildCodeSnapshot(subA, SETTINGS, NOW);
    const loadedA = await loadProjectConfig(subA, SETTINGS);
    const envSettings = ProjectSettings.parse({
      ...settings,
      environments: {
        default: { account: "main", deployed: true },
        staging: { account: "main", deployed: true },
      },
    });
    const bindResA = bindingDeclaredVsUsed.evaluate(
      model({ config: loadedA.config, code: codeA, settings: envSettings, inheritance: loadInheritanceTable() }),
    );
    expect(bindResA.find((r) => r.subject === "staging.main")).toBeUndefined();
    expect(bindResA.find((r) => r.subject === "staging.KV")).toMatchObject({ status: "pass" });

    // resolveEnvMain honors retained literal `main` over `*`; with unresolved non-DO keys it also confirms DO exports.
    const stgEnvA = loadedA.config!.environments.find((e) => e.name === "staging")!;
    expect(resolveEnvMain(loadedA.config!, stgEnvA)).toEqual({ rawMain: "src/staging.ts", mainUnresolved: false });
    const doCfgNoStar = {
      ...loadedA.config!,
      environments: loadedA.config!.environments.map((e) => (e.name === "staging" ? { ...e, unresolved: [{ key: "main", reason: "other-note" }] } : e)),
    };
    const doResA = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: doCfgNoStar, code: codeA });
    expect(doResA.find((r) => r.subject === "staging.COUNTER")).toMatchObject({ status: "not_applicable" });

    // Negative control: spread AFTER `main` clears `main` to null with `*` unresolved -> both rules stay unknown.
    const subB = join(dir, "spread-after-main");
    await writeFiles(subB, {
      "cloudflare.config.ts": [
        'const override = { compatibility_date: "2025-01-01" };',
        "export default {",
        '  name: "app",',
        '  main: "src/prod.ts",',
        '  kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],',
        "  env: {",
        "    staging: {",
        '      main: "src/staging.ts",',
        "      ...override,",
        '      durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },',
        '      exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },',
        "    },",
        "  },",
        "};",
      ].join("\n"),
      "src/prod.ts": 'export default { async fetch(_req: Request, env: { KV: KVNamespace }) { return new Response(await env.KV.get("k")); } };\n',
      "src/staging.ts": "export default { fetch() { return new Response('ok'); } };\n",
    });
    const codeB = await buildCodeSnapshot(subB, SETTINGS, NOW);
    const loadedB = await loadProjectConfig(subB, SETTINGS);
    const bindResB = bindingDeclaredVsUsed.evaluate(
      model({ config: loadedB.config, code: codeB, settings: envSettings, inheritance: loadInheritanceTable() }),
    );
    expect(bindResB.find((r) => r.subject === "environments[1].main")).toMatchObject({ status: "unknown" });
    const doCfgB = {
      ...loadedB.config!,
      environments: loadedB.config!.environments.map((e) => (e.name === "staging" ? { ...e, unresolved: [{ key: "main", reason: "dynamic" }] } : e)),
    };
    const doResB = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: doCfgB, code: codeB });
    expect(doResB.find((r) => r.subject === "environments[1].durable_objects.bindings[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
  });

  it("R5-7 preserves walk cap marker within 300 chars even when the skipped path exceeds 300 characters", async () => {
    const sub = join(dir, "long-cap");
    const longNested = `${"a".repeat(105)}/${"b".repeat(105)}/${"c".repeat(105)}/x.ts`;
    expect(longNested.length).toBeGreaterThan(300);
    await writeFiles(sub, {
      [longNested]: "export const x = 1;\n",
      "src/z.ts": "export const z = 1;\n",
    });
    const notExamined: Scope["not_examined"] = [];
    await listFiles(sub, ".", (n) => n.endsWith(".ts"), notExamined, 5000, () => false, { maxEntries: 3 });
    expect(notExamined).toHaveLength(1);
    const item = notExamined[0]!.item;
    expect(item.length).toBeLessThanOrEqual(300);
    expect(item).toContain(" and later files");
    // Even after snapshot.ts's 300-char visibility pass, the cap marker survives and covers later short paths.
    const unsafeRe = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
    const clipped = item.replace(unsafeRe, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`).slice(0, 300);
    const baseCode = codeUsing([]);
    const cappedCode = { ...baseCode, scope: { examined: [], not_examined: [{ item: clipped, reason: "too_large" as const }] } };
    expect(isFileNotExamined(cappedCode, "src/z.ts")).toBe(true);

    const decisionFixture = JSON.parse(readFileSync(new URL("../../../fixtures/schema/Decision.json", import.meta.url), "utf8")) as Record<string, unknown>;
    const d = Decision.parse(decisionFixture);
    const dec = { ...d, candidates: [{ ...d.candidates[0]!, claims: [{ ...d.candidates[0]!.claims[0]!, evidence: [{ code: "kv.op:src/z.ts#write" }] }] }], judgments: [] };
    expect(evidenceIntegrity.evaluate(model({ code: cappedCode, decisions: [dec] }))).toMatchObject([
      { status: "unknown", actions: [{ kind: "ask_user", why: { template: "code_not_examined" } }] },
    ]);
  });
});

describe("delta review of PR #19, C3: a gap with a line and a text is tied to its file", () => {
  it("isFileNotExamined, with in-file gaps, matches `<file>:<line>: <text>`", () => {
    const base = codeUsing([]);
    const code = { ...base, scope: { examined: ["src/a.ts"], not_examined: [{ item: "src/a.ts:12: home-path binding name omitted", reason: "outside_root" as const }] } };
    expect(isFileNotExamined(code, "src/a.ts", { includeInFile: true })).toBe(true);
    expect(isFileNotExamined(code, "src/b.ts", { includeInFile: true })).toBe(false);
  });
});

describe("second delta review of PR #19, C4: only the home-name gap has a text after its line", () => {
  it("a skipped file named like `src/a.ts:12: backup.ts` is not a gap in src/a.ts", () => {
    const base = codeUsing([]);
    const code = { ...base, scope: { examined: ["src/a.ts"], not_examined: [{ item: "src/a.ts:12: backup.ts", reason: "other" as const }] } };
    expect(isFileNotExamined(code, "src/a.ts", { includeInFile: true })).toBe(false);
  });
});
