import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted, factReachability } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { kvFlagPropagation } from "../../../src/rules/kv-flag-propagation.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-09T07:00:00.000Z";
const SETTINGS = { project: "codex-r31" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-31 tsconfig per-env resolution, secret exclusion, unparseable scope, traversal cap & long paths", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr31-code-"));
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

  describe("R31-1 resolves inline type-only imports per environment and attributes shared entrypoints separately", () => {
    const sharedSettings = ProjectSettings.parse({
      project: "codex-r31-shared-main",
      environments: {
        default: { account: "main", deployed: true },
        prod: { account: "main", deployed: true },
      },
      accounts: { main: { cf_profile: "default" } },
    });

    it("detects undeclared binding in default while treating same shared main as unused in prod when only prod erases inline type imports", async () => {
      const sub = join(dir, "r31-shared-main-default-preserves");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "shared-main",
          main: "src/index.ts",
          env: {
            prod: {
              tsconfig: "tsconfig.prod.json",
              kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
            },
          },
        }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.prod.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export async function runRegister(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, sharedSettings, NOW);
      expect(snap.scope.examined).toContain("src/register.ts");
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snap, kvUse).usedByEnvs).toEqual([0]);
      expect(factReachability(snap, kvUse).possibleUsedByEnvs).toBeUndefined();

      const results = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap, settings: sharedSettings }));
      expect(results.find((r) => r.subject === "default.KV")).toMatchObject({ status: "unknown" });
      expect(results.find((r) => r.subject === "prod.KV")).toMatchObject({
        status: "pass",
        message: expect.stringContaining("not used in the examined code"),
      });
    });

    it("does not emit false fail for undeclared prod when default preserves and prod erases via shared main", async () => {
      const sub = join(dir, "r31-shared-main-prod-erases");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "shared-main-reverse",
          main: "src/index.ts",
          tsconfig: "tsconfig.default.json",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          env: {
            prod: {
              tsconfig: "tsconfig.prod.json",
            },
          },
        }),
        "tsconfig.default.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.prod.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export async function runRegister(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, sharedSettings, NOW);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snap, kvUse).usedByEnvs).toEqual([0]);

      const results = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap, settings: sharedSettings }));
      expect(results.find((r) => r.subject === "default.KV")).toMatchObject({
        status: "pass",
        message: expect.stringContaining("used in code and declared"),
      });
      expect(results.find((r) => r.subject === "prod.KV")).toBeUndefined();
    });

    it("separates unknown inline-type mode from erase on a shared main entrypoint", async () => {
      const sub = join(dir, "r31-shared-main-unknown-vs-erase");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "shared-main-unknown",
          main: "src/index.ts",
          env: {
            prod: {
              tsconfig: "tsconfig.prod.json",
            },
          },
        }),
        "tsconfig.prod.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export async function runRegister(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, sharedSettings, NOW);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snap, kvUse).usedByEnvs).toEqual([]);
      expect(factReachability(snap, kvUse).possibleUsedByEnvs).toEqual([0]);

      const results = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap, settings: sharedSettings }));
      expect(results.find((r) => r.subject === "default.KV")).toMatchObject({
        status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "inline_type_import_unknown" }) })],
      });
      expect(results.find((r) => r.subject === "prod.KV")).toBeUndefined();
    });

    it("does not walk inline-type target of an erasing environment even when another env preserves", async () => {
      const sub = join(dir, "r31-separate-entries-erase");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "separate-entries",
          main: "src/default.ts",
          tsconfig: "tsconfig.default.json",
          env: {
            prod: {
              main: "src/prod.ts",
              tsconfig: "tsconfig.prod.json",
            },
          },
        }),
        "tsconfig.default.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.prod.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/only-default.ts": [
          "export type OnlyT = { x: number };",
          'export function touch(env: { ONLY_DEFAULT_KV: KVNamespace }) { return env.ONLY_DEFAULT_KV.get("a"); }',
        ].join("\n"),
        "src/default.ts": [
          'import { type OnlyT } from "./only-default";',
          "export const d: OnlyT = { x: 1 };",
          "export default { fetch() { return new Response('d'); } };",
        ].join("\n"),
        "src/prod.ts": "export default { fetch() { return new Response('p'); } };",
      });
      const snap = await buildCodeSnapshot(sub, sharedSettings, NOW);
      expect(snap.scope.examined).not.toContain("src/only-default.ts");
      expect(ofKind(snap.facts, "env.use")).toEqual([]);
    });

    it("reaches shared file visited earlier by erasing env when preserving env arrives at a deeper level", async () => {
      const sub = join(dir, "r31-diamond-late-env");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "diamond-late",
          main: "src/e0.ts",
          tsconfig: "tsconfig.erase.json",
          env: {
            prod: {
              main: "src/e1.ts",
              tsconfig: "tsconfig.preserve.json",
            },
          },
        }),
        "tsconfig.erase.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.preserve.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/deep.ts": [
          "export type DeepT = { ok: boolean };",
          "export interface DeepEnv { DEEP_KV: KVNamespace }",
          'export function f(env: DeepEnv) { return env.DEEP_KV.get("k"); }',
        ].join("\n"),
        "src/shared.ts": [
          'import { type DeepT } from "./deep";',
          "export const x: DeepT = { ok: true };",
        ].join("\n"),
        "src/mid.ts": 'export { x } from "./shared";',
        "src/e0.ts": 'import { x } from "./shared"; export default { fetch() { return new Response(String(x.ok)); } };',
        "src/e1.ts": 'import { x } from "./mid"; export default { fetch() { return new Response(String(x.ok)); } };',
      });
      const snap = await buildCodeSnapshot(sub, sharedSettings, NOW);
      expect(snap.scope.examined).toContain("src/deep.ts");
      const deepUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "DEEP_KV")!;
      expect(factReachability(snap, deepUse).usedByEnvs).toEqual([1]);
    });

    it("scopes kv.flag-propagation vars per environment when main is shared", async () => {
      const sub = join(dir, "r31-flag-prop-shared-main");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "flag-shared",
          main: "src/index.ts",
          tsconfig: "tsconfig.erase.json",
          kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
          vars: { CACHE_MS: "120000" },
          env: {
            prod: {
              tsconfig: "tsconfig.preserve.json",
              kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000002" }],
              vars: { CACHE_MS: "0" },
            },
          },
        }),
        "tsconfig.erase.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.preserve.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "src/flags.ts": [
          "export type FlagType = { on: boolean };",
          "export async function isKilled(env: { FLAGS: KVNamespace; CACHE_MS: string }) {",
          "  const cacheTtlMs = Number(env.CACHE_MS);",
          "  void cacheTtlMs;",
          '  return env.FLAGS.get("kill");',
          "}",
        ].join("\n"),
        "src/index.ts": [
          'import { type FlagType } from "./flags";',
          "export const ft: FlagType = { on: false };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, sharedSettings, NOW);
      const flagRead = ofKind(snap.facts, "kv.flag-read").find((f) => f.binding === "FLAGS")!;
      expect(factReachability(snap, flagRead).usedByEnvs).toEqual([1]);

      const base = heuristicModel("clean-flag");
      const req = {
        ...base.requirements[0]!,
        input: {
          ...base.requirements[0]!.input,
          semantics: { max_propagation_seconds: 90 },
          links: { code: [flagRead.key] },
        },
      };
      const results = kvFlagPropagation.evaluate({
        ...base,
        config: snap.config!,
        code: snap,
        requirements: [req],
      });
      // prod has CACHE_MS = 0 -> delay 60s <= 90s limit, so default's 120000ms must not trigger a fail.
      expect(results).toMatchObject([{ status: "unknown" }]);
    });
  });

  describe("R31-2 refuses to open or hash secret files referenced as tsconfig", () => {
    it("excludes .dev.vars and .env* via wrangler tsconfig, extends, references and variant names", async () => {
      const canary = "FLAREPLAN_CANARY_TSCONFIG_SECRET_9991";
      const sub = join(dir, "r31-secret-tsconfig");
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name: "secret-ts",
          main: "src/index.ts",
          tsconfig: ".dev.vars",
        }),
        ".dev.vars": `API_TOKEN=${canary}\n`,
        ".env": `OTHER_TOKEN=${canary}\n`,
        ".dev.vars.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false }, canary }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.files.some((f) => f.path.includes(".dev.vars") || f.path.includes(".env"))).toBe(false);
      expect(snap.scope.examined.some((p) => p.includes(".dev.vars") || p.includes(".env"))).toBe(false);
      expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#tsconfig", reason: "other" });
      expect(JSON.stringify(snap.scope.not_examined)).not.toContain(".dev.vars");
      expect(codeSnapshotUntrusted(snap)).toContainEqual({ source: "wrangler.jsonc#tsconfig", provenance: "observed", text: ".dev.vars" });
      expect(JSON.stringify(snap)).not.toContain(canary);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snap, kvUse).possibleUsedByEnvs).toEqual([0]);

      const subRefs = join(dir, "r31-secret-extends-refs");
      await writeFiles(subRefs, {
        "wrangler.jsonc": JSON.stringify({ name: "secret-refs", main: "src/index.ts" }),
        ".dev.vars": `API_TOKEN=${canary}\n`,
        ".env": `API_TOKEN=${canary}\n`,
        ".dev.vars.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.json": JSON.stringify({
          extends: ["./.env", "./.DEV.VARS", "./.dev.vars.json"],
          references: [{ path: "./.dev.vars" }],
        }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snapRefs = await buildCodeSnapshot(subRefs, SETTINGS, NOW);
      for (const bad of [".env", ".DEV.VARS", ".dev.vars", ".dev.vars.json"]) {
        expect(snapRefs.files.some((f) => f.path === bad)).toBe(false);
        expect(snapRefs.scope.examined).not.toContain(bad);
      }
      expect(snapRefs.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends[0]", reason: "other" });
      expect(JSON.stringify(snapRefs.scope.not_examined)).not.toContain(".env");
      expect(JSON.stringify(snapRefs.scope.not_examined)).not.toContain(".dev.vars");
      expect(JSON.stringify(snapRefs.scope.not_examined)).not.toContain(".DEV.VARS");
      expect(JSON.stringify(snapRefs)).not.toContain(canary);
      const kvRefs = ofKind(snapRefs.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snapRefs, kvRefs).possibleUsedByEnvs).toEqual([0]);
    });
  });

  describe("R31-4 keeps unparseable tsconfig out of scope.examined and records not_examined gaps", () => {
    it("excludes malformed and too-deep tsconfig.json from scope.examined while recording digest and not_examined", async () => {
      const subMalformed = join(dir, "r31-malformed-tsconfig");
      await writeFiles(subMalformed, {
        "wrangler.jsonc": JSON.stringify({ name: "malformed-ts", main: "src/index.ts" }),
        "tsconfig.json": "{ not valid json",
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snapMalformed = await buildCodeSnapshot(subMalformed, SETTINGS, NOW);
      expect(snapMalformed.files.some((f) => f.path === "tsconfig.json")).toBe(true);
      expect(snapMalformed.scope.examined).not.toContain("tsconfig.json");
      expect(snapMalformed.scope.not_examined).toContainEqual({ item: "tsconfig.json", reason: "unsupported_syntax" });
      expect(snapMalformed.scope.not_examined).toContainEqual({ item: "src/index.ts: inline type import erasure unknown", reason: "other" });
      expect(JSON.stringify(snapMalformed.scope.not_examined)).not.toContain("./register");
      expect(codeSnapshotUntrusted(snapMalformed)).toContainEqual({ source: "code src/index.ts#inline_type_import", provenance: "observed", text: "./register" });

      const subDeep = join(dir, "r31-deep-tsconfig");
      await writeFiles(subDeep, {
        "wrangler.jsonc": JSON.stringify({ name: "deep-ts", main: "src/index.ts" }),
        "tsconfig.json": "[".repeat(1005) + "]".repeat(1005),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snapDeep = await buildCodeSnapshot(subDeep, SETTINGS, NOW);
      expect(snapDeep.files.some((f) => f.path === "tsconfig.json")).toBe(true);
      expect(snapDeep.scope.examined).not.toContain("tsconfig.json");
      expect(snapDeep.scope.not_examined).toContainEqual({ item: "tsconfig.json", reason: "too_deep" });
      expect(snapDeep.scope.not_examined).toContainEqual({ item: "src/index.ts: inline type import erasure unknown", reason: "other" });
      expect(JSON.stringify(snapDeep.scope.not_examined)).not.toContain("./register");
      expect(codeSnapshotUntrusted(snapDeep)).toContainEqual({ source: "code src/index.ts#inline_type_import", provenance: "observed", text: "./register" });

      // Positive control: valid erasing tsconfig.json is in scope.examined and leaves not_examined empty.
      const subValid = join(dir, "r31-valid-tsconfig");
      await writeFiles(subValid, {
        "wrangler.jsonc": JSON.stringify({ name: "valid-ts", main: "src/index.ts" }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": "export type T = { ok: boolean };",
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snapValid = await buildCodeSnapshot(subValid, SETTINGS, NOW);
      expect(snapValid.scope.examined).toContain("tsconfig.json");
      expect(snapValid.scope.not_examined).toEqual([]);
    });
  });

  describe("R31-5 memoizes tsconfig DAG traversal and caps total exploration work", () => {
    it("resolves a 10-level diamond DAG (1024 paths) cleanly with memoization", async () => {
      const sub = join(dir, "r31-diamond-dag");
      const files: Record<string, string> = {
        "wrangler.jsonc": JSON.stringify({
          name: "dag",
          main: "src/index.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
        }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
        "configs/leaf.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
      };
      for (let level = 1; level <= 9; level++) {
        const nextA = level === 1 ? "./leaf.json" : `./l${level - 1}a.json`;
        const nextB = level === 1 ? "./leaf.json" : `./l${level - 1}b.json`;
        files[`configs/l${level}a.json`] = JSON.stringify({ extends: [nextA, nextB] });
        files[`configs/l${level}b.json`] = JSON.stringify({ extends: [nextA, nextB] });
      }
      files["tsconfig.json"] = JSON.stringify({ extends: ["./configs/l9a.json", "./configs/l9b.json"] });
      await writeFiles(sub, files);

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snap, kvUse).usedByEnvs).toEqual([0]);
      expect(snap.scope.not_examined).toEqual([]);
    });

    it("caps wide extends fan-out and repeated extends with too_large and unknown fallback", async () => {
      const subWide = join(dir, "r31-wide-fanout");
      const exts = [];
      const files: Record<string, string> = {
        "wrangler.jsonc": JSON.stringify({ name: "wide", main: "src/index.ts" }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      };
      for (let i = 0; i < 80; i++) {
        const name = `configs/r${i}.json`;
        exts.push(`./${name}`);
        files[name] = JSON.stringify(i === 79 ? { compilerOptions: { verbatimModuleSyntax: true } } : {});
      }
      files["tsconfig.json"] = JSON.stringify({ extends: exts });
      await writeFiles(subWide, files);

      const snapWide = await buildCodeSnapshot(subWide, SETTINGS, NOW);
      expect(snapWide.scope.not_examined.some((n) => n.reason === "too_large")).toBe(true);
      const kvWide = ofKind(snapWide.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snapWide, kvWide).possibleUsedByEnvs).toEqual([0]);

      const subDup = join(dir, "r31-dup-exts");
      await writeFiles(subDup, {
        "wrangler.jsonc": JSON.stringify({ name: "dup-exts", main: "src/index.ts" }),
        "leaf.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.json": JSON.stringify({ extends: Array.from({ length: 300 }, () => "./leaf.json") }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });
      const snapDup = await buildCodeSnapshot(subDup, SETTINGS, NOW);
      expect(snapDup.scope.not_examined.some((n) => n.reason === "too_large")).toBe(true);
      const kvDup = ofKind(snapDup.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snapDup, kvDup).possibleUsedByEnvs).toEqual([0]);
    });
  });

  describe("R31-6 avoids snapshot schema failure on overlong tsconfig paths (>300 and >512 chars)", () => {
    it.each([
      ["340 chars (exceeds Scope.examined 300 cap)", 7],
      ["540 chars (exceeds RelPath 512 cap)", 12],
    ])("marks overlong extended tsconfig (%s) not_examined instead of throwing", async (_label, depth) => {
      const seg = "a".repeat(45);
      const nestedDir = Array.from({ length: depth }, () => seg).join("/");
      const relTarget = `${nestedDir}/tsconfig.base.json`;
      const sub = join(dir, `r31-long-${depth}`);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({ name: `long-${depth}`, main: "src/index.ts" }),
        "tsconfig.json": JSON.stringify({ extends: `./${relTarget}` }),
        [relTarget]: JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function use(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/index.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
      });

      const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
      expect(snap.files.some((f) => f.path.length > 300)).toBe(false);
      expect(snap.scope.examined.every((p) => p.length <= 300)).toBe(true);
      expect(snap.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends", reason: "other" });
      expect(JSON.stringify(snap.scope.not_examined)).not.toContain(seg);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV")!;
      expect(factReachability(snap, kvUse).possibleUsedByEnvs).toEqual([0]);
    });
  });
});
