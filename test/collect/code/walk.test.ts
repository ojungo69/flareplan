import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WALK_LIMITS, walkSources } from "../../../src/collect/code/walk.ts";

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
