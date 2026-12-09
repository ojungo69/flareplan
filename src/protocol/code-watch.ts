import { matchesGlob, posix } from "node:path";
import { configEntrypoints, resolveConfigPath } from "../collect/code/snapshot.ts";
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

/** Normalizes a literal repo-relative file path (stripping leading `./`, redundant `/` and `.`, resolving in-repo `..`, rejecting root escapes). */
export function normalizeCodePath(file: string): string | null {
  if (!file || file.startsWith("/")) return null;
  const stack: string[] = [];
  for (const seg of file.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.pop() === undefined) return null;
      continue;
    }
    stack.push(seg);
  }
  return stack.length === 0 ? null : stack.join("/");
}

/** Normalizes a repo-relative code watch glob, resolving in-repo `..` over literal non-excluded segments and rejecting escapes. */
export function normalizeCodeGlob(glob: string): string | null {
  if (!glob || glob.startsWith("/")) return null;
  const stack: string[] = [];
  for (const seg of glob.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      const prev = stack.pop();
      if (prev === undefined || /[*?[\\]/.test(prev) || segmentMayMatchExcluded(prev)) return null;
      continue;
    }
    stack.push(seg);
  }
  return stack.length === 0 ? null : stack.join("/");
}

/** Only a whole path segment is a globstar. Every other star counts toward the backtracking limit. */
export function allowedCodeGlob(glob: string): boolean {
  return !/[{}]|[@!+*?]\(/.test(glob) && glob.split("/").filter((part) => part !== "**").join("/").split("*").length <= 4;
}

export function matchesCodeGlob(file: string, glob: string): boolean {
  const normFile = normalizeCodePath(file);
  const normGlob = normalizeCodeGlob(glob);
  return normFile !== null && normGlob !== null && allowedCodeGlob(normGlob) && matchesGlob(normFile, normGlob);
}

/** Whether a glob segment can match a dot-prefixed entry skipped by `listFiles` (e.g. `.foo`, `\\.foo`, `[.]foo`). */
function segmentMayMatchDot(s: string): boolean {
  if (s === ".") return false;
  if (s.startsWith(".") || s.startsWith("\\.")) return true;
  if (!s.startsWith("[")) return false;
  let i = 1;
  if (s[i] === "!" || s[i] === "^") return true;
  if (s[i] === "]") i++;
  let close = -1;
  for (; i < s.length; i++) {
    if (s[i] === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (s[i] === "]") {
      close = i;
      break;
    }
  }
  if (close < 0) return true;
  const atom = s.slice(0, close + 1);
  return matchesGlob(".", atom) || atom.includes(".");
}

/** Whether a glob segment explicitly targets an entry `listFiles` skips (`..`, dot entries, or `node_modules`). */
function segmentMayMatchExcluded(s: string): boolean {
  if (s === "." || s === "**") return false;
  if (s === ".." || s === "node_modules") return true;
  if (segmentMayMatchDot(s)) return true;
  if (!s.includes("*") && matchesGlob("node_modules", s)) return true;
  return false;
}

function isInventoriedMigrationWatch(m: Model, glob: string): boolean {
  const norm = normalizeCodeGlob(glob);
  if (norm === null) return false;
  const segs = norm.split("/");
  if (segs.some(segmentMayMatchExcluded)) return false;
  return isConfiguredMigrationGlob(m, norm);
}

/**
 * A scan rooted at any Wrangler entrypoint (top-level or per-environment `main`) can establish a named file, not a matching set,
 * except for direct-child `*.sql` migration globs which `readMigrations` collects independently of `main`.
 */
export function entrypointLimitsWatch(m: Model, glob: string): boolean {
  const norm = normalizeCodeGlob(glob);
  if (norm === null) return hasEntrypoint(m);
  if (isInventoriedMigrationWatch(m, glob)) return false;
  return hasEntrypoint(m) && (/[*?[\\]/.test(norm) || !m.code.files.some((f) => f.path === norm));
}

function migrationDirs(m: Model): Set<string> {
  const dirs = new Set<string>();
  if (!m.config) return dirs;
  const configDir = posix.dirname(m.config.file);
  for (const env of m.config.environments) {
    const hidden = env.unresolved.some((u) => u.key === "d1_databases");
    for (const b of env.bindings) {
      if (b.type !== "d1" || hidden || b.migrations_pattern) continue;
      const norm = resolveConfigPath(configDir, b.migrations_dir ?? DEFAULT_MIGRATIONS_DIR);
      if (norm === null) continue;
      dirs.add(norm === "/" ? "/" : norm.replace(/\/+$/, "") || ".");
    }
  }
  return dirs;
}

function isConfiguredMigrationGlob(m: Model, norm: string): boolean {
  if (!norm.endsWith(".sql") || norm.includes("**")) return false;
  const dir = posix.dirname(norm);
  const base = posix.basename(norm);
  if (segmentMayMatchExcluded(base) || /[*?[\\]/.test(dir)) return false;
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
  const norm = normalizeCodeGlob(glob);
  if (norm === null) return true;
  const hasWildcard = /[*?[\\]/.test(norm);
  if (!hasWildcard && m.code.files.some((f) => f.path === norm)) return false;
  const segs = norm.split("/");
  if (segs.some(segmentMayMatchExcluded)) return true;
  if (isConfiguredMigrationGlob(m, norm)) return false;
  if (hasEntrypoint(m)) return true;
  if (isInventoriedSourceGlob(norm)) return false;
  return true;
}

export const CODE_GLOBS_VERSION = 2 as const;

/**
 * Whether a normalized glob matches the exact same set of normalized repo-relative paths as raw `node:path`
 * `matchesGlob` on `glob`: leading `.` / `/`, trailing `/` / `.`, and `..` that strips the root before `**` change
 * `matchesGlob` semantics, whereas repeated `/` or interior `/./` or non-leading `x/..` do not.
 */
function legacyGlobMatchesNormalized(glob: string, norm: string): boolean {
  if (glob === norm) return true;
  if (!allowedCodeGlob(glob)) return false;
  const segs = glob.split("/");
  if (segs[0] === "" || segs[0] === ".") return false;
  const last = segs.at(-1);
  if (last === "" || last === ".") return false;
  if ((norm === "**" || norm.startsWith("**/")) && segs[0] !== "**") return false;
  return true;
}

/** Whether a recorded `code_globs` entry was computed with a pre-normalization matcher whose results differ for `glob`. */
export function isLegacyIncompatibleCodeGlob(
  deps: { code_globs?: Record<string, Digest | null>; code_globs_version?: number },
  glob: string,
): boolean {
  if (!deps.code_globs || !Object.hasOwn(deps.code_globs, glob)) return false;
  const norm = normalizeCodeGlob(glob);
  return norm !== null && deps.code_globs_version !== CODE_GLOBS_VERSION && !legacyGlobMatchesNormalized(glob, norm);
}

/** Recorded baseline digest for `glob` when compatible with current normalized matching; null if missing or legacy-incompatible. */
export function comparableCodeGlobBaseline(
  deps: { code_globs?: Record<string, Digest | null>; code_globs_version?: number },
  glob: string,
): Digest | null {
  if (!deps.code_globs || !Object.hasOwn(deps.code_globs, glob)) return null;
  if (isLegacyIncompatibleCodeGlob(deps, glob)) return null;
  return deps.code_globs[glob] ?? null;
}

/** The digest of the matching scanned set, including an empty set. A partial or incomplete inventory cannot establish that set. */
export function codeWatchDigest(m: Model, glob: string): Digest | null {
  const norm = normalizeCodeGlob(glob);
  if (norm === null || !allowedCodeGlob(norm) || entrypointLimitsWatch(m, glob) || inventoryLimitsWatch(m, glob) || m.code.scope.not_examined.length > 0) return null;
  return digest(Object.fromEntries(m.code.files.filter((f) => matchesGlob(f.path, norm)).map((f) => [f.path, f.digest])));
}
