// The standalone stdio server has one workspace and one process working directory.
// Relative filesystem operations use the OS-held working directory even if its original name moves.
import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { FlareplanError } from "./errors.ts";

export interface PinnedRepo {
  path: string;
  dev: bigint;
  ino: bigint;
}

const active = new AsyncLocalStorage<PinnedRepo>();
export const currentRepoPin = () => active.getStore();

/** Registry and journal identifiers use the CLI's canonical spelling. Never open this metadata path. */
export function storedPath(path: string): string {
  const pin = currentRepoPin();
  return pin && !isAbsolute(path) ? resolve(pin.path, path) : path;
}

export const repoChanged = () => new FlareplanError("E_OUT_OF_ROOT", { expected: "the repository selected at startup", got: "directory_changed" });

export async function assertPinnedRepo(pin: PinnedRepo): Promise<void> {
  const [canonical, named, working] = await Promise.all([
    realpath("."), lstat(pin.path, { bigint: true }), stat(".", { bigint: true }),
  ]).catch(() => { throw repoChanged(); });
  if (canonical !== pin.path || !named.isDirectory() || named.dev !== pin.dev || named.ino !== pin.ino ||
      working.dev !== pin.dev || working.ino !== pin.ino) throw repoChanged();
}

/** Called once by the stdio executable before it accepts messages. CLI and library callers keep their own cwd. */
export async function enterPinnedRepo(pin: PinnedRepo): Promise<void> {
  // The host may have supplied a relative CLI home. It refers to the server's launch directory.
  if (process.env.FLAREPLAN_HOME && !isAbsolute(process.env.FLAREPLAN_HOME)) process.env.FLAREPLAN_HOME = resolve(process.env.FLAREPLAN_HOME);
  process.chdir(pin.path);
  await assertPinnedRepo(pin);
}

export async function inPinnedRepo<T>(pin: PinnedRepo, run: () => Promise<T>): Promise<T> {
  await assertPinnedRepo(pin);
  const value = await active.run(pin, run);
  await assertPinnedRepo(pin);
  return value;
}
