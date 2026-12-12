import { realpath } from "node:fs/promises";
import { FlareplanError } from "../core/errors.ts";
import { readOrNull, safePath } from "../core/paths.ts";
import { loadRegistry } from "../core/registry.ts";
import { UsageInput } from "../core/schema/inputs.ts";
import { parseInput, readYaml } from "../core/schema/parse.ts";

const MAX_BYTES = 256 * 1024;

/**
 * null when the file is absent: the caller reports it as missing, never as zero usage. `rel` is the path under `dir`;
 * for another project it is the whole `.flareplan/inputs/usage.yaml`, so a symlinked `.flareplan` is refused too.
 */
export async function readUsage(dir: string, rel = "usage.yaml"): Promise<UsageInput | null> {
  const text = await readOrNull(await safePath(dir, rel), MAX_BYTES);
  if (text === null) return null;
  const { value, positions } = readYaml(text, rel);
  const usage = parseInput(UsageInput, value, rel, positions);
  for (const scenario of Object.values(usage.scenarios)) {
    for (const [metric, v] of Object.entries(scenario)) {
      // z.number() lets negatives through; a negative usage would silently lower the account total.
      if (v < 0) throw new FlareplanError("E_VALIDATION", { path: `/scenarios/${metric}`, expected: "a number of at least 0", got: "negative" });
    }
  }
  return usage;
}

export interface AccountProject {
  project: string;
  repo: string;
}

/** The registered projects under the same account label as `repo`, or null when `repo` has no account label. */
export async function projectsOfAccount(repo: string): Promise<{ label: string; projects: AccountProject[] } | null> {
  const reg = await loadRegistry();
  const real = async (p: string) => realpath(p).catch(() => p);
  const mine = await real(repo);
  const resolved = await Promise.all(reg.projects.map(async (p) => ({ ...p, real: await real(p.repo) })));
  const self = resolved.find((p) => p.real === mine);
  if (!self || self.account_label.trim() === "") return null;
  return {
    label: self.account_label,
    projects: resolved.filter((p) => p.account_label === self.account_label).map((p) => ({ project: p.project, repo: p.real })),
  };
}

/** Usage lives with the project's own inputs; another project's state directory is not known, so its default one is used. */
export const DEFAULT_USAGE_REL = ".flareplan/inputs/usage.yaml";
export const UNREGISTERED_USAGE_FILE = "unregistered-usage.yaml";
