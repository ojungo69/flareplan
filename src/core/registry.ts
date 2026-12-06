import { mkdir } from "node:fs/promises";
import { FlareplanError } from "./errors.ts";
import { acquireLock } from "./lock.ts";
import { flareplanHome, readFileCapped, safePath, writeFileAtomic } from "./paths.ts";
import { Registry, UserConfig } from "./schema/user.ts";

// $FLAREPLAN_HOME/registry.json and config.json (spec §6.1, §6.6). Shared by account mapping (Task 9), cost (Task 14),
// attest and trust (Task 15). Raw account IDs never appear here: accounts carry a label and digestText(raw id).

const MAX_BYTES = 1024 * 1024;
const EMPTY_REGISTRY: Registry = { version: 1, projects: [], accounts: [] };

async function readHomeJson(name: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFileCapped(await safePath(flareplanHome(), name), MAX_BYTES);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return undefined;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new FlareplanError("E_VALIDATION", { path: name, expected: "JSON", got: "unparseable" });
  }
}

async function writeHomeJson(name: string, value: unknown): Promise<void> {
  const home = flareplanHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFileAtomic(await safePath(home, name), `${JSON.stringify(value, null, 2)}\n`, 0o600);
}

/** An absent registry is empty; a malformed one is an error, never silently empty. */
export async function loadRegistry(): Promise<Registry> {
  const v = await readHomeJson("registry.json");
  if (v === undefined) return EMPTY_REGISTRY;
  const r = Registry.safeParse(v);
  if (!r.success) throw new FlareplanError("E_VALIDATION", { path: "registry.json", expected: "a FlarePlan registry", got: "bad_schema" });
  return r.data;
}

export async function saveRegistry(registry: Registry): Promise<void> {
  await writeHomeJson("registry.json", Registry.parse(registry));
}

/**
 * Reads, changes and saves registry.json under one lock, so concurrent writers (init in two repos,
 * inspect --confirm-label) never drop each other's entries. `change` returning null skips the write.
 */
export async function updateRegistry(change: (r: Registry) => Registry | null, opts: { lockWaitMs?: number } = {}): Promise<Registry> {
  const home = flareplanHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const release = await acquireLock(await safePath(home, "registry.lock"), opts.lockWaitMs ?? 10_000, "registry.lock");
  try {
    const current = await loadRegistry();
    const next = change(current);
    if (next === null) return current;
    await saveRegistry(next);
    return Registry.parse(next);
  } finally {
    await release();
  }
}

/** null when config.json is absent; the caller decides what absence means (attest refuses to run without runners). */
export async function loadUserConfig(): Promise<UserConfig | null> {
  const v = await readHomeJson("config.json");
  if (v === undefined) return null;
  const r = UserConfig.safeParse(v);
  if (!r.success) throw new FlareplanError("E_VALIDATION", { path: "config.json", expected: "a FlarePlan config", got: "bad_schema" });
  return r.data;
}
