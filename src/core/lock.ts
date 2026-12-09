import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readlink, realpath, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { isAbsolute, relative, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeAction } from "./actions.ts";
import { FlareplanError } from "./errors.ts";
import { flareplanHome, readOrNull } from "./paths.ts";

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
const MAX_LOCK_BYTES = 64 * 1024;
const readLock = (path: string) => readOrNull(path, MAX_LOCK_BYTES);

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

function validPid(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
}

function pidAlive(pid: unknown): boolean {
  if (!validPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errno(e) === "EPERM";
  }
}

function lockTime(info: Record<string, unknown> | null): number {
  return typeof info?.at === "string" ? Date.parse(info.at) : Number.NaN;
}

let pidNsPromise: Promise<string | null> | null = null;
function currentPidNs(): Promise<string | null> {
  return (pidNsPromise ??= readlink("/proc/self/ns/pid").catch(() => null));
}

async function lockIsStale(path: string, info: Record<string, unknown> | null): Promise<boolean> {
  // A live owner keeps its lock however old it is: a suspended writer (SIGSTOP, sleep) must not lose it mid-write.
  // Refuse automatic PID takeover when the lock was created on another host or in another PID namespace.
  if (info && "pid" in info) {
    if (typeof info.host === "string" && info.host !== hostname()) return false;
    if (typeof info.pidns === "string" && info.pidns !== (await currentPidNs())) return false;
    return !pidAlive(info.pid);
  }
  const at = lockTime(info);
  // A lock with no readable timestamp (e.g. a crash right after create) ages by its mtime.
  const since = Number.isNaN(at) ? await lstat(path).then((s) => s.mtimeMs, () => Date.now()) : at;
  return Date.now() - since > LOCK_STALE_MS;
}

/** Where a lock lives, as an error names it: relative to FLAREPLAN_HOME or to the state root, never absolute. */
async function lockPlace(lockPath: string, label: string): Promise<{ path: string; scope: "state root" | "FLAREPLAN_HOME"; place: string }> {
  // Home locks may live in a repository's private subdirectory. The ledger always uses its state-root label.
  const home = flareplanHome();
  const homeRel = (dir: string) => {
    const rel = relative(dir, lockPath);
    return rel !== "" && !isAbsolute(rel) && !rel.split(sep).includes("..") ? rel : null;
  };
  const underHome = label === "ledger/.lock" ? null : homeRel(home) ?? homeRel(await realpath(home).catch(() => home));
  const path = underHome ?? label;
  const scope = underHome === null ? "state root" : "FLAREPLAN_HOME";
  return { path, scope, place: `${path} relative to the ${scope}` };
}

/** The lock cannot be created because its directory is not writable (read-only file system, or no permission). */
async function notWritableError(lockPath: string, label: string): Promise<FlareplanError> {
  const { path, scope, place } = await lockPlace(lockPath, label);
  return new FlareplanError("E_NOT_WRITABLE", {
    path,
    expected: `a writable directory for the lock at ${place}`,
    got: "not_writable",
    fix: makeAction(`not-writable:${path}`, {
      kind: "ask_user",
      actor: "user",
      blocking: [path], // A person decides where FlarePlan may write; an agent does not change permissions.
      template: "state_not_writable",
      params: { path, scope },
      argv: [], // Manual: make the directory writable, or run FlarePlan with a state directory it can write.
      options: [
        scope === "state root"
          ? "Run FlarePlan in a writable checkout (or point --state-dir at a writable state root), or have the directory's owner restore write permission, then retry."
          : "Set FLAREPLAN_HOME to a writable directory, or have its owner restore write permission, then retry.",
      ],
      doneWhen: `the original command can create the lock at ${place}`,
    }),
  });
}

async function lockedError(lockPath: string, label: string, info: Record<string, unknown> | null): Promise<FlareplanError> {
  const { path, scope, place } = await lockPlace(lockPath, label);
  const pid = validPid(info?.pid) ? info.pid : "unknown";
  const at = lockTime(info);
  const since = Number.isNaN(at) ? "unknown" : new Date(at).toISOString();
  const otherHost = typeof info?.host === "string" && info.host.length > 0 && info.host !== hostname();
  const otherPidNs = typeof info?.pidns === "string" && info.pidns.length > 0 && info.pidns !== (await currentPidNs());
  const ownerScope = otherHost && otherPidNs ? "other_host_and_pidns" : otherHost ? "other_host" : otherPidNs ? "other_pidns" : "local";
  const ownerDesc = otherHost && otherPidNs
    ? "another host and PID namespace"
    : otherHost
      ? "another host"
      : "another PID namespace";
  const ownerTarget = otherHost && otherPidNs
    ? "the owning host and PID namespace recorded in the lock file"
    : otherHost
      ? "the owning host recorded in the lock file"
      : "the owning PID namespace recorded in the lock file";
  const got = otherHost || otherPidNs ? `recorded PID ${pid} on ${ownerDesc}, since ${since}` : `recorded PID ${pid}, since ${since}`;
  const recovery = pid === "unknown"
    ? `Wait at least 60 seconds and retry. If ${place} persists and you confirm that no FlarePlan process is using that lock, delete it and retry.`
    : otherHost || otherPidNs
      ? `Do not judge PID ${pid} locally because this lock belongs to ${ownerDesc}. On ${ownerTarget}, confirm that no FlarePlan process with PID ${pid} is running; only then, if ${place} still holds the same lock, delete that file and retry. Otherwise, wait for the lock to be released and retry.`
      : `If no FlarePlan process with PID ${pid} is running and ${place} still contains the same lock, delete that file and retry. Otherwise, wait for the lock to be released and retry.`;
  return new FlareplanError("E_LOCKED", {
    path,
    expected: "the lock to be released",
    got,
    fix: makeAction(`lock:${path}`, {
      kind: "resolve_conflict",
      actor: "user",
      blocking: [path],
      template: "lock_held",
      params: { path, scope, pid, since, owner_scope: ownerScope },
      argv: [], // Manual recovery. There is no FlarePlan command that deletes a live-PID lock.
      options: [recovery],
      doneWhen: `the original command can acquire the lock at ${place}`,
    }),
  });
}

// Takeovers are serialized by a guard file, so two waiters cannot both delete the same stale lock
// and then one of them delete the other's fresh lock.
async function takeOver(lockPath: string, staleRaw: string): Promise<boolean> {
  const guard = `${lockPath}.takeover`;
  if (!(await createExclusive(guard, String(process.pid)))) {
    const st = await lstat(guard).catch(() => null);
    if (st && Date.now() - st.mtimeMs > TAKEOVER_STALE_MS) {
      await unlink(guard).catch((e: unknown) => {
        // Gone already is fine; an unwritable directory is not, and acquireLock reports it as E_NOT_WRITABLE.
        const code = errno(e);
        if (code === "EROFS" || code === "EACCES" || code === "EPERM") throw e;
      });
    }
    return false;
  }
  try {
    if ((await readLock(lockPath)) !== staleRaw) return false;
    await unlink(lockPath);
    return true;
  } catch (e) {
    if (errno(e) === "ENOENT") return false;
    throw e;
  } finally {
    await unlink(guard).catch(() => {});
  }
}

/** O_EXCL lock with guarded takeover (dead PID, or no PID and older than 60 s). `label` is the relative fallback for E_LOCKED. */
export async function acquireLock(lockPath: string, waitMs: number, label: string): Promise<() => Promise<void>> {
  const pidns = await currentPidNs();
  const mine = JSON.stringify({ pid: process.pid, host: hostname(), ...(pidns ? { pidns } : {}), at: new Date().toISOString(), nonce: randomUUID() });
  const deadline = Date.now() + waitMs;
  for (;;) {
    let created: boolean;
    try {
      created = await createExclusive(lockPath, mine);
    } catch (e) {
      const code = errno(e);
      if (code === "EROFS" || code === "EACCES" || code === "EPERM") throw await notWritableError(lockPath, label);
      throw e;
    }
    if (created) {
      return async () => {
        // Only remove our own lock.
        if ((await readLock(lockPath)) === mine) await unlink(lockPath).catch(() => {});
      };
    }
    const held = await readLock(lockPath);
    const info = held === null ? null : parseJsonObject(held);
    let took = false;
    try {
      took = held !== null && (await lockIsStale(lockPath, info)) && (await takeOver(lockPath, held));
    } catch (e) {
      // The takeover writes a guard file and removes the stale lock: in an unwritable directory both fail.
      const code = errno(e);
      if (code === "EROFS" || code === "EACCES" || code === "EPERM") throw await notWritableError(lockPath, label);
      throw e;
    }
    if (took) continue;
    if (Date.now() >= deadline) {
      throw await lockedError(lockPath, label, info);
    }
    await sleep(20);
  }
}
