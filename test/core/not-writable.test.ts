import { chmod, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exitCodeFor } from "../../src/core/errors.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { BOOKING_KV, sandbox, type Sandbox } from "../cli/helpers.ts";

// Decision 4 (docs/superpowers/specs/2026-12-10-decisions.md): a lock FlarePlan cannot create because the directory is
// not writable is E_NOT_WRITABLE with exit 2, on read and write paths alike; a lock another process holds stays E_LOCKED.
const asRoot = process.getuid?.() === 0; // Root can still create the lock, so the read-only cases cannot be shown.

/** Sets every directory under `dir` (and `dir` itself) to `mode`; files keep theirs. */
async function chmodDirs(dir: string, mode: number): Promise<void> {
  await chmod(dir, mode);
  for (const name of await readdir(dir)) {
    const p = join(dir, name);
    if ((await stat(p)).isDirectory()) await chmodDirs(p, mode);
  }
}

describe.skipIf(asRoot)("an unwritable state root", () => {
  let sb: Sandbox;
  let flareplanDir: string;
  beforeEach(async () => {
    sb = await sandbox(BOOKING_KV);
    expect((await sb.run(["init", "--json"])).exit).toBe(0);
    flareplanDir = join(sb.repo, ".flareplan");
  });
  afterEach(async () => {
    await chmodDirs(flareplanDir, 0o755).catch(() => {});
    await sb.cleanup();
  });

  it("exits 2 with E_NOT_WRITABLE for a check, without creating the lock", async () => {
    await chmod(join(flareplanDir, "ledger"), 0o555);
    const { exit, env } = await sb.run(["check", "--json"]);
    expect(exit).toBe(2);
    expect(env?.state).toBe("blocked_on_human");
    expect(env?.errors[0]).toMatchObject({
      code: "E_NOT_WRITABLE",
      path: "ledger/.lock",
      got: "not_writable",
      fix: { actor: "user", blocking: ["ledger/.lock"], why: { template: "state_not_writable" }, done_when: expect.stringContaining("can create the lock") },
    });
    expect(await readdir(join(flareplanDir, "ledger"))).not.toContain(".lock");
  });

  it("exits 2 with E_NOT_WRITABLE for a write, not an internal error", async () => {
    await chmodDirs(flareplanDir, 0o555);
    const { exit, env } = await sb.run(["start", "Two customers must never both get the same booking slot", "--json"]);
    expect(exit).toBe(2);
    expect(env?.errors.map((e) => e.code)).toEqual(["E_NOT_WRITABLE"]);
  });

  it("verify and write on the ledger both reject with E_NOT_WRITABLE", async () => {
    const root = await resolveStateRoot({ repo: sb.repo });
    const ledger = await openLedger(root);
    await chmod(root.ledger, 0o555);
    await expect(ledger.verify()).rejects.toMatchObject({ code: "E_NOT_WRITABLE", info: { path: "ledger/.lock" } });
    await expect(acquireLock(join(root.ledger, ".lock"), 50, "ledger/.lock")).rejects.toMatchObject({ code: "E_NOT_WRITABLE" });
  });

  it("is E_NOT_WRITABLE, not an internal error, when a dead process's lock cannot be taken over", async () => {
    const root = await resolveStateRoot({ repo: sb.repo });
    const lock = join(root.ledger, ".lock");
    // A lock left by a process that no longer runs: acquireLock tries to take it over, which needs a guard file.
    await writeFile(lock, JSON.stringify({ pid: 2147483646, host: hostname(), at: "2026-01-01T00:00:00.000Z", nonce: "stale" }));
    await chmod(root.ledger, 0o555);
    await expect(acquireLock(lock, 200, "ledger/.lock")).rejects.toMatchObject({ code: "E_NOT_WRITABLE", info: { path: "ledger/.lock" } });
  });

  it("is E_NOT_WRITABLE when the takeover's own stale guard cannot be removed", async () => {
    const root = await resolveStateRoot({ repo: sb.repo });
    const lock = join(root.ledger, ".lock");
    await writeFile(lock, JSON.stringify({ pid: 2147483646, host: hostname(), at: "2026-01-01T00:00:00.000Z", nonce: "stale" }));
    // A guard left by a takeover that crashed, older than the 10 s after which a waiter removes it.
    await writeFile(`${lock}.takeover`, "2147483646");
    const old = new Date(Date.now() - 3_600_000);
    await utimes(`${lock}.takeover`, old, old);
    await chmod(root.ledger, 0o555);
    await expect(acquireLock(lock, 200, "ledger/.lock")).rejects.toMatchObject({ code: "E_NOT_WRITABLE" });
  });
});

describe("exit codes of the lock errors", () => {
  it("gives exit 2 to E_NOT_WRITABLE and keeps exit 3 for E_LOCKED", () => {
    expect(exitCodeFor("E_NOT_WRITABLE")).toBe(2);
    expect(exitCodeFor("E_LOCKED")).toBe(3);
  });
});
