import type { Dirent } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createImportResolver, WALK_LIMITS, walkSources } from "../../../src/collect/code/walk.ts";

let base: string;
let repo: string;

async function put(rel: string, text: string): Promise<void> {
  await mkdir(join(repo, rel, ".."), { recursive: true });
  await writeFile(join(repo, rel), text);
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-walk-")));
  repo = join(base, "repo");
  await mkdir(repo);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("walkSources", () => {
  it("follows relative imports from the entry: extensionless, .js written for .ts, /index, re-exports", async () => {
    await put("src/index.ts", 'import { a } from "./a.js";\nexport * from "./lib";\nimport "hono";\nimport data from "./data.json";\nimport { db } from "~/db";\n');
    await put("src/a.ts", 'import type { T } from "./types";\nexport const a = 1;\n');
    await put("src/lib/index.ts", "export const b = 2;\n");
    await put("src/data.json", "{}");
    await put("src/types.ts", "export type T = 1;\n");
    await put("src/unused.ts", "export const never = env.NEVER;\n");
    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts", "src/a.ts", "src/lib/index.ts"]);
    expect(w.parsed.every((p) => p.ok)).toBe(true);
    // A path alias is not a package, so leaving it unread is reported; "hono" is a package and is not.
    expect(w.notExamined).toEqual([{ item: "src/index.ts: ~/db", reason: "other" }]);
  });

  it("keeps unread path identities separate from their redacted display values", async () => {
    const name = "Ab".repeat(20);
    const file = "src/" + name + ".ts";
    await put("src/index.ts", `import "./${name}";`);
    await symlink(join(base, "missing.ts"), join(repo, file));
    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS);
    expect(w.notExamined).toContainEqual({ item: file, reason: "outside_root" });
  });

  it("does not read through a symlink or out of the repo, and reports both", async () => {
    await writeFile(join(base, "outside.ts"), "export const secret = 1;\n");
    await put("src/index.ts", 'import "./linked";\nimport "../../outside";\n');
    await symlink(join(base, "outside.ts"), join(repo, "src", "linked.ts"));
    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(w.notExamined).toEqual([
      { item: "src/linked.ts", reason: "outside_root" },
      { item: "../outside", reason: "outside_root" },
    ]);
  });

  it("stops at the import depth limit and reports what lies beyond", async () => {
    await put("src/index.ts", 'import "./one";\n');
    await put("src/one.ts", 'import "./two";\n');
    await put("src/two.ts", "export {};\n");
    const w = await walkSources(repo, "src/index.ts", { ...WALK_LIMITS, maxDepth: 1 });
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts", "src/one.ts"]);
    expect(w.notExamined).toEqual([{ item: "src/two.ts", reason: "too_deep" }]);
  });

  it("without an entry reads every source file, but never dot files, node_modules or declarations", async () => {
    await put("src/index.ts", "export {};\n");
    await put(".hidden/x.ts", "export {};\n");
    await put("node_modules/pkg/index.js", "export {};\n");
    await put("worker-configuration.d.ts", "interface Env {}\n");
    await put("my file.ts", "export {};\n");
    const w = await walkSources(repo, null, WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(w.notExamined).toEqual([{ item: "my file.ts", reason: "other" }]);
  });

  it("does not key a file whose name holds a bidi or zero-width character", async () => {
    await put("src/index.ts", "export {};\n");
    await put("src/a\u202Eb.ts", "export {};\n");
    await put("src/c\u200Bd.ts", "export {};\n");
    const w = await walkSources(repo, null, WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(w.notExamined.map((n) => n.reason)).toEqual(["other", "other"]);
  });
});

describe("walkSources limits and key safety", () => {
  it("stops listing at the file cap and reports the rest once", async () => {
    for (const n of ["a", "b", "c", "d", "e"]) await put(`src/${n}.ts`, "export {};\n");
    const w = await walkSources(repo, null, { ...WALK_LIMITS, maxFiles: 2 });
    expect(w.files.map((f) => f.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(w.notExamined).toEqual([{ item: "src/c.ts and later files: file cap 2 reached", reason: "too_large" }]);
  });

  it("holds a bounded amount of source text and reports the file past it", async () => {
    await put("src/index.ts", 'import "./a";\nimport "./b";\n');
    await put("src/a.ts", `export const a = "${"x".repeat(40)}";\n`);
    await put("src/b.ts", `export const b = "${"y".repeat(40)}";\n`);
    const w = await walkSources(repo, "src/index.ts", { ...WALK_LIMITS, maxTotalChars: 100 });
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts", "src/a.ts"]);
    expect(w.notExamined).toEqual([{ item: "src/b.ts", reason: "too_large" }]);
  });

  it.each([
    ["a quote", "src/x'y.ts"],
    ["a backtick", "src/x`y.ts"],
    ["a Unicode tag character", "src/x\u{E0041}y.ts"],
    ["a soft hyphen", "src/x\u00ADy.ts"],
    ["variation selectors", "src/pay\u{E0100}\u{E0101}\uFE0F.ts"],
    ["a Hangul filler", "src/pay\u3164.ts"],
    ["a combining grapheme joiner", "src/pay\u034F.ts"],
  ])("does not key a file whose name holds %s", async (_label, name) => {
    await put("src/index.ts", "export {};\n");
    await put(name, "export {};\n");
    const w = await walkSources(repo, null, WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(w.notExamined).toEqual([{ item: name, reason: "other" }]);
  });

  it("still keys route-style names", async () => {
    await put("src/users.$id.tsx", "export {};\n");
    await put("src/[slug].ts", "export {};\n");
    expect((await walkSources(repo, null, WALK_LIMITS)).files.map((f) => f.path)).toEqual(["src/[slug].ts", "src/users.$id.tsx"]);
  });
});

describe("import resolution semantics and probe caching", () => {
  it("preserves candidate precedence for CODE_EXT, JS_TO_TS, /index, and .d.ts", async () => {
    await put(
      "src/index.ts",
      [
        'import "./code-ext";',
        'import "./js-existing.js";',
        'import "./js-to-ts.js";',
        'import "./mjs-to-mts.mjs";',
        'import "./dir-only";',
        'import "./file-over-dir";',
        'import "./types-only";',
      ].join("\n") + "\n",
    );
    await put("src/code-ext.ts", "export const ext = 'ts';\n");
    await put("src/code-ext.tsx", "export const ext = 'tsx';\n");
    await put("src/code-ext.js", "export const ext = 'js';\n");
    await put("src/js-existing.js", "export const js = 1;\n");
    await put("src/js-existing.ts", "export const js = 2;\n");
    await put("src/js-to-ts.ts", "export const ts = 1;\n");
    await put("src/js-to-ts.tsx", "export const ts = 2;\n");
    await put("src/mjs-to-mts.mts", "export const mts = 1;\n");
    await put("src/dir-only/index.tsx", "export const d = 1;\n");
    await put("src/file-over-dir.js", "export const f = 1;\n");
    await put("src/file-over-dir/index.ts", "export const f = 2;\n");
    await put("src/types-only.d.ts", "export type Only = string;\n");

    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS);
    const edges = w.resolvedImports.get("src/index.ts");
    expect(edges).toEqual(
      new Map([
        ["./code-ext", "src/code-ext.ts"],
        ["./js-existing.js", "src/js-existing.js"],
        ["./js-to-ts.js", "src/js-to-ts.ts"],
        ["./mjs-to-mts.mjs", "src/mjs-to-mts.mts"],
        ["./dir-only", "src/dir-only/index.tsx"],
        ["./file-over-dir", "src/file-over-dir.js"],
      ]),
    );
    expect(w.notExamined).toEqual([]);
  });

  it("detects symlinked ancestor directories and never reads outside the repo", async () => {
    const outsideDir = join(base, "outside-dir");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(join(outsideDir, "index.ts"), "export const secret = 1;\n");
    await writeFile(join(outsideDir, "mod.ts"), "export const secret = 2;\n");
    await put("src/index.ts", 'import "./linked-dir";\nimport "./linked-dir/mod";\n');
    await symlink(outsideDir, join(repo, "src", "linked-dir"));

    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(w.notExamined).toEqual([
      { item: "src/linked-dir/index.ts", reason: "outside_root" },
      { item: "src/linked-dir/mod.ts", reason: "outside_root" },
    ]);
  });

  it("reports per-caller notExamined entries in deterministic order for repeated imports across a frontier", async () => {
    await writeFile(join(base, "secret.ts"), "export const secret = 1;\n");
    await put("src/index.ts", 'import "./a";\nimport "./b";\n');
    await put("src/a.ts", 'import "./shared";\nimport "./missing";\nimport "./linked";\nimport "~/alias-a";\n');
    await put("src/b.ts", 'import "./shared";\nimport "./missing";\nimport "./linked";\nimport "~/alias-b";\n');
    await put("src/shared.ts", "export const s = 1;\n");
    await symlink(join(base, "secret.ts"), join(repo, "src", "linked.ts"));

    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts", "src/a.ts", "src/b.ts", "src/shared.ts"]);
    expect(w.resolvedImports.get("src/a.ts")).toEqual(new Map([["./shared", "src/shared.ts"]]));
    expect(w.resolvedImports.get("src/b.ts")).toEqual(new Map([["./shared", "src/shared.ts"]]));
    expect(w.notExamined).toEqual([
      { item: "src/a.ts: ./missing", reason: "other" },
      { item: "src/linked.ts", reason: "outside_root" },
      { item: "src/a.ts: ~/alias-a", reason: "other" },
      { item: "src/b.ts: ./missing", reason: "other" },
      { item: "src/linked.ts", reason: "outside_root" },
      { item: "src/b.ts: ~/alias-b", reason: "other" },
    ]);
  });

  it("resolves preserved type imports through the shared resolver in deterministic order", async () => {
    await put("src/index.ts", 'import { type A } from "./a";\nimport { type Missing } from "./missing-type";\nimport { type B } from "./b";\n');
    await put("src/a.ts", "export type A = 1;\n");
    await put("src/b.ts", "export type B = 2;\n");

    const w = await walkSources(repo, "src/index.ts", WALK_LIMITS, {}, async () => ({
      inline: "preserve",
      inferred: "preserve",
      implicit: "preserve",
    }));
    expect(w.files.map((f) => f.path)).toEqual(["src/index.ts", "src/a.ts", "src/b.ts"]);
    expect(w.typeImports.get("src/index.ts")?.get("inline")).toEqual(
      new Map([
        ["./a", "src/a.ts"],
        ["./b", "src/b.ts"],
      ]),
    );
    expect(w.notExamined).toEqual([{ item: "src/index.ts: ./missing-type", reason: "other" }]);
  });

  it("reuses cached directory probes and shares in-flight syscalls across concurrent resolutions", async () => {
    await put("src/a.ts", "export const a = 1;\n");
    await put("src/b.ts", "export const b = 2;\n");
    await put("src/sub/index.ts", "export const s = 3;\n");

    let lstatCalls = 0;
    let readdirCalls = 0;
    const resolver = createImportResolver(repo, {
      lstat: async (p) => {
        lstatCalls++;
        return lstat(p);
      },
      readdir: async (p, opts) => {
        readdirCalls++;
        return readdir(p, opts);
      },
    });

    // Concurrent calls for the same directory and same (dir, spec) should share in-flight promises.
    const outcomes = await Promise.all([
      resolver.resolveImport("src/index.ts", "./sub"),
      resolver.resolveImport("src/other.ts", "./sub"),
      resolver.resolveImport("src/index.ts", "./a"),
      resolver.resolveImport("src/other.ts", "./b"),
      resolver.resolveImport("src/index.ts", "./missing"),
      resolver.resolveImport("src/other.ts", "./missing"),
    ]);

    expect(outcomes).toEqual([
      { target: "src/sub/index.ts" },
      { target: "src/sub/index.ts" },
      { target: "src/a.ts" },
      { target: "src/b.ts" },
      { target: null, notExamined: { item: "src/index.ts: ./missing", reason: "other" } },
      { target: null, notExamined: { item: "src/other.ts: ./missing", reason: "other" } },
    ]);
    // At most 1 readdir for `src` and 1 for `src/sub`; lstat only for `src` (and at most `src/sub` if raced before `src` readdir).
    expect(readdirCalls).toBe(2);
    expect(lstatCalls).toBeLessThanOrEqual(2);

    // Subsequent probes in the same directories hit memory caches with zero new syscalls.
    const beforeLstat = lstatCalls;
    const beforeReaddir = readdirCalls;
    const repeat = await Promise.all([
      resolver.resolveImport("src/third.ts", "./sub"),
      resolver.resolveImport("src/third.ts", "./a"),
      resolver.resolveImport("src/third.ts", "./missing"),
    ]);
    expect(repeat).toEqual([
      { target: "src/sub/index.ts" },
      { target: "src/a.ts" },
      { target: null, notExamined: { item: "src/third.ts: ./missing", reason: "other" } },
    ]);
    expect(lstatCalls).toBe(beforeLstat);
    expect(readdirCalls).toBe(beforeReaddir);
  });

  it("falls back to cached lstat for case-folded matches and unknown dirent types", async () => {
    const makeDirent = (name: string, kind: "file" | "unknown"): Dirent =>
      ({
        name,
        isSymbolicLink: () => false,
        isFile: () => kind === "file",
        isDirectory: () => false,
        isBlockDevice: () => false,
        isCharacterDevice: () => false,
        isFIFO: () => false,
        isSocket: () => false,
      }) as Dirent;

    const lstatPaths: string[] = [];
    const resolver = createImportResolver(repo, {
      lstat: async (p) => {
        lstatPaths.push(p);
        if (p === join(repo, "src")) return { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
        if (p === join(repo, "src", "widget.ts") || p === join(repo, "src", "unknown.ts")) {
          return { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true };
        }
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      readdir: async () => [makeDirent("Widget.ts", "file"), makeDirent("unknown.ts", "unknown")],
    });

    const [caseHit, unknownHit] = await Promise.all([
      resolver.resolveImport("src/index.ts", "./widget"),
      resolver.resolveImport("src/index.ts", "./unknown"),
    ]);
    expect(caseHit).toEqual({ target: "src/widget.ts" });
    expect(unknownHit).toEqual({ target: "src/unknown.ts" });
    expect(lstatPaths).toContain(join(repo, "src", "widget.ts"));
    expect(lstatPaths).toContain(join(repo, "src", "unknown.ts"));

    // Calling again from another file in the same dir reuses cached results without extra lstat calls.
    const countAfterFirst = lstatPaths.length;
    expect(await resolver.resolveImport("src/other.ts", "./widget")).toEqual({ target: "src/widget.ts" });
    expect(await resolver.resolveImport("src/other.ts", "./unknown")).toEqual({ target: "src/unknown.ts" });
    expect(lstatPaths.length).toBe(countAfterFirst);
  });
});
