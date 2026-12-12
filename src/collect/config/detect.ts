import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { FlareplanError } from "../../core/errors.ts";
import { safePath } from "../../core/paths.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";

export const CONFIG_NAMES = ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "cloudflare.config.ts"];
const MAX_DIRS = 2000;
const MAX_CONCURRENCY = 32;

type Format = ProjectConfig["format"];
type DetectIncompleteReason = "other" | "too_large" | "outside_root";

export function formatOf(file: string): Format | null {
  if (file.endsWith(".jsonc")) return "wrangler-jsonc";
  if (file.endsWith(".json")) return "wrangler-json";
  if (file.endsWith(".toml")) return "wrangler-toml";
  if (file.endsWith(".ts")) return "cloudflare-config-ts";
  return null;
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

async function namesIn(repo: string, rel: string): Promise<{ files: string[]; dirs: string[] }> {
  const entries = await readdir(await safePath(repo, rel || "."), { withFileTypes: true });
  const files = CONFIG_NAMES.filter((n) => entries.some((e) => e.name === n && e.isFile()));
  // Symlinks are neither files nor directories here, so they are never followed.
  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules");
  return {
    files: files.map((name) => posix.join(rel, name)),
    dirs: dirs.map((e) => posix.join(rel, e.name)).sort(),
  };
}

/**
 * Finds the config file (spec §8.1). An explicit `config:` setting wins without walking the repository. Otherwise a
 * config is chosen only when the whole bounded project scan (root plus eligible sub-directories at every depth, up to
 * MAX_DIRS of them) found exactly one candidate and every directory could be listed: several candidates, or a scan that
 * was cut short or hit an unreadable directory, choose nothing so the caller asks which Worker is meant.
 */
export async function detectConfig(
  repo: string,
  explicit?: string,
): Promise<{ chosen: { format: Format; file: string } | null; candidates: string[]; incompleteReason?: DetectIncompleteReason }> {
  if (explicit !== undefined) {
    const format = formatOf(explicit);
    if (format === null) return { chosen: null, candidates: [explicit] };
    try {
      await safePath(repo, explicit);
    } catch (e) {
      if (e instanceof FlareplanError) return { chosen: null, candidates: [explicit], incompleteReason: "outside_root" };
      if (typeof (e as NodeJS.ErrnoException | null)?.code === "string") return { chosen: null, candidates: [explicit], incompleteReason: "other" };
      throw e;
    }
    return { chosen: { format, file: explicit }, candidates: [explicit] };
  }

  const root = await namesIn(repo, "").catch(() => null);
  const candidates = [...(root?.files ?? [])];
  let incompleteReason: "other" | "too_large" | undefined = root === null ? "other" : undefined;
  let level = root?.dirs ?? [];
  let visited = 0;
  while (level.length > 0) {
    const remaining = MAX_DIRS - visited;
    if (remaining <= 0) {
      incompleteReason ??= "too_large";
      break;
    }
    const slice = level.length > remaining ? level.slice(0, remaining) : level;
    visited += slice.length;
    const foundList = await mapBounded(slice, MAX_CONCURRENCY, (dir) => namesIn(repo, dir).catch(() => null));
    const next: string[] = [];
    for (const found of foundList) {
      if (found === null) incompleteReason = "other";
      else {
        candidates.push(...found.files);
        next.push(...found.dirs);
      }
    }
    if (level.length > remaining) {
      incompleteReason ??= "too_large";
      break;
    }
    level = next;
  }
  const complete = incompleteReason === undefined;
  const file = complete && candidates.length === 1 ? candidates[0] : undefined;
  const format = file === undefined ? null : formatOf(file);
  return {
    chosen: file !== undefined && format !== null ? { format, file } : null,
    candidates,
    ...(incompleteReason ? { incompleteReason } : {}),
  };
}
