import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, factReachability } from "../../../src/collect/code/snapshot.ts";
import { type CodeFact, CodeSnapshot } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { bindingDeclaredVsUsed } from "../../../src/rules/binding-declared-vs-used.ts";
import { run, sandbox } from "../../protocol/helpers-15b.ts";
import { model as detModel } from "../../rules/deterministic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const NOW = "2026-12-09T09:00:00.000Z";
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-33 tsconfig references exclusion, importsNotUsedAsValues error, and inspect re-export isolation", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr33-"));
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

  describe("R33-3 and R33-4 match esbuild runtime tsconfig semantics", () => {
    const multiSettings = ProjectSettings.parse({
      project: "codex-r33-tsconfig",
      environments: {
        default: { account: "main", deployed: true },
        staging: { account: "main", deployed: true },
      },
      accounts: { main: { cf_profile: "default" } },
    });

    async function evalMultiEnv(name: string, extraFiles: Record<string, string>, wranglerOver: Record<string, unknown> = {}) {
      const sub = join(dir, name);
      await writeFiles(sub, {
        "wrangler.jsonc": JSON.stringify({
          name,
          main: "src/prod.ts",
          kv_namespaces: [{ binding: "KV", id: "00000000000000000000000000000001" }],
          env: { staging: { main: "src/staging.ts" } },
          ...wranglerOver,
        }),
        "src/register.ts": [
          "export type T = { ok: boolean };",
          "export interface Env { KV: KVNamespace }",
          'export function runRegister(env: Env) { return env.KV.get("k"); }',
        ].join("\n"),
        "src/prod.ts": [
          'import { runRegister } from "./register";',
          "export default { fetch(_r: Request, env: { KV: KVNamespace }) { return runRegister(env); } };",
        ].join("\n"),
        "src/staging.ts": [
          'import { type T } from "./register";',
          "export const v: T = { ok: true };",
          "export default { fetch() { return new Response('ok'); } };",
        ].join("\n"),
        ...extraFiles,
      });
      const snap = await buildCodeSnapshot(sub, multiSettings, NOW);
      const kvUse = ofKind(snap.facts, "env.use").find((f) => f.binding === "KV");
      const results = bindingDeclaredVsUsed.evaluate(detModel({ config: snap.config!, code: snap, settings: multiSettings }));
      return { snap, kvUse, results, stagingRes: results.find((r) => r.subject === "staging.KV") };
    }

    it("R33-3 resolves selected tsconfig and extends only, ignoring project references", async () => {
      const solutionWithToolsRef = await evalMultiEnv("r33-solution-ref-ignored", {
        "tsconfig.tools.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.json": JSON.stringify({
          files: [],
          references: [{ path: "./tsconfig.tools.json" }],
        }),
      });
      expect(factReachability(solutionWithToolsRef.snap, solutionWithToolsRef.kvUse!).usedBy).toEqual(["src/prod.ts"]);
      expect(factReachability(solutionWithToolsRef.snap, solutionWithToolsRef.kvUse!).usedByEnvs).toEqual([0]);
      expect(factReachability(solutionWithToolsRef.snap, solutionWithToolsRef.kvUse!).possibleUsedByEnvs).toBeUndefined();
      expect(solutionWithToolsRef.stagingRes).toBeUndefined();

      const workerFalseRefTrue = await evalMultiEnv("r33-worker-false-ref-true", {
        "tsconfig.other.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { verbatimModuleSyntax: false },
          references: [{ path: "./tsconfig.other.json" }],
        }),
      });
      expect(factReachability(workerFalseRefTrue.snap, workerFalseRefTrue.kvUse!).usedByEnvs).toEqual([0]);
      expect(factReachability(workerFalseRefTrue.snap, workerFalseRefTrue.kvUse!).possibleUsedByEnvs).toBeUndefined();
      expect(workerFalseRefTrue.stagingRes).toBeUndefined();

      const workerTrueRefFalse = await evalMultiEnv("r33-worker-true-ref-false", {
        "tsconfig.other.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
        "tsconfig.json": JSON.stringify({
          compilerOptions: { verbatimModuleSyntax: true },
          references: [{ path: "./tsconfig.other.json" }],
        }),
      });
      expect(factReachability(workerTrueRefFalse.snap, workerTrueRefFalse.kvUse!).usedByEnvs).toEqual([0, 1]);
      expect(workerTrueRefFalse.stagingRes?.status).toBe("fail");

      const explicitWranglerExtends = await evalMultiEnv(
        "r33-wrangler-ts-extends",
        {
          "tsconfig.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: false } }),
          "tsconfig.base.json": JSON.stringify({ compilerOptions: { verbatimModuleSyntax: true } }),
          "tsconfig.worker.json": JSON.stringify({ extends: "./tsconfig.base.json" }),
        },
        { tsconfig: "tsconfig.worker.json" },
      );
      expect(factReachability(explicitWranglerExtends.snap, explicitWranglerExtends.kvUse!).usedByEnvs).toEqual([0, 1]);
      expect(explicitWranglerExtends.stagingRes?.status).toBe("fail");
    });

    it('R33-4 treats importsNotUsedAsValues: "error" as preserving inline type imports like esbuild', async () => {
      const standalone = await evalMultiEnv("r33-legacy-error", {
        "tsconfig.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "error" } }),
      });
      expect(factReachability(standalone.snap, standalone.kvUse!).usedByEnvs).toEqual([0, 1]);
      expect(standalone.stagingRes?.status).toBe("fail");

      const laterError = await evalMultiEnv("r33-legacy-remove-then-error", {
        "tsconfig.a.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "remove" } }),
        "tsconfig.b.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "error" } }),
        "tsconfig.json": JSON.stringify({ extends: ["./tsconfig.a.json", "./tsconfig.b.json"] }),
      });
      expect(factReachability(laterError.snap, laterError.kvUse!).usedByEnvs).toEqual([0, 1]);
      expect(laterError.stagingRes?.status).toBe("fail");

      const laterRemove = await evalMultiEnv("r33-legacy-error-then-remove", {
        "tsconfig.a.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "error" } }),
        "tsconfig.b.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "remove" } }),
        "tsconfig.json": JSON.stringify({ extends: ["./tsconfig.a.json", "./tsconfig.b.json"] }),
      });
      expect(factReachability(laterRemove.snap, laterRemove.kvUse!).usedByEnvs).toEqual([0]);
      expect(factReachability(laterRemove.snap, laterRemove.kvUse!).possibleUsedByEnvs).toBeUndefined();
      expect(laterRemove.stagingRes).toBeUndefined();

      const laterUnknown = await evalMultiEnv("r33-legacy-error-then-pkg", {
        "tsconfig.a.json": JSON.stringify({ compilerOptions: { importsNotUsedAsValues: "error" } }),
        "tsconfig.json": JSON.stringify({ extends: ["./tsconfig.a.json", "@pkg/base"] }),
      });
      expect(factReachability(laterUnknown.snap, laterUnknown.kvUse!).usedByEnvs).toEqual([0]);
      expect(factReachability(laterUnknown.snap, laterUnknown.kvUse!).possibleUsedByEnvs).toEqual([1]);
      expect(laterUnknown.stagingRes?.status).toBe("unknown");
    });
  });

  describe("R33-6 strips unresolved_reexports specifier from inspect results and moves safe ones to untrusted[]", () => {
    it("isolates DO unresolved re-export specifiers into inspect env.untrusted and excludes home paths", async () => {
      const macHome = ["/", "Users", "/", "example-user"].join("");
      const homeSpec = `file://${macHome}/private/do-lib`;
      const realHome = homedir();
      const s = await sandbox("booking-kv");
      try {
        await writeFile(
          join(s.repo, "wrangler.jsonc"),
          JSON.stringify({
            name: "r33-reexport-inspect",
            main: "src/index.ts",
            durable_objects: {
              bindings: [
                { name: "REMOTE_DO", class_name: "RemoteDO" },
                { name: "HOME_DO", class_name: "HomeDO" },
              ],
            },
            exports: {
              RemoteDO: { type: "durable-object", state: "created", storage: "sqlite" },
              HomeDO: { type: "durable-object", state: "created", storage: "sqlite" },
            },
          }),
        );
        await writeFile(
          join(s.repo, "src/index.ts"),
          [
            'export { RemoteDO, HomeDO } from "./relay.ts";',
            "export default { fetch() { return new Response('ok'); } };",
          ].join("\n"),
        );
        await writeFile(
          join(s.repo, "src/relay.ts"),
          [
            'export { RemoteDO } from "@pkg/do-untrusted-prompt";',
            `export { HomeDO } from ${JSON.stringify(homeSpec)};`,
          ].join("\n"),
        );

        const inspected = await run(s, ["inspect"]);
        const snap = CodeSnapshot.parse(inspected.env.results[0]);
        expect(snap.unresolved_reexports).toEqual([
          { entry: "src/index.ts", file: "src/relay.ts", line: 1 },
          { entry: "src/index.ts", file: "src/relay.ts", line: 2 },
        ]);
        expect(snap.unresolved_reexports?.[0]).not.toHaveProperty("specifier");
        expect(snap.unresolved_reexports?.[1]).not.toHaveProperty("specifier");

        const resultsJson = JSON.stringify(inspected.env.results);
        expect(resultsJson).not.toContain("@pkg/do-untrusted-prompt");
        expect(resultsJson).not.toContain(macHome);

        const fullJson = JSON.stringify(inspected.env);
        expect(fullJson).not.toContain(macHome);
        if (realHome.length > 1) expect(fullJson).not.toContain(realHome);

        expect(inspected.env.untrusted).toContainEqual({
          source: "code src/relay.ts:1#unresolved_reexport",
          provenance: "observed",
          text: "@pkg/do-untrusted-prompt",
        });
      } finally {
        await s.cleanup();
      }
    });
  });
});
