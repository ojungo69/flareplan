import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, unlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { FlareplanError } from "./errors.ts";
import { readFileCapped } from "./paths.ts";

// One writer at a time for the ledger and for files under $FLAREPLAN_HOME (registry.json).
const LOCK_STALE_MS = 60_000;
const TAKEOVER_STALE_MS = 10_000;

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// Lock files are tiny; the cap and regular-file check keep a device or FIFO from hanging a writer.
async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFileCapped(path, 64 * 1024);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
}

async function createExclusive(path: string, content: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  } catch (e) {
    if (errno(e) === "EEXIST") return false;
    throw e;
  }
  try {
    await fh.writeFile(content, "utf8");
  } finally {
    await fh.close();
  }
  return true;
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errno(e) === "EPERM";
  }
}

async function lockIsStale(path: string, raw: string): Promise<boolean> {
  const info = parseJsonObject(raw) ?? {};
  // A live owner keeps its lock however old it is: a suspended writer (SIGSTOP, sleep) must not lose it mid-write.
  if ("pid" in info) return !pidAlive(info.pid);
  const at = typeof info.at === "string" ? Date.parse(info.at) : Number.NaN;
  // A lock with no readable timestamp (e.g. a crash right after create) ages by its mtime.
  const since = Number.isNaN(at) ? await lstat(path).then((s) => s.mtimeMs, () => Date.now()) : at;
  return Date.now() - since > LOCK_STALE_MS;
}

// Takeovers are serialized by a guard file, so two waiters cannot both delete the same stale lock
// and then one of them delete the other's fresh lock.
async function takeOver(lockPath: string, staleRaw: string): Promise<boolean> {
  const guard = `${lockPath}.takeover`;
  if (!(await createExclusive(guard, String(process.pid)))) {
    const st = await lstat(guard).catch(() => null);
    if (st && Date.now() - st.mtimeMs > TAKEOVER_STALE_MS) await unlink(guard).catch(() => {});
    return false;
  }
  try {
    if ((await readOrNull(lockPath)) !== staleRaw) return false;
    await unlink(lockPath);
    return true;
  } catch (e) {
    if (errno(e) === "ENOENT") return false;
    throw e;
  } finally {
    await unlink(guard).catch(() => {});
  }
}

/** O_EXCL lock with guarded takeover of a stale lock (dead pid, or no readable pid and older than 60 s). `label` names it in E_LOCKED. */
export async function acquireLock(lockPath: string, waitMs: number, label: string): Promise<() => Promise<void>> {
  const mine = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), nonce: randomUUID() });
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (await createExclusive(lockPath, mine)) {
      return async () => {
        // Only remove our own lock: after 60 s another writer may have taken it over.
        if ((await readOrNull(lockPath)) === mine) await unlink(lockPath).catch(() => {});
      };
    }
    const held = await readOrNull(lockPath);
    if (held !== null && (await lockIsStale(lockPath, held)) && (await takeOver(lockPath, held))) continue;
    if (Date.now() >= deadline) {
      throw new FlareplanError("E_LOCKED", { path: label, expected: `${label} to be released`, got: held ?? "unknown" });
    }
    await sleep(20);
  }
}
