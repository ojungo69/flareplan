import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r7" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-7 findings: DO aliases, unresolved star behind named re-export, bounded cycle resolution", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr7-code-"));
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

  it("R7-2 resolves unwritten const and namespace aliases to imported DO classes, and marks untraceable/mutated aliases unconfirmed", async () => {
    const subA = join(dir, "alias-chain");
    await writeFiles(subA, {
      "wrangler.jsonc": JSON.stringify({
        name: "do-alias",
        main: "src/index.ts",
        durable_objects: {
          bindings: [
            { name: "COUNTER", class_name: "Counter" },
            { name: "NS_COUNTER", class_name: "NsCounter" },
          ],
        },
        exports: {
          Counter: { type: "durable-object", state: "created", storage: "sqlite" },
          NsCounter: { type: "durable-object", state: "created", storage: "sqlite" },
        },
      }),
      "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
      "src/index.ts": [
        'import { Counter as ImportedCounter } from "./counter";',
        'import * as ns from "./counter";',
        "const Mid = ImportedCounter;",
        "export const Counter = Mid;",
        "export const NsCounter = ns.Counter;",
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const snapA = await buildCodeSnapshot(subA, SETTINGS, NOW);
    const clsA = ofKind(snapA.facts, "do.class").find((c) => c.class_name === "Counter");
    expect(clsA?.exported_names).toEqual(["Counter", "NsCounter"]);
    expect(clsA?.exported_by?.["src/index.ts"]).toEqual(["Counter", "NsCounter"]);
    const resA = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snapA.config, code: snapA });
    expect(resA.find((r) => r.subject === "default.COUNTER")).toMatchObject({ status: "not_applicable" });
    expect(resA.find((r) => r.subject === "default.NS_COUNTER")).toMatchObject({ status: "not_applicable" });

    // Negative / untraceable control: reassigned let alias & wrapped call must remain unconfirmed (not absent).
    const subB = join(dir, "mutated-alias");
    await writeFiles(subB, {
      "wrangler.jsonc": JSON.stringify({
        name: "do-mutated-alias",
        main: "src/index.ts",
        durable_objects: {
          bindings: [
            { name: "COUNTER", class_name: "Counter" },
            { name: "WRAPPED", class_name: "Wrapped" },
          ],
        },
        exports: {
          Counter: { type: "durable-object", state: "created", storage: "sqlite" },
          Wrapped: { type: "durable-object", state: "created", storage: "sqlite" },
        },
      }),
      "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n',
      "src/index.ts": [
        'import { Counter as ImportedCounter } from "./counter";',
        "let Counter = ImportedCounter;",
        "Counter = {} as typeof ImportedCounter;",
        "export { Counter };",
        "export const Wrapped = Object.assign(ImportedCounter, {});",
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const snapB = await buildCodeSnapshot(subB, SETTINGS, NOW);
    const clsB = ofKind(snapB.facts, "do.class").find((c) => c.class_name === "Counter");
    expect(clsB?.exported_names).toBeUndefined();
    expect(snapB.scope.not_examined).toContainEqual({ item: "src/index.ts: durable_objects.bindings[0] (opaque export)", reason: "other" });
    expect(snapB.scope.not_examined).toContainEqual({ item: "src/index.ts: durable_objects.bindings[1] (opaque export)", reason: "other" });
    const resB = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snapB.config, code: snapB });
    expect(resB.find((r) => r.subject === "durable_objects.bindings[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
    expect(resB.find((r) => r.subject === "durable_objects.bindings[1]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
  });

  it("R7-3 records unresolved export * reached through a named re-export in not_examined and keeps DO exports unconfirmed", async () => {
    const sub = join(dir, "named-star-unresolved");
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name: "do-barrel",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "COUNTER", class_name: "Counter" }] },
        exports: { Counter: { type: "durable-object", state: "created", storage: "sqlite" } },
      }),
      "src/barrel.ts": 'export * from "unscanned-do-pkg";\n',
      "src/index.ts": 'export { Counter } from "./barrel";\nexport default { fetch() { return new Response("ok"); } };\n',
    });
    const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
    expect(snap.scope.not_examined).toContainEqual({ item: "src/barrel.ts: unresolved re-export (line 1)", reason: "other" });
    expect(JSON.stringify(snap.scope.not_examined)).not.toContain("unscanned-do-pkg");
    const res = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap.config, code: snap });
    expect(res.find((r) => r.subject === "durable_objects.bindings[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "do_class_export_unconfirmed" }) })],
    });
  });

  it("R7-4 resolves export graphs with diamonds leading into export * cycles without exponential hang", async () => {
    const sub = join(dir, "diamond-cycle");
    const files: Record<string, string> = {
      "wrangler.jsonc": JSON.stringify({
        name: "diamond-cycle",
        main: "src/index.ts",
        durable_objects: { bindings: [{ name: "COUNTER", class_name: "Target" }] },
        exports: { Target: { type: "durable-object", state: "created", storage: "sqlite" } },
      }),
      "src/index.ts": 'export { Target } from "./m0";\nexport * from "./m0";\nexport default { fetch() { return new Response("ok"); } };\n',
      "src/cycA.ts": 'export * from "./cycB";\nexport * from "./leaf";\n',
      "src/cycB.ts": 'export * from "./cycA";\n',
      "src/leaf.ts": 'import { DurableObject } from "cloudflare:workers";\nexport class Target extends DurableObject {}\n',
    };
    const levels = 24;
    for (let i = 0; i < levels; i++) {
      const nextA = i + 1 === levels ? "./cycA" : `./a${i + 1}`;
      const nextB = i + 1 === levels ? "./cycB" : `./b${i + 1}`;
      if (i === 0) {
        files["src/m0.ts"] = `export * from "${nextA}";\nexport * from "${nextB}";\n`;
      } else {
        files[`src/a${i}.ts`] = `export * from "${nextA}";\nexport * from "${nextB}";\n`;
        files[`src/b${i}.ts`] = `export * from "${nextA}";\nexport * from "${nextB}";\n`;
      }
    }
    await writeFiles(sub, files);

    const started = Date.now();
    const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
    const elapsed = Date.now() - started;
    // 27 sequential parser child spawns under full-suite parallel load; exponential 2^24 still hangs or hits the step cap.
    expect(elapsed).toBeLessThan(20_000);
    expect(snap.scope.not_examined).toEqual([]);
    const target = ofKind(snap.facts, "do.class").find((c) => c.class_name === "Target");
    expect(target?.exported_names).toEqual(["Target"]);
  });
});
