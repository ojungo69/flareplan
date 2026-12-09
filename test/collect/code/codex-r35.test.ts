import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import { WALK_LIMITS, walkSources } from "../../../src/collect/code/walk.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T09:45:00.000Z";
const SETTINGS = ProjectSettings.parse({ project: "codex-r35" });
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-35 code findings", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr35-code-"));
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

  describe("R35-2 shares dependency traversal across environments with equal entrypoint and tsconfig resolution", () => {
    it("walks 2,000 shared-entrypoint envs without inline type imports in O(files) without calling resolveInlineTypeMode", async () => {
      const sub = join(dir, "walk-2000-envs");
      const files: Record<string, string> = {};
      const barrelExports: string[] = [];
      for (let i = 0; i < 20; i++) {
        files[`src/m${i}.ts`] = `export function leaf${i}(env: { KV: KVNamespace }) { return env.KV.get("k"); }\n`;
        barrelExports.push(`export { leaf${i} } from "./m${i}";`);
      }
      files["src/barrel.ts"] = barrelExports.join("\n") + "\n";
      files["src/index.ts"] = 'import { leaf0 } from "./barrel"; export default { fetch(_r: Request, env: { KV: KVNamespace }) { return leaf0(env); } };\n';
      await writeFiles(sub, files);

      const entryEnvs = new Map<string, readonly number[]>([["src/index.ts", Array.from({ length: 2000 }, (_, i) => i)]]);
      const spy = vi.fn(async () => ({ inline: "erase", inferred: "erase", implicit: "unknown" } as const));
      const t0 = performance.now();
      const walked = await walkSources(sub, ["src/index.ts"], WALK_LIMITS, { KV: "kv" }, spy, entryEnvs);
      const elapsed = performance.now() - t0;

      expect(spy).not.toHaveBeenCalled();
      expect(walked.files).toHaveLength(22);
      expect(elapsed).toBeLessThan(1500);
    });

    it("builds snapshot quickly for 500 shared environments both with and without inline type imports", async () => {
      const makeEnvs = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`e${i}`, {}]));
      const chain: Record<string, string> = {};
      for (let i = 0; i < 10; i++) {
        chain[`src/m${i}.ts`] =
          i < 9
            ? `export { leaf } from "./m${i + 1}";\n`
            : 'export function leaf(env: { KV: KVNamespace }) { return env.KV.get("k"); }\n';
      }

      const subPlain = join(dir, "snap-500-plain");
      await writeFiles(subPlain, {
        ...chain,
        "wrangler.jsonc": JSON.stringify({
          name: "snap-500-plain",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          env: makeEnvs(500),
        }),
        "src/index.ts": 'import { leaf } from "./m0"; export default { fetch(_r: Request, env: { KV: KVNamespace }) { return leaf(env); } };\n',
      });
      const tPlain = performance.now();
      const snapPlain = await buildCodeSnapshot(subPlain, SETTINGS, NOW);
      expect(performance.now() - tPlain).toBeLessThan(5000);
      expect(factReachability(snapPlain, ofKind(snapPlain.facts, "env.use").find((f) => f.loc.file === "src/m9.ts")!).usedByEnvs).toHaveLength(501);

      const subInline = join(dir, "snap-500-inline");
      await writeFiles(subInline, {
        ...chain,
        "wrangler.jsonc": JSON.stringify({
          name: "snap-500-inline",
          main: "src/index.ts",
          tsconfig: "tsconfig.json",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          env: makeEnvs(500),
        }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/index.ts": 'import { type leaf } from "./m0"; export type L = typeof leaf; export default { fetch() { return new Response("ok"); } };\n',
      });
      const tInline = performance.now();
      const snapInline = await buildCodeSnapshot(subInline, SETTINGS, NOW);
      expect(performance.now() - tInline).toBeLessThan(5000);
      expect(factReachability(snapInline, ofKind(snapInline.facts, "env.use").find((f) => f.loc.file === "src/m9.ts")!).usedByEnvs).toHaveLength(501);
    });

    it("splits cohorts when environments on a shared entrypoint differ on inline type erasure", async () => {
      const sub = join(dir, "cohort-split");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "cohort-split",
          main: "src/index.ts",
          tsconfig: "tsconfig.default.json",
          env: {
            prod: { tsconfig: "tsconfig.prod.json" },
          },
        }),
        "tsconfig.default.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.prod.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/target.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function touch(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./target";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV");
      expect(factReachability(snap, kvUse!).usedBy).toEqual(["src/index.ts"]);
      expect(factReachability(snap, kvUse!).usedByEnvs).toEqual([1]);
      expect(factReachability(snap, kvUse!).possibleUsedByEnvs).toBeUndefined();
    });
  });

  describe("R35-4 preserves leading and trailing whitespace in tsconfig filenames", () => {
    it("reads the literal spaced tsconfig filename instead of trimming to a sibling file", async () => {
      const sub = join(dir, "spaced-tsconfig");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "spaced-tsconfig",
          main: "src/index.ts",
          tsconfig: " runtime.json",
          env: {
            staging: {
              main: "src/staging.ts",
              tsconfig: " runtime.json",
            },
          },
        }),
        " runtime.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "runtime.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function touch(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
        "src/staging.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('staging'); } };",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.files.map((f) => f.path)).toContain(" runtime.json");
      expect(snap.files.map((f) => f.path)).not.toContain("runtime.json");
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV");
      expect(factReachability(snap, kvUse!).usedBy).toEqual(["src/index.ts", "src/staging.ts"]);
      expect(factReachability(snap, kvUse!).usedByEnvs).toEqual([0, 1]);
    });

    it("does not silently substitute runtime.json when only the untrimmed ' runtime.json' is configured and missing", async () => {
      const sub = join(dir, "spaced-tsconfig-missing");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "spaced-tsconfig-missing",
          main: "src/index.ts",
          tsconfig: " runtime.json",
        }),
        "runtime.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function touch(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.files.map((f) => f.path)).not.toContain("runtime.json");
      expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#tsconfig", reason: "other" });
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV");
      expect(factReachability(snap, kvUse!).possibleUsedByEnvs).toEqual([0]);

      const res = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap }));
      expect(res.find((r) => r.subject === "default.KV")).toMatchObject({
        status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "inline_type_import_unknown" }) })],
      });
    });
  });
});
