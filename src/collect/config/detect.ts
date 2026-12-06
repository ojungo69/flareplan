import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { safePath } from "../../core/paths.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";

export const CONFIG_NAMES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "cloudflare.config.ts"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);
const MAX_DEPTH = 3;
const MAX_DIRS = 200;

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
 * Finds the config file (spec §8.1). An explicit `config:` setting wins. Otherwise the root decides when it has
 * any candidate; only a root without one looks into sub-directories (bounded), for monorepos. Several candidates
 * and no setting: nothing is chosen, so the caller can ask which one.
 */
export async function detectConfig(repo: string, explicit?: string): Promise<{ chosen: { format: Format; file: string } | null; candidates: string[] }> {
  const root = await namesIn(repo, "");
  let candidates = root.files;
  if (candidates.length === 0) {
    let level = root.dirs;
    for (let depth = 1; depth <= MAX_DEPTH && candidates.length === 0 && level.length > 0; depth++) {
      const next: string[] = [];
      for (const dir of level.slice(0, MAX_DIRS)) {
        // An unreadable sub-directory is skipped: the root listing (which must succeed) is what the choice rests on.
        const found = await namesIn(repo, dir).catch(() => ({ files: [], dirs: [] }));
        candidates = candidates.concat(found.files);
        next.push(...found.dirs);
      }
      level = next;
    }
  }
  const file = explicit ?? (candidates.length === 1 ? candidates[0] : undefined);
  const format = file === undefined ? null : formatOf(file);
  return {
    chosen: file !== undefined && format !== null ? { format, file } : null,
    candidates: explicit !== undefined && !candidates.includes(explicit) ? [explicit, ...candidates] : candidates,
  };
}
