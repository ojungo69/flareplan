import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";

// C11 of the decision 21 review: the parser child runs with PATH only, so its own home directory is not its parent's.
// A binding name that holds the parent's home must still not be read there.
vi.setConfig({ testTimeout: 300_000 });

let base: string;
const saved = process.env.HOME;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-child-home-")));
});
afterEach(async () => {
  if (saved === undefined) delete process.env.HOME;
  else process.env.HOME = saved;
  await rm(base, { recursive: true, force: true });
});

it("a binding name that holds a home outside /Users and /home is not read in the parser child", async () => {
  // Not a standard home: only the home directory itself tells that it is one.
  const home = join(base, "profiles", "alice");
  const repo = join(base, "repo");
  process.env.HOME = home;
  const files = {
    "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }),
    "src/index.ts": `export default { async fetch(r: Request, env: any) { return new Response(String(env["${home}/KV"])); } };\n`,
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), text);
  }
  const snap = await buildCodeSnapshot(repo, ProjectSettings.parse({ project: "child-home" }), "2026-12-11T09:00:00.000Z");
  expect(JSON.stringify(snap.facts)).not.toContain(home);
  expect(snap.scope.not_examined).toContainEqual({ item: "src/index.ts:1: home-path binding name omitted", reason: "outside_root" });
});
