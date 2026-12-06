import { link, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileExclusive } from "../../src/core/paths.ts";

// Its own file: the mock of node:fs/promises applies to every module the test file loads.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, link: vi.fn(real.link) };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fp-exclusive-"));
});
afterEach(async () => {
  // Back to the real link, with no queued failure left for the next test.
  vi.mocked(link).mockReset();
  await rm(dir, { recursive: true, force: true });
});

describe("createFileExclusive on a volume without hard links (exFAT, some network mounts)", () => {
  it.each(["EPERM", "ENOTSUP"])("writes the file in place when link fails with %s, and still never replaces one", async (code) => {
    const noLinks = Object.assign(new Error(code), { code });
    vi.mocked(link).mockRejectedValueOnce(noLinks).mockRejectedValueOnce(noLinks);
    const path = join(dir, "flareplan.yaml");
    expect(await createFileExclusive(path, "project: a\n")).toBe(true);
    expect(await createFileExclusive(path, "project: b\n")).toBe(false);
    expect(await readFile(path, "utf8")).toBe("project: a\n");
    // No temp file is left beside it.
    expect(await readdir(dir)).toEqual(["flareplan.yaml"]);
  });

  it("still fails loudly on any other link error", async () => {
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    await expect(createFileExclusive(join(dir, "flareplan.yaml"), "project: a\n")).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(dir)).toEqual([]);
  });
});
