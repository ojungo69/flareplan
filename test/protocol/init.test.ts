import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { initProject } from "../../src/protocol/init.ts";

let base: string;
let saved: string | undefined;
let root: StateRoot;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-init-")));
  saved = process.env.FLAREPLAN_HOME;
  process.env.FLAREPLAN_HOME = join(base, "home");
  await mkdir(join(base, "repo"));
  root = await resolveStateRoot({ repo: join(base, "repo") });
});
afterEach(async () => {
  process.env.FLAREPLAN_HOME = saved;
  await rm(base, { recursive: true, force: true });
});

describe("initProject", () => {
  it("keeps an existing .gitattributes of any size: it only has to exist", async () => {
    await mkdir(root.root, { recursive: true });
    const own = `# ${"x".repeat(5000)}\nledger/events.jsonl merge=union\n`;
    await writeFile(join(root.root, ".gitattributes"), own);
    await initProject(root, {});
    expect(await readFile(join(root.root, ".gitattributes"), "utf8")).toBe(own);
  });

  it("two inits racing with different --project values: one creates flareplan.yaml, the other is refused", async () => {
    const results = await Promise.allSettled([initProject(root, { project: "alpha" }), initProject(root, { project: "beta" })]);
    const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const lost = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
    expect(won).toHaveLength(1);
    expect(lost).toEqual([expect.objectContaining({ code: "E_VALIDATION" })]);
    expect(await readFile(join(root.root, "flareplan.yaml"), "utf8")).toContain(`project: ${won[0]!.project}\n`);
  });
});
