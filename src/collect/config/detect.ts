import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { safePath } from "../../core/paths.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";

export const CONFIG_NAMES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "cloudflare.config.ts"];
// Installed dependencies and build output: they hold no Worker config of the project's own, and a large one would use up MAX_DIRS.
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", "out", "target", "vendor", "venv", "python_modules"]);
const MAX_DIRS = 2000;

type Format = ProjectConfig["format"];

export function formatOf(file: string): Format | null {
  if (file.endsWith(".jsonc")) return "wrangler-jsonc";
  if (file.endsWith(".json")) return "wrangler-json";
  if (file.endsWith(".toml")) return "wrangler-toml";
  if (file.endsWith(".ts")) return "cloudflare-config-ts";
  return null;
}

async function namesIn(repo: string, rel: string): Promise<{ files: string[]; dirs: string[] }> {
  const entries = await readdir(await safePath(repo, rel || "."), { withFileTypes: true });
  // Symlinks are neither files nor directories here, so they are never followed.
  return {
    files: CONFIG_NAMES.filter((n) => entries.some((e) => e.name === n && e.isFile())).map((n) => posix.join(rel, n)),
    dirs: entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)).map((e) => posix.join(rel, e.name)).sort(),
  };
}

/**
 * Finds the config file (spec §8.1). An explicit `config:` setting wins. Otherwise a config is chosen only when
 * the whole bounded scan (root plus every level of sub-directories, for monorepos, up to MAX_DIRS of them) found
 * exactly one candidate and every directory could be listed: several candidates, or a scan that was cut short or hit
 * an unreadable directory, choose nothing so the caller asks which Worker is meant.
 */
export async function detectConfig(repo: string, explicit?: string): Promise<{ chosen: { format: Format; file: string } | null; candidates: string[] }> {
  const root = await namesIn(repo, "").catch(() => null);
  const candidates = [...(root?.files ?? [])];
  let complete = root !== null;
  let level = root?.dirs ?? [];
  let visited = 0;
  while (level.length > 0 && visited <= MAX_DIRS) {
    const next: string[] = [];
    for (const dir of level) {
      if (++visited > MAX_DIRS) {
        complete = false;
        break;
      }
      const found = await namesIn(repo, dir).catch(() => null);
      if (found === null) complete = false;
      else {
        candidates.push(...found.files);
        next.push(...found.dirs);
      }
    }
    level = next;
  }
  const file = explicit ?? (complete && candidates.length === 1 ? candidates[0] : undefined);
  const format = file === undefined ? null : formatOf(file);
  return {
    chosen: file !== undefined && format !== null ? { format, file } : null,
    candidates: explicit !== undefined && !candidates.includes(explicit) ? [explicit, ...candidates] : candidates,
  };
}
