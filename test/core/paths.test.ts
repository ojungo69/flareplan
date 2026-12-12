import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/canonical.ts";
import { EXIT, exitCodeFor, FlareplanError } from "../../src/core/errors.ts";
import {
  appendFileSafe,
  flareplanHome,
  readFileCapped,
  resolveStateRoot,
  safePath,
  writeFileAtomic,
} from "../../src/core/paths.ts";

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return e instanceof FlareplanError ? e.code : `not a FlareplanError: ${String(e)}`;
  }
  return undefined;
}

let base: string;
let repo: string;
let home: string;
let outside: string;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  // realpath: on macOS the temp dir lives behind the /var -> /private/var symlink.
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-paths-")));
  repo = join(base, "repo");
  home = join(base, "home");
  outside = join(base, "outside");
  await mkdir(repo);
  await mkdir(outside);
  process.env.FLAREPLAN_HOME = home;
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

describe("flareplanHome", () => {
  it("uses FLAREPLAN_HOME, else ~/.flareplan", () => {
    expect(flareplanHome()).toBe(home);
    delete process.env.FLAREPLAN_HOME;
    expect(flareplanHome()).toBe(join(homedir(), ".flareplan"));
  });
});

describe("resolveStateRoot", () => {
  it("accepts the state root inside the repo and creates a 0700 private dir", async () => {
    const r = await resolveStateRoot({ repo });
    expect(r.repo).toBe(repo);
    expect(r.root).toBe(join(repo, ".flareplan"));
    expect(r.ledger).toBe(join(repo, ".flareplan", "ledger"));
    expect(r.inputs).toBe(join(repo, ".flareplan", "inputs"));
    expect(r.adr).toBe(join(repo, ".flareplan", "adr"));
    expect(r.home).toBe(home);
    expect(r.privateDir).toBe(join(home, "state", sha256Hex(repo).slice(0, 16)));
    expect((await stat(r.privateDir)).mode & 0o777).toBe(0o700);
    // Resolving never creates the repo's state root.
    expect(existsSync(r.root)).toBe(false);
  });

  it("accepts --state-dir under the FlarePlan home", async () => {
    const r = await resolveStateRoot({ repo, stateDir: join(home, "dogfood", "x") });
    expect(r.root).toBe(join(home, "dogfood", "x"));
  });

  it("rejects --state-dir elsewhere with E_STATE_ROOT and creates nothing there", async () => {
    const elsewhere = join(base, "elsewhere");
    expect(await codeOf(resolveStateRoot({ repo, stateDir: elsewhere }))).toBe("E_STATE_ROOT");
    expect(existsSync(elsewhere)).toBe(false);
  });

  it("states where a state root may be without naming the checkout's or the home's absolute path", async () => {
    const e = await resolveStateRoot({ repo, stateDir: join(base, "elsewhere") }).catch((x: unknown) => x);
    const expected = String((e as { info?: { expected?: unknown } }).info?.expected ?? (e as { expected?: unknown }).expected);
    expect(expected).toContain("FLAREPLAN_HOME");
    expect(expected).not.toContain(base);
  });

  it("rejects a repo .flareplan that is a symlink, wherever it points", async () => {
    await symlink(outside, join(repo, ".flareplan"));
    expect(await codeOf(resolveStateRoot({ repo }))).toBe("E_SYMLINK");
    // Even a link into the FlarePlan home is refused: a planted link must not choose where FlarePlan writes.
    await rm(join(repo, ".flareplan"));
    const inHome = join(process.env.FLAREPLAN_HOME!, "linked-state");
    await mkdir(inHome, { recursive: true });
    await symlink(inHome, join(repo, ".flareplan"));
    expect(await codeOf(resolveStateRoot({ repo }))).toBe("E_SYMLINK");
  });

  it("rejects a dangling .flareplan symlink", async () => {
    await symlink(join(base, "nowhere"), join(repo, ".flareplan"));
    expect(await codeOf(resolveStateRoot({ repo }))).toBe("E_SYMLINK");
  });

  it("reports a missing repo as E_NOT_FOUND", async () => {
    expect(await codeOf(resolveStateRoot({ repo: join(base, "missing") }))).toBe("E_NOT_FOUND");
  });
});

describe("safePath", () => {
  it("returns the joined path for components that do not exist yet", async () => {
    const root = join(repo, ".flareplan");
    expect(await safePath(root, "ledger/decisions/DEC-a-1234.json")).toBe(join(root, "ledger", "decisions", "DEC-a-1234.json"));
  });

  it("throws E_SYMLINK when a component is a symlink", async () => {
    const root = join(repo, ".flareplan");
    await mkdir(join(root, "ledger"), { recursive: true });
    await symlink(outside, join(root, "ledger", "decisions"));
    expect(await codeOf(safePath(root, "ledger/decisions/DEC-a-1234.json"))).toBe("E_SYMLINK");
  });

  it("throws E_SYMLINK when an intermediate component is a file", async () => {
    const root = join(repo, ".flareplan");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "ledger"), "x");
    expect(await codeOf(safePath(root, "ledger/x.json"))).toBe("E_SYMLINK");
  });

  const withPlatform = async (platform: NodeJS.Platform, fn: () => Promise<void>): Promise<void> => {
    const desc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    try {
      await fn();
    } finally {
      if (desc) Object.defineProperty(process, "platform", desc);
    }
  };

  it("preserves literal backslashes in valid relative paths on POSIX and splits them on win32", async () => {
    const root = join(repo, ".flareplan");
    await withPlatform("linux", async () => {
      expect(await safePath(root, "src\\index.ts")).toBe(join(root, "src\\index.ts"));
    });
    await withPlatform("win32", async () => {
      expect(await safePath(root, "src\\index.ts")).toBe(join(root, "src", "index.ts"));
    });
  });

  it("throws E_SYMLINK on win32 when an intermediate component is a symlink referenced via backslashes", async () => {
    const root = join(repo, ".flareplan");
    await mkdir(join(root, "ledger"), { recursive: true });
    await symlink(outside, join(root, "ledger", "decisions"));
    await withPlatform("win32", async () => {
      expect(await codeOf(safePath(root, "ledger\\decisions\\DEC-a-1234.json"))).toBe("E_SYMLINK");
    });
  });

  it.each([
    ["../x"],
    ["a/../../x"],
    ["/etc/passwd"],
    ["a\0b"],
    ["..\\x"],
    ["..\\..\\outside.json"],
    ["a\\..\\..\\x"],
    ["a/..\\../x"],
    ["\\unc\\path"],
    ["C:\\temp\\x"],
  ])("throws E_OUT_OF_ROOT for %j", async (rel) => {
    expect(await codeOf(safePath(join(repo, ".flareplan"), rel))).toBe("E_OUT_OF_ROOT");
  });
});

describe("writeFileAtomic", () => {
  it("writes the content with the mode and leaves no temp file", async () => {
    const file = join(outside, "a.json");
    await writeFileAtomic(file, "hello\n", 0o600);
    expect(await readFile(file, "utf8")).toBe("hello\n");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    await writeFileAtomic(file, "again\n");
    expect(await readFile(file, "utf8")).toBe("again\n");
    expect(await readdir(outside)).toEqual(["a.json"]);
  });

  it("refuses a symlinked final path and leaves the target untouched", async () => {
    const target = join(outside, "target.txt");
    await writeFile(target, "original");
    const link = join(repo, "x.json");
    await symlink(target, link);
    expect(await codeOf(writeFileAtomic(link, "evil"))).toBe("E_SYMLINK");
    expect(await readFile(target, "utf8")).toBe("original");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readdir(repo)).toEqual(["x.json"]);
  });
});

describe("appendFileSafe", () => {
  it("tightens a file an earlier version created loose when it appends with a private mode, and only then", async () => {
    const loose = join(outside, "loose.jsonl");
    await writeFile(loose, "");
    await chmod(loose, 0o644);
    await appendFileSafe(loose, '{"a":1}', 0o600);
    expect((await stat(loose)).mode & 0o777).toBe(0o600);
    // Outside a private root (the default mode) a file keeps whatever mode it has, such as a checkout's 0664.
    const shared = join(outside, "shared.jsonl");
    await writeFile(shared, "");
    await chmod(shared, 0o664);
    await appendFileSafe(shared, '{"a":1}');
    expect((await stat(shared)).mode & 0o777).toBe(0o664);
  });

  it("appends one line per call", async () => {
    const file = join(outside, "events.jsonl");
    await appendFileSafe(file, '{"a":1}');
    await appendFileSafe(file, '{"a":2}\n');
    expect(await readFile(file, "utf8")).toBe('{"a":1}\n{"a":2}\n');
  });

  it("refuses a symlinked path", async () => {
    const target = join(outside, "target.txt");
    await writeFile(target, "original");
    await symlink(target, join(repo, "events.jsonl"));
    expect(await codeOf(appendFileSafe(join(repo, "events.jsonl"), "x"))).toBe("E_SYMLINK");
    expect(await readFile(target, "utf8")).toBe("original");
  });
});

describe("readFileCapped", () => {
  it("reads a file within the cap", async () => {
    await writeFile(join(outside, "ok.txt"), "二重予約");
    expect(await readFileCapped(join(outside, "ok.txt"), 100)).toBe("二重予約");
  });

  it("throws E_VALIDATION too_large over the cap", async () => {
    await writeFile(join(outside, "big.txt"), "x".repeat(101));
    const err = await readFileCapped(join(outside, "big.txt"), 100).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlareplanError);
    expect((err as FlareplanError).info).toMatchObject({ code: "E_VALIDATION", got: "too_large" });
  });

  it("reads a file of exactly the cap", async () => {
    await writeFile(join(outside, "edge.txt"), "x".repeat(100));
    expect(await readFileCapped(join(outside, "edge.txt"), 100)).toBe("x".repeat(100));
  });

  it("refuses a final-component symlink (O_NOFOLLOW) as E_SYMLINK", async () => {
    await writeFile(join(outside, "target.txt"), "secret");
    await symlink(join(outside, "target.txt"), join(outside, "link.txt"));
    expect(await codeOf(readFileCapped(join(outside, "link.txt"), 100))).toBe("E_SYMLINK");
  });

  it("reports a missing file as E_NOT_FOUND", async () => {
    expect(await codeOf(readFileCapped(join(outside, "missing.txt"), 100))).toBe("E_NOT_FOUND");
  });

  it("refuses a FIFO instead of blocking on it", async () => {
    const fifo = join(outside, "wrangler.jsonc");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    expect(await codeOf(readFileCapped(fifo, 100))).toBe("E_SYMLINK");
  });
});

describe("exit codes", () => {
  it("maps error codes to exit codes", () => {
    expect(EXIT).toEqual({ complete: 0, fail: 1, usage: 2, conflict: 3, needs: 4, internal: 5 });
    expect(exitCodeFor("E_REVISION_CONFLICT")).toBe(3);
    expect(exitCodeFor("E_LOCKED")).toBe(3);
    expect(exitCodeFor("E_INTERNAL")).toBe(5);
    expect(exitCodeFor("E_VALIDATION")).toBe(2);
    expect(exitCodeFor("E_DERIVED_FIELD")).toBe(2);
  });
});
