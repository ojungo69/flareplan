import { mkdir, mkdtemp, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { initProject } from "../../src/protocol/init.ts";

vi.mock(import("node:fs/promises"), async (original) => {
  const fs = await original();
  return { ...fs, unlink: vi.fn(fs.unlink) };
});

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
  vi.mocked(unlink).mockReset();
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

  it.skipIf(process.platform === "win32")("initializes shared and private input directories with their respective modes", async () => {
    const sharedMode = 0o777 & ~process.umask();
    await initProject(root, {});
    expect((await stat(root.inputs)).mode & 0o777).toBe(sharedMode);

    const privateRoot = await resolveStateRoot({ repo: root.repo, stateDir: join(root.home, "private") });
    await initProject(privateRoot, {});
    expect((await stat(privateRoot.inputs)).mode & 0o777).toBe(0o700 & ~process.umask());
  });

  it.each(["/", "\\"])("a parallel init waits until the settings file is fully published with %s paths", async (separator) => {
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const published = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    // Hold the writer after link() and before removing the temporary name.
    vi.mocked(unlink).mockImplementation(async (file) => {
      const pathname = String(file).replaceAll(/[\\/]/g, separator);
      const filename = win32.basename(pathname);
      if (filename.startsWith(".flareplan.yaml.") && filename.endsWith(".tmp")) {
        published.resolve();
        await release.promise;
      }
      return fs.unlink(file);
    });
    const first = initProject(root, { project: "alpha" });
    expect(await Promise.race([first.then(() => "finished"), published.promise.then(() => "publishing")])).toBe("publishing");
    const second = initProject(root, { project: "alpha" });
    const results = Promise.allSettled([first, second]);
    try {
      await Promise.race([second.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 100))]);
    } finally {
      release.resolve();
    }
    expect(await results).toEqual([
      { status: "fulfilled", value: { created: true, project: "alpha" } },
      { status: "fulfilled", value: { created: false, project: "alpha" } },
    ]);
  });
});
