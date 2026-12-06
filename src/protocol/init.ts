import { basename } from "node:path";
import { mkdir } from "node:fs/promises";
import { targetLabel } from "../collect/account/identity.ts";
import { assertKey, KEY_RE } from "../core/ids.ts";
import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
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
  for (const dir of DIRS) await mkdir(await safePath(root.root, dir), { recursive: true });
  const attributes = await safePath(root.root, ".gitattributes");
  // Own file, so an edit by the user survives a second init.
  await readFileCapped(attributes, 4096).catch((e: unknown) => {
    if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
    return writeFileAtomic(attributes, "ledger/events.jsonl merge=union\n");
  });
  const created = existing === null;
  if (existing === null) {
    existing = template(requested ?? projectKeyFrom(basename(root.repo)));
    await writeFileAtomic(yamlPath, existing);
  }
  const { value, positions } = readYaml(existing, "flareplan.yaml");
  const settings = parseInput(ProjectSettings, value, "flareplan.yaml", positions);
  await register(root, settings);
  return { created, project: settings.project };
}

async function register(root: StateRoot, settings: ProjectSettings): Promise<void> {
  const entry = { repo: root.repo, project: settings.project, account_label: targetLabel(settings) ?? "" };
  const registry = await loadRegistry();
  const old = registry.projects.find((p) => p.repo === entry.repo);
  if (old && old.project === entry.project && old.account_label === entry.account_label) return;
  await saveRegistry({ ...registry, projects: [...registry.projects.filter((p) => p.repo !== entry.repo), entry] });
}

/** `start` calls this to initialize on first use (spec §13.1). */
export async function ensureInitialized(root: StateRoot, opts: { now: string; project?: string }): Promise<{ created: boolean }> {
  const { created } = await initProject(root, opts.project === undefined ? {} : { project: opts.project });
  return { created };
}
