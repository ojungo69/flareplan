import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, link, lstat, mkdir, open, readdir, readlink, realpath, rename, rm, unlink } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { makeAction } from "./actions.ts";
import { sha256Hex } from "./canonical.ts";
import { FlareplanError } from "./errors.ts";
import { assertPinnedRepo, currentRepoPin, repoChanged, storedPath } from "./pinned-repo.ts";

const secretsName = (name: string) => /^\.(?:dev\.vars(?:\..*)?|env)/.test(name.normalize("NFKC").toLowerCase());
/**
 * Never read .dev.vars* or .env* as registered tests or agent JSON, including Windows paths and case-insensitive
 * aliases. A backslash is a separator on Windows and part of the name on POSIX, so both readings are checked.
 */
export const isSecretsFile = (path: string): boolean =>
  secretsName(posix.basename(posix.normalize(path.replaceAll("\\", "/")))) || secretsName(posix.basename(posix.normalize(path)));

export { containsHomePath, holdsHomePath, resolveConfigPath, showsHomePath } from "./home-path.ts";

export interface StateRoot {
  readOnly?: boolean;
  repo: string;
  root: string;
  ledger: string;
  inputs: string;
  adr: string;
  privateDir: string;
  home: string;
}

/** A state root inside FLAREPLAN_HOME follows the home's modes (spec §6.1): 0700 directories, 0600 files. */
export const isPrivateRoot = (root: StateRoot): boolean => storedPath(root.root).startsWith(root.home + sep);

/** The mode of a new file and the options of a new directory under this state root. */
export const rootModes = (root: StateRoot): { file: number; dir: { mode?: number } } =>
  isPrivateRoot(root) ? { file: 0o600, dir: { mode: 0o700 } } : { file: 0o644, dir: {} };

export function flareplanHome(): string {
  const env = process.env.FLAREPLAN_HOME;
  return env ? resolve(env) : join(homedir(), ".flareplan");
}

function errno(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

// Realpath of the deepest existing ancestor plus the missing tail, so nothing is created before validation.
async function realpathLoose(p: string): Promise<string> {
  const tail: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(await realpath(cur), ...tail);
    } catch (e) {
      if (errno(e) !== "ENOENT") throw e;
      // Only a dangling symlink exists for lstat but not for realpath; following it later could write anywhere.
      if (await lstat(cur).then(() => true, () => false)) {
        throw new FlareplanError("E_SYMLINK", { path: cur, got: "dangling_symlink" });
      }
      const parent = dirname(cur);
      if (parent === cur) throw e;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

async function repositoryDir(repo: string, stateDir?: string): Promise<string> {
  const pin = currentRepoPin();
  if (pin) {
    if (repo !== pin.path || stateDir !== undefined) throw repoChanged();
    await assertPinnedRepo(pin);
    return ".";
  }
  try {
    return await realpath(repo);
  } catch {
    throw new FlareplanError("E_NOT_FOUND", { path: repo, expected: "an existing repository directory" });
  }
}

export async function resolveStateRoot(opts: { repo: string; stateDir?: string; readOnly?: boolean }): Promise<StateRoot> {
  const repo = await repositoryDir(opts.repo, opts.stateDir);
  const inRepo = join(repo, ".flareplan");
  // The configured root itself must not be a link: resolving it first would let a planted link pick where we write (spec §14).
  const configured = opts.stateDir ?? inRepo;
  if ((await lstat(configured).catch(() => null))?.isSymbolicLink()) {
    throw new FlareplanError("E_SYMLINK", { path: configured, got: "symlink" });
  }
  // A pinned process has already entered the actual repository. Keep its paths relative through project I/O.
  const pin = currentRepoPin();
  const root = pin ? inRepo : await realpathLoose(configured);
  const homePath = flareplanHome();
  if (root === inRepo && !opts.readOnly) {
    // The allowed repo state root is established. Concurrent initializers can now create the user-selected home atomically.
    try {
      await mkdir(homePath, { recursive: true, mode: 0o700 });
    } catch (error) {
      // A dangling link or a file at the chosen location still goes through the path checks below.
      if (!["EEXIST", "ENOENT", "ENOTDIR"].includes(errno(error) ?? "")) throw error;
    }
  }
  const home = await realpathLoose(homePath);
  if (root !== inRepo && !root.startsWith(home + sep)) {
    throw new FlareplanError("E_STATE_ROOT", { path: root, expected: "the repository's .flareplan, or a directory under the FlarePlan home (FLAREPLAN_HOME)" });
  }
  const privateDir = await safePath(home, join("state", sha256Hex(storedPath(repo)).slice(0, 16)));
  if (!opts.readOnly) {
    await mkdir(privateDir, { recursive: true, mode: 0o700 });
    // A pre-existing directory may have looser permissions. Snapshots there hold raw account IDs.
    await chmod(privateDir, 0o700);
  }
  if (pin) await assertPinnedRepo(pin);
  return { ...(opts.readOnly ? { readOnly: true } : {}), repo, root, ledger: join(root, "ledger"), inputs: join(root, "inputs"), adr: join(root, "adr"), privateDir, home };
}

/** Splits and validates a relative path inside a root, rejecting escapes. */
export function splitSafeRelPath(rel: string): string[] {
  const parts = rel.split("/").filter((p) => p !== "" && p !== ".");
  if (rel.includes("\0") || isAbsolute(rel) || parts.includes("..")) {
    throw new FlareplanError("E_OUT_OF_ROOT", { got: rel, expected: "a relative path inside the state root" });
  }
  if (rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) {
    throw new FlareplanError("E_OUT_OF_ROOT", { got: rel, expected: "a relative path inside the state root" });
  }
  return parts;
}

/** Joins `rel` under `root` after rejecting escapes; every existing component must be a real directory (or the final file). */
export async function safePath(root: string, rel: string): Promise<string> {
  const parts = splitSafeRelPath(rel);
  let cur = root;
  for (const [i, part] of parts.entries()) {
    cur = join(cur, part);
    let st;
    try {
      st = await lstat(cur);
    } catch (e) {
      if (errno(e) === "ENOENT") break;
      throw e;
    }
    const last = i === parts.length - 1;
    if (st.isSymbolicLink() || !(st.isDirectory() || (last && st.isFile()))) {
      const got = st.isSymbolicLink() ? "symlink" : "not_a_regular_file_or_directory";
      throw new FlareplanError("E_SYMLINK", { path: parts.slice(0, i + 1).join("/"), got });
    }
  }
  return join(root, ...parts);
}

async function refuseNonFile(path: string): Promise<void> {
  let st;
  try {
    st = await lstat(path);
  } catch (e) {
    if (errno(e) === "ENOENT") return;
    throw e;
  }
  if (!st.isFile()) throw new FlareplanError("E_SYMLINK", { path, got: st.isSymbolicLink() ? "symlink" : "not_a_regular_file" });
}

/** Write and sync an exclusively owned temporary file before publishing it. */
async function writeTemp(path: string, data: string, mode: number): Promise<string> {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`);
  // If open fails (including a name collision), do not unlink a file we did not create.
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    try {
      await fh.writeFile(data, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    return tmp;
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Temp file in the same directory, then rename. The final path must be absent or a regular file, never a symlink. */
export async function writeFileAtomic(path: string, data: string, mode = 0o644): Promise<void> {
  await refuseNonFile(path);
  const tmp = await writeTemp(path, data, mode);
  try {
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** What link() gives on a volume without hard links (exFAT, some network mounts). */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EXDEV"]);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

let pidNsPromise: Promise<string | null> | null = null;
function currentPidNs(): Promise<string | null> {
  return (pidNsPromise ??= readlink("/proc/self/ns/pid").catch(() => null));
}

function publishJournalPrefix(path: string): string {
  return sha256Hex(path).slice(0, 16);
}

function isPublishTempPath(targetPath: string, tmpPath: string, pid: number): boolean {
  if (tmpPath === targetPath) return false;
  const name = basename(tmpPath);
  if (tmpPath !== join(dirname(targetPath), name)) return false;
  return new RegExp(`^\\.${escapeRe(basename(targetPath))}\\.${pid}\\.[0-9a-f]{8}\\.tmp$`).test(name);
}

function pidIsDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return errno(e) === "ESRCH";
  }
}

async function unlinkAndClearJournal(tmpPath: string, journalPath: string | null): Promise<void> {
  let removed = false;
  try {
    await unlink(tmpPath);
    removed = true;
  } catch (e) {
    if (errno(e) === "ENOENT") removed = true;
  }
  if (removed && journalPath) await rm(journalPath, { force: true }).catch(() => {});
}

/**
 * Remove an orphaned publish temp hard link ONLY when a matching record in FlarePlan's private publish journal
 * proves this host and PID namespace created that link for this target inode and the creator PID is dead.
 */
export async function cleanOrphanPublishLink(path: string, journalDir?: string, ownTmp?: string): Promise<void> {
  if (!journalDir) return;
  const st = await lstat(path).catch(() => null);
  const canonical = storedPath(path);
  const targetHash = sha256Hex(canonical);
  const prefix = publishJournalPrefix(canonical);
  const pattern = new RegExp(`^${prefix}(?:\\.[0-9a-f]{8})?\\.json$`);
  const entries = (await readdir(journalDir).catch(() => [] as string[])).filter((name) => pattern.test(name));
  if (entries.length === 0) return;
  const ns = await currentPidNs();
  for (const name of entries) {
    const journalPath = join(journalDir, name);
    const raw = await readOrNull(journalPath, 16 * 1024).catch(() => null);
    if (raw === null) continue;
    let rec: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      rec = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    let tmpPath: string | null = null;
    if (rec.path_hash === targetHash && typeof rec.tmp_name === "string") {
      if (rec.tmp_name === basename(rec.tmp_name) && !rec.tmp_name.includes("/") && !rec.tmp_name.includes("\\")) {
        tmpPath = join(dirname(path), rec.tmp_name);
      }
    } else if (rec.path === canonical && typeof rec.tmp === "string" && rec.tmp === join(dirname(canonical), basename(rec.tmp))) {
      tmpPath = join(dirname(path), basename(rec.tmp));
    }
    if (
      tmpPath === null ||
      tmpPath === path ||
      tmpPath === ownTmp ||
      rec.host !== hostname() ||
      (rec.pidns ?? null) !== ns ||
      typeof rec.pid !== "number" ||
      !pidIsDead(rec.pid) ||
      !isPublishTempPath(path, tmpPath, rec.pid)
    ) {
      continue;
    }
    const cst = await lstat(tmpPath).catch(() => null);
    if (!cst) {
      // Temp file was already removed before/after crash; prune the dead journal entry.
      await rm(journalPath, { force: true }).catch(() => {});
      continue;
    }
    if (!st || !st.isFile() || st.nlink !== 2 || rec.dev !== st.dev || rec.ino !== st.ino) continue;
    if (!cst.isFile() || cst.dev !== st.dev || cst.ino !== st.ino) continue;
    await unlinkAndClearJournal(tmpPath, journalPath);
    return;
  }
}

/**
 * Creates `path` only if absent by linking a complete temp file. When `journalDir` is provided (under privateDir),
 * records the in-flight publish temp link and on EEXIST cleans up an orphaned link from a dead local-host/pidns publish.
 */
export async function createFileExclusive(path: string, data: string, mode = 0o644, journalDir?: string): Promise<boolean> {
  const tmp = await writeTemp(path, data, mode);
  let journalPath: string | null = null;
  try {
    if (journalDir) {
      await mkdir(journalDir, { recursive: true, mode: 0o700 });
      const st = await lstat(tmp);
      const pidns = await currentPidNs();
      const canonical = storedPath(path);
      journalPath = join(journalDir, `${publishJournalPrefix(canonical)}.${randomUUID().slice(0, 8)}.json`);
      await writeFileAtomic(
        journalPath,
        JSON.stringify({
          path_hash: sha256Hex(canonical),
          tmp_name: basename(tmp),
          pid: process.pid,
          host: hostname(),
          ...(pidns ? { pidns } : {}),
          dev: st.dev,
          ino: st.ino,
        }),
        0o600,
      );
    }
    try {
      await link(tmp, path);
      return true;
    } catch (e) {
      const code = errno(e);
      if (code === "EEXIST") {
        await cleanOrphanPublishLink(path, journalDir, tmp);
        return false;
      }
      if (!NO_HARD_LINKS.has(code ?? "")) throw e;
      // Some filesystems refuse the link operation before testing whether the destination exists.
      try {
        await lstat(path);
        return false;
      } catch (e) {
        if (errno(e) !== "ENOENT") throw e;
      }
      throw new FlareplanError("E_NOT_ALLOWED", {
        path: basename(path),
        expected: "a state filesystem that supports atomic exclusive publication with hard links",
        got: "link_unavailable",
        fix: makeAction("state:exclusive-publication", {
          kind: "resolve_conflict",
          actor: "user",
          template: "state_filesystem",
          argv: [],
          options: ["Use --state-dir under FLAREPLAN_HOME on a filesystem that supports hard links, then retry the original command."],
          doneWhen: "the original command can create the complete state file",
        }),
      });
    }
  } finally {
    await unlinkAndClearJournal(tmp, journalPath);
  }
}

/**
 * Opens a file for appending after the checks a write must pass first: no symlink, a regular file, one name. Open it
 * before anything else changes, so a refusal leaves nothing half written. A private mode also tightens a file an
 * earlier version created looser (O_CREAT applies the mode only to a new file).
 */
export async function openAppendSafe(path: string, mode: number) {
  let fh;
  try {
    // O_NONBLOCK keeps a planted FIFO from hanging the open; regular files ignore it.
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    fh = await open(path, flags, mode);
  } catch (e) {
    if (errno(e) === "ELOOP") throw new FlareplanError("E_SYMLINK", { path, got: "symlink" });
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new FlareplanError("E_SYMLINK", { path, got: "not_a_regular_file" });
    // A second name (a hard link) would carry the line into a file outside the state root, as reads refuse too.
    if (st.nlink > 1) throw new FlareplanError("E_NOT_ALLOWED", { path, expected: "a file with one name (a hard link can lead outside the state root)", got: "hard_link" });
    if ((mode & 0o077) === 0 && (st.mode & 0o077) !== 0) await fh.chmod(mode);
    return fh;
  } catch (e) {
    await fh.close();
    throw e;
  }
}

/** Appends `line` plus a newline if it lacks one; `mode` applies when the file is created, or tightens it (above). */
export async function appendFileSafe(path: string, line: string, mode = 0o644): Promise<void> {
  const fh = await openAppendSafe(path, mode);
  try {
    await fh.writeFile(line.endsWith("\n") ? line : `${line}\n`, "utf8");
  } finally {
    await fh.close();
  }
}

/**
 * Reads only the file the caller's name checks looked at: no symlink swapped in at the last step, and no file with a
 * second name. Every read, since an agent can place a file anywhere FlarePlan reads, and a hard link to .dev.vars
 * passes every check on its own name and its realpath, then is parsed and may be echoed in an error.
 */
export async function openReadableFile(path: string, opts?: { retryTransientHardLink?: boolean }) {
  let fh;
  try {
    // O_NONBLOCK avoids hanging on a FIFO. O_NOFOLLOW closes the window after safePath's lstat.
    fh = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (e) {
    if (errno(e) === "ENOENT") throw new FlareplanError("E_NOT_FOUND", { path });
    if (errno(e) === "ELOOP") throw new FlareplanError("E_SYMLINK", { path, got: "symlink" });
    throw e;
  }
  try {
    let st = await fh.stat();
    if (!st.isFile()) throw new FlareplanError("E_SYMLINK", { path, got: "not_a_regular_file" });
    if (opts?.retryTransientHardLink) {
      // Retry briefly when nlink === 2: a concurrent createFileExclusive briefly holds the temp link until unlink().
      for (const delayMs of [5, 10, 20, 40, 80]) {
        if (st.nlink !== 2) break;
        await sleep(delayMs);
        st = await fh.stat();
      }
    }
    // 0 is a file deleted since the open (a lock just released), not a second name.
    if (st.nlink > 1) throw new FlareplanError("E_NOT_ALLOWED", { path, expected: "a file with one name (a hard link can give a secrets file another)", got: "hard_link" });
    return { fh, size: st.size };
  } catch (e) {
    await fh.close();
    throw e;
  }
}

export async function readFileCapped(path: string, maxBytes: number, opts?: { retryTransientHardLink?: boolean }): Promise<string> {
  const { fh, size } = await openReadableFile(path, opts);
  const tooLarge = () => new FlareplanError("E_VALIDATION", { path, expected: `at most ${maxBytes} bytes`, got: "too_large" });
  try {
    if (size > maxBytes) throw tooLarge();
    const chunks: Buffer[] = [];
    let buf = Buffer.alloc(size + 1);
    let offset = 0;
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) {
        return chunks.length === 0 ? buf.toString("utf8", 0, offset) : Buffer.concat([...chunks, buf.subarray(0, offset)], total).toString("utf8");
      }
      total += bytesRead;
      offset += bytesRead;
      if (total > maxBytes) throw tooLarge();
      if (offset === buf.length) {
        // The file grew after fstat. Read at most one byte past the cap.
        chunks.push(buf);
        buf = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
        offset = 0;
      }
    }
  } finally {
    await fh.close();
  }
}

/** Reads `path` up to `maxBytes`, returning null only when the file does not exist. */
export async function readOrNull(path: string, maxBytes: number, opts?: { retryTransientHardLink?: boolean }): Promise<string | null> {
  try {
    return await readFileCapped(path, maxBytes, opts);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return null;
    throw e;
  }
}
