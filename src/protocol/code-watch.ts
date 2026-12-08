import { matchesGlob, posix } from "node:path";
import { configEntrypoints } from "../collect/code/snapshot.ts";
import { type Digest, digest } from "../core/canonical.ts";
import type { Model } from "../core/schema/model.ts";

const SOURCE_GLOB = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECL_GLOB = /\.d\.[cm]?ts$/;
const DEFAULT_MIGRATIONS_DIR = "migrations";
const hasEntrypoint = (m: Model): boolean => configEntrypoints(m.config).length > 0;

/** Expand simple non-negated character classes `[abc]` in an extension pattern up to `limit` combinations. */
function expandCharClasses(pattern: string, limit = 64): string[] | null {
  let out = [""];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" || ch === "?" || ch === "\\") return null;
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close < 0) return null;
      const body = pattern.slice(i + 1, close);
      if (!body || body.startsWith("!") || body.startsWith("^") || body.includes("-") || body.includes("[")) return null;
      const chars = [...body];
      if (out.length * chars.length > limit) return null;
      out = out.flatMap((prefix) => chars.map((c) => `${prefix}${c}`));
      i = close;
      continue;
    }
    out = out.map((prefix) => `${prefix}${ch}`);
  }
  return out;
}

/** Whether every possible path extension matches only walked non-`.d.ts` JS/TS sources. */
function isInventoriedSourceGlob(norm: string): boolean {
  const base = posix.basename(norm);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return false;
  const stem = base.slice(0, dot);
  const exts = expandCharClasses(base.slice(dot));
  return exts !== null && exts.every((ext) => SOURCE_GLOB.test(ext) && !DECL_GLOB.test(`${stem}${ext}`));
}

/** Only a whole path segment is a globstar. Every other star counts toward the backtracking limit. */
export function allowedCodeGlob(glob: string): boolean {
  return !/[{}]|[@!+*?]\(/.test(glob) && glob.split("/").filter((part) => part !== "**").join("/").split("*").length <= 4;
}

export function matchesCodeGlob(file: string, glob: string): boolean {
  return allowedCodeGlob(glob) && matchesGlob(file, glob);
}

function isInventoriedMigrationWatch(m: Model, glob: string): boolean {
  if (glob.split("/").includes("..")) return false;
  const norm = posix.normalize(glob);
  const segs = norm.split("/");
  if (segs.some((s) => s === ".." || s === "node_modules" || (s.startsWith(".") && s !== "."))) return false;
  return isConfiguredMigrationGlob(m, norm);
}

/**
 * A scan rooted at any Wrangler entrypoint (top-level or per-environment `main`) can establish a named file, not a matching set,
 * except for direct-child `*.sql` migration globs which `readMigrations` collects independently of `main`.
 */
export function entrypointLimitsWatch(m: Model, glob: string): boolean {
  if (isInventoriedMigrationWatch(m, glob)) return false;
  return hasEntrypoint(m) && (/[*?[\\]/.test(glob) || !m.code.files.some((f) => f.path === glob));
}

function migrationDirs(m: Model): Set<string> {
  const dirs = new Set<string>();
  if (!m.config) return dirs;
  const configDir = posix.dirname(m.config.file);
  for (const env of m.config.environments) {
    const hidden = env.unresolved.some((u) => u.key === "d1_databases");
    for (const b of env.bindings) {
      if (b.type !== "d1" || hidden || b.migrations_pattern) continue;
      dirs.add(posix.normalize(posix.join(configDir, b.migrations_dir ?? DEFAULT_MIGRATIONS_DIR)));
    }
  }
  return dirs;
}

function isConfiguredMigrationGlob(m: Model, norm: string): boolean {
  if (!norm.endsWith(".sql") || norm.includes("**")) return false;
  const dir = posix.dirname(norm);
  const base = posix.basename(norm);
  if (base.startsWith(".") || /[*?[\\]/.test(dir)) return false;
  return migrationDirs(m).has(dir);
}

/**
 * Whether the code snapshot does not completely inventory every file `glob` could match.
 * `readMigrations` always inventories direct-child `*.sql` files under configured D1 `migrations_dir` directories,
 * independently of `main` entrypoints. Otherwise, when no `main` (top-level or `env.<name>.main`) is configured,
 * `walkSources` inventories only non-`.d.ts` JS/TS sources (outside dot-entries and `node_modules`). Arbitrary paths
 * (e.g. `schema.sql`, `*.d.ts`, or broad wildcards) cannot be proven empty or unchanged from the snapshot alone unless
 * `glob` is an exact file already present in `m.code.files`.
 */
export function inventoryLimitsWatch(m: Model, glob: string): boolean {
  const hasWildcard = /[*?[\\]/.test(glob);
  if (!hasWildcard && m.code.files.some((f) => f.path === glob)) return false;
  if (glob.split("/").includes("..")) return true;
  const norm = posix.normalize(glob);
  const segs = norm.split("/");
  if (segs.some((s) => s === ".." || s === "node_modules" || (s.startsWith(".") && s !== "."))) return true;
  if (isConfiguredMigrationGlob(m, norm)) return false;
  if (hasEntrypoint(m)) return true;
  if (isInventoriedSourceGlob(norm)) return false;
  return true;
}

/** The digest of the matching scanned set, including an empty set. A partial or incomplete inventory cannot establish that set. */
export function codeWatchDigest(m: Model, glob: string): Digest | null {
  if (!allowedCodeGlob(glob) || entrypointLimitsWatch(m, glob) || inventoryLimitsWatch(m, glob) || m.code.scope.not_examined.length > 0) return null;
  return digest(Object.fromEntries(m.code.files.filter((f) => matchesGlob(f.path, glob)).map((f) => [f.path, f.digest])));
}
