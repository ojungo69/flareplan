import { basename } from "node:path";
import { mkdir } from "node:fs/promises";
import { targetLabel } from "../collect/account/identity.ts";
import { assertKey, KEY_RE } from "../core/ids.ts";
import { FlareplanError } from "../core/errors.ts";
import { cleanOrphanPublishLink, createFileExclusive, isPrivateRoot, readFileCapped, safePath, type StateRoot } from "../core/paths.ts";
import { storedPath } from "../core/pinned-repo.ts";
import { updateRegistry } from "../core/registry.ts";
import { ProjectSettings } from "../core/schema/inputs.ts";
import { parseInput, readYaml } from "../core/schema/parse.ts";
import { withEditLock } from "./requirements.ts";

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
  const requested = opts.project === undefined ? undefined : assertKey(opts.project);
  const { created, settings } = await withEditLock(root, () => initInputs(root, requested));
  await register(root, settings);
  return { created, project: settings.project };
}

async function initInputs(root: StateRoot, requested: string | undefined): Promise<{ created: boolean; settings: ProjectSettings }> {
  const yamlPath = await safePath(root.root, "flareplan.yaml");
  const journalDir = await safePath(root.privateDir, "publish");
  await cleanOrphanPublishLink(yamlPath, journalDir);
  let existing: string | null = null;
  try {
    existing = await readFileCapped(yamlPath, MAX_SETTINGS_BYTES, { retryTransientHardLink: true });
  } catch (e) {
    if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
  }
  // The directories first: safePath refuses a planted symlink before anything is created through it.
  // A state root inside the private home follows the home's modes (spec §6.1): 0700 directories, 0600 files.
  const priv = isPrivateRoot(root);
  for (const dir of DIRS) await mkdir(await safePath(root.root, dir), { recursive: true, ...(priv ? { mode: 0o700 } : {}) });
  // Own file, so an edit by the user survives a second init: only whether it exists matters, never what it holds.
  await createFileExclusive(await safePath(root.root, ".gitattributes"), "ledger/events.jsonl merge=union\n", priv ? 0o600 : undefined, journalDir);
  let created = false;
  if (existing === null) {
    const text = template(requested ?? projectKeyFrom(basename(storedPath(root.repo))));
    // A user may have created the settings since the read. Preserve their file too.
    created = await createFileExclusive(yamlPath, text, priv ? 0o600 : undefined, journalDir);
    existing = created ? text : await readFileCapped(yamlPath, MAX_SETTINGS_BYTES, { retryTransientHardLink: true });
  }
  const { value, positions } = readYaml(existing, "flareplan.yaml");
  const settings = parseInput(ProjectSettings, value, "flareplan.yaml", positions);
  // An existing file wins, but a different --project must not be dropped silently.
  if (requested !== undefined && requested !== settings.project) {
    throw new FlareplanError("E_VALIDATION", { path: "--project", expected: `the existing project ${settings.project} (flareplan.yaml is never rewritten)`, got: requested });
  }
  return { created, settings };
}

// A hand-edited settings file could name a raw ID or an email as the label; only a key-shaped label reaches the registry.
const validLabel = (l: string | null) => (l !== null && KEY_RE.test(l) ? l : "");

async function register(root: StateRoot, settings: ProjectSettings): Promise<void> {
  const entry = { repo: storedPath(root.repo), project: settings.project, account_label: validLabel(targetLabel(settings)) };
  // Read, change and save under one lock: parallel inits in different repos must not drop each other's entry.
  await updateRegistry((registry) => {
    const old = registry.projects.find((p) => p.repo === entry.repo);
    if (old && old.project === entry.project && old.account_label === entry.account_label) return null;
    return { ...registry, projects: [...registry.projects.filter((p) => p.repo !== entry.repo), entry] };
  });
}

/** `start` calls this to initialize on first use (spec §13.1). */
export async function ensureInitialized(root: StateRoot, opts: { now: string; project?: string }): Promise<{ created: boolean }> {
  const { created } = await initProject(root, opts.project === undefined ? {} : { project: opts.project });
  return { created };
}
