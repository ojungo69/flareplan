import { link, realpath, open, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileExclusive, readFileCapped, resolveStateRoot } from "../../src/core/paths.ts";

// Its own file: the mock of node:fs/promises applies to every module the test file loads.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return { ...real, link: vi.fn(real.link), realpath: vi.fn(real.realpath), open: vi.fn(real.open) };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fp-exclusive-"));
});
afterEach(async () => {
  // Back to the real link, with no queued failure left for the next test.
  vi.mocked(link).mockReset();
  vi.mocked(realpath).mockReset();
  vi.unstubAllEnvs();
  vi.mocked(open).mockReset();
  await rm(dir, { recursive: true, force: true });
});

// Reproduce a second initializer creating a real directory after the first lookup returned ENOENT.
async function createOnMiss(target: string): Promise<void> {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(realpath).mockImplementation(async (...args) => {
    try {
      return await real.realpath(...args);
    } catch (error) {
      if (args[0] === target && (error as NodeJS.ErrnoException).code === "ENOENT") await real.mkdir(target, { recursive: true, mode: 0o700 });
      throw error;
    }
  });
}

it.each(["home", "nested/home"])("initializes the shared %s while another initializer may create the same directory", async (location) => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const home = join(dir, location);
  vi.stubEnv("FLAREPLAN_HOME", home);
  await createOnMiss(home);
  const root = await resolveStateRoot({ repo: dir });
  expect(root.home).toBe(await real.realpath(home));
  expect((await real.stat(root.privateDir)).isDirectory()).toBe(true);
});

it("retains the dangling-link refusal for a user-selected home with a missing parent target", async () => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const missing = join(dir, "missing");
  const parent = join(dir, "linked-parent");
  await real.symlink(missing, parent, "dir");
  vi.stubEnv("FLAREPLAN_HOME", join(parent, "home"));
  await expect(resolveStateRoot({ repo: dir })).rejects.toMatchObject({ code: "E_SYMLINK" });
  await expect(real.lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps refusing a project-controlled state path that appears during validation", async () => {
  const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  const home = join(dir, "home");
  vi.stubEnv("FLAREPLAN_HOME", home);
  await createOnMiss(join(await real.realpath(dir), ".flareplan"));
  await expect(resolveStateRoot({ repo: dir })).rejects.toMatchObject({ code: "E_SYMLINK" });
  await expect(real.lstat(home)).rejects.toMatchObject({ code: "ENOENT" });
});

describe("createFileExclusive on a volume without hard links (exFAT, some network mounts)", () => {
  it.each(["EPERM", "ENOTSUP"])("refuses to publish incomplete content when link fails with %s", async (code) => {
    const noLinks = Object.assign(new Error(code), { code });
    vi.mocked(link).mockRejectedValueOnce(noLinks);
    const path = join(dir, "flareplan.yaml");
    await expect(createFileExclusive(path, "project: a\n")).rejects.toMatchObject({ code: "E_NOT_ALLOWED" });
    expect(await readdir(dir)).toEqual([]);
  });

  it.each(["writeFile", "sync", "close"] as const)("cleans up its temporary name if %s fails", async (method) => {
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const fh = await real.open(...args);
      const close = fh.close.bind(fh);
      vi.spyOn(fh, method).mockImplementationOnce(async () => {
        if (method === "close") await close();
        throw Object.assign(new Error("EIO"), { code: "EIO" });
      });
      return fh;
    });
    await expect(createFileExclusive(join(dir, "flareplan.yaml"), "project: a\n")).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(dir)).toEqual([]);
  });

  it("leaves an existing destination in place when links are unavailable", async () => {
    const path = join(dir, "flareplan.yaml");
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    await real.writeFile(path, "project: old\n");
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" }));
    expect(await createFileExclusive(path, "project: new\n")).toBe(false);
    expect(await readFile(path, "utf8")).toBe("project: old\n");
    expect(await readdir(dir)).toEqual(["flareplan.yaml"]);
  });

  it("leaves a temporary name that the exclusive open did not create", async () => {
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(open).mockImplementationOnce(async (path, ...args) => {
      await real.writeFile(path, "another owner");
      return real.open(path, ...args);
    });
    await expect(createFileExclusive(join(dir, "flareplan.yaml"), "project: a\n")).rejects.toMatchObject({ code: "EEXIST" });
    const [name] = await readdir(dir);
    expect(await readFile(join(dir, name!), "utf8")).toBe("another owner");
  });

  it("reads a small file without allocating its whole size limit", async () => {
    const path = join(dir, "small");
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    await real.writeFile(path, "tiny");
    const alloc = vi.spyOn(Buffer, "alloc");
    try {
      expect(await readFileCapped(path, 16 * 1024 * 1024)).toBe("tiny");
      expect(alloc.mock.calls.some(([n]) => n > 64 * 1024)).toBe(false);
    } finally {
      alloc.mockRestore();
    }
  });

  it("enforces the cap on data added after the initial size check", async () => {
    const path = join(dir, "growing");
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    await real.writeFile(path, "tiny");
    vi.mocked(open).mockImplementationOnce(async (...args) => {
      const fh = await real.open(...args);
      const stat = fh.stat.bind(fh);
      vi.spyOn(fh, "stat").mockImplementationOnce(async () => {
        const st = await stat();
        await real.appendFile(path, "more");
        return st as never;
      });
      return fh;
    });
    await expect(readFileCapped(path, 5)).rejects.toMatchObject({ info: { got: "too_large" } });
  });

  it("still fails loudly on any other link error", async () => {
    vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("EIO"), { code: "EIO" }));
    await expect(createFileExclusive(join(dir, "flareplan.yaml"), "project: a\n")).rejects.toMatchObject({ code: "EIO" });
    expect(await readdir(dir)).toEqual([]);
  });
});
