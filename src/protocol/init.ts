import { basename, sep } from "node:path";
import { mkdir, open, stat, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { targetLabel } from "../collect/account/identity.ts";
import { assertKey, KEY_RE } from "../core/ids.ts";
import { FlareplanError } from "../core/errors.ts";
import { flareplanHome, readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { loadRegistry, saveRegistry } from "../core/registry.ts";
import { ProjectSettings } from "../core/schema/inputs.ts";
import { parseInput, readYaml } from "../core/schema/parse.ts";

const MAX_SETTINGS_BYTES = 256 * 1024;
const DIRS = ["inputs/requirements", "inputs/proposals", "ledger/facts", "ledger/decisions", "ledger/impacts", "adr"];

/** A directory name as a project key: lower-case words joined by "-", at most seven of them (spec §6.3). */
export function projectKeyFrom(dirName: string): string {
  const words = dirName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).slice(0, 7);
  const key = words.join("-").slice(0, 60).replace(/-+$/, "");
  return KEY_RE.test(key) ? key : "project";
}

const template = (project: string) => `# FlarePlan project settings (spec section 6.6).
# Account labels only: never write a raw account ID, an email or an account name here.
project: ${project}
# config: wrangler.jsonc            # set this when the repo holds more than one Worker config
# environments:
#   default: { account: main, deployed: true }
# accounts:
#   main: { cf_profile: default }   # a cf profile name; confirm it with: flareplan inspect --account
`;

/**
 * Creates the state root, flareplan.yaml (only if absent) and the registry entry. Safe to run again: it never
 * rewrites an existing flareplan.yaml, and rewrites registry.json only when this repo's entry changed.
 */
export async function initProject(root: StateRoot, opts: { project?: string }): Promise<{ created: boolean; project: string }> {
  const yamlPath = await safePath(root.root, "flareplan.yaml");
  let existing: string | null = null;
  try {
    existing = await readFileCapped(yamlPath, MAX_SETTINGS_BYTES);
  } catch (e) {
    if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
  }
  const requested = opts.project === undefined ? undefined : assertKey(opts.project);
  // The directories first: safePath refuses a planted symlink before anything is created through it.
  // A state root inside the private home follows the home's modes (spec §6.1): 0700 directories, 0600 files.
  const priv = root.root.startsWith(root.home + sep);
  for (const dir of DIRS) await mkdir(await safePath(root.root, dir), { recursive: true, ...(priv ? { mode: 0o700 } : {}) });
  const attributes = await safePath(root.root, ".gitattributes");
  // Own file, so an edit by the user survives a second init.
  await readFileCapped(attributes, 4096).catch((e: unknown) => {
    if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
    return writeFileAtomic(attributes, "ledger/events.jsonl merge=union\n", priv ? 0o600 : undefined);
  });
  const created = existing === null;
  if (existing === null) {
    existing = template(requested ?? projectKeyFrom(basename(root.repo)));
    await writeFileAtomic(yamlPath, existing, priv ? 0o600 : undefined);
  }
  const { value, positions } = readYaml(existing, "flareplan.yaml");
  const settings = parseInput(ProjectSettings, value, "flareplan.yaml", positions);
  // An existing file wins, but a different --project must not be dropped silently.
  if (requested !== undefined && requested !== settings.project) {
    throw new FlareplanError("E_VALIDATION", { path: "--project", expected: `the existing project ${settings.project} (flareplan.yaml is never rewritten)`, got: requested });
  }
  await register(root, settings);
  return { created, project: settings.project };
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

// shortcut: an O_EXCL lock local to init; the inspect --confirm-label writer is not under it, so move this
// into core/registry.ts (updateRegistry) when the coordinator merges both writers.
async function withRegistryLock<T>(fn: () => Promise<T>): Promise<T> {
  const home = flareplanHome();
  await mkdir(home, { recursive: true, mode: 0o700 });
  const lock = `${home}/registry.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      await (await open(lock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)).close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const age = await stat(lock).then((st) => Date.now() - st.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) await unlink(lock).catch(() => {});
      else if (Date.now() > deadline) throw new FlareplanError("E_LOCKED", { path: "registry.lock", expected: "the registry lock to be released", got: "held" });
      else await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lock).catch(() => {});
  }
}

// A hand-edited settings file could name a raw ID or an email as the label; only a key-shaped label reaches the registry.
const validLabel = (l: string | null) => (l !== null && KEY_RE.test(l) ? l : "");

async function register(root: StateRoot, settings: ProjectSettings): Promise<void> {
  const entry = { repo: root.repo, project: settings.project, account_label: validLabel(targetLabel(settings)) };
  // Read, change and save under one lock: parallel inits in different repos must not drop each other's entry.
  await withRegistryLock(async () => {
    const registry = await loadRegistry();
    const old = registry.projects.find((p) => p.repo === entry.repo);
    if (old && old.project === entry.project && old.account_label === entry.account_label) return;
    await saveRegistry({ ...registry, projects: [...registry.projects.filter((p) => p.repo !== entry.repo), entry] });
  });
}

/** `start` calls this to initialize on first use (spec §13.1). */
export async function ensureInitialized(root: StateRoot, opts: { now: string; project?: string }): Promise<{ created: boolean }> {
  const { created } = await initProject(root, opts.project === undefined ? {} : { project: opts.project });
  return { created };
}
