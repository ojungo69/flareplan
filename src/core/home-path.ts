// Home-path checks, kept free of FlarePlan's other modules: the parser child (collect/code/parse-worker.ts) loads it.
import { homedir } from "node:os";
import { posix } from "node:path";

/**
 * Control (Cc), format (Cf: bidi, zero-width, soft hyphen, Unicode tag characters), unassigned (Cn), line/paragraph
 * separator and default-ignorable characters (variation selectors, Hangul fillers, U+034F: invisible, yet Mn or Lo)
 * (spec §13.2): never in output text or a code key. A class body for a RegExp with the `u` flag. It is kept here, and
 * schema/common.ts re-exports it, so the parser child checks binding names without loading the schemas.
 */
export const UNSAFE_CHARS = "\\p{Cc}\\p{Cf}\\p{Cn}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}";
const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");

const STANDARD_HOME_RE =
  /(?:^|[\s"'=,:;({[]|file:\/\/)(?:\/+(?:Users|home)\/+[^/\s"'\\]+|\/+root(?:\/|$)|[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"']+)/i;
const HOME_NORM = homedir().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

/**
 * Whether a string contains a user home directory path that must never leave the local machine. Output turns line
 * breaks into spaces and drops hidden characters (core/output.ts), so the text it would show is checked too:
 * `/U\u200Bsers/a` shows as `/Users/a`.
 */
export function containsHomePath(value: string): boolean {
  const shown = value.replace(/[\t\n\r]+/g, " ").replace(UNSAFE, "");
  return holdsAsWritten(value) || (shown !== value && holdsAsWritten(shown));
}

function holdsAsWritten(value: string): boolean {
  const slash = value.replaceAll("\\", "/");
  if (STANDARD_HOME_RE.test(value) || STANDARD_HOME_RE.test(slash)) return true;
  if (HOME_NORM.length <= 1 || /^[a-z]:$/.test(HOME_NORM)) return false;
  const norm = slash.toLowerCase();
  for (let pos = norm.indexOf(HOME_NORM); pos >= 0; pos = norm.indexOf(HOME_NORM, pos + 1)) {
    const end = pos + HOME_NORM.length;
    const beforeOk = pos === 0 || /[\s"'=,:;({[/]/.test(norm[pos - 1]!);
    const afterOk = end === norm.length || norm[end] === "/";
    if (beforeOk && afterOk) return true;
  }
  return false;
}

/** Whether a config path is absolute (POSIX `/...`, Windows drive `C:...`, or backslash root `\...`). */
export function isAbsoluteConfigPath(p: string): boolean {
  return p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p);
}

/** Resolves a Wrangler config path against `configDir`, preserving absolute paths rather than joining them under `configDir`. */
export function resolveConfigPath(configDir: string, raw: string | null | undefined): string | null {
  if (!raw) return null;
  if (isAbsoluteConfigPath(raw)) {
    const slash = raw.replaceAll("\\", "/");
    if (/^[A-Za-z]:/.test(slash)) {
      const drive = slash.slice(0, 2);
      const rest = slash.slice(2);
      return `${drive}${posix.normalize(rest || "/")}`;
    }
    return posix.normalize(slash);
  }
  return posix.normalize(posix.join(configDir, raw));
}

// A path without its leading dot segments, from the root: `../Users/a/x` reads as `/Users/a/x`.
const rooted = (p: string) => `/${p.replace(/^(?:\.{1,2}[\\/])+/, "")}`;

/**
 * Whether a config string, a key or a value, holds a home path: such a string is never read (decision 21 of
 * docs/superpowers/specs/2026-12-11-home-path-decisions.md). So is a binding name the code reads off the env. A path
 * field, given the config's directory, is also checked resolved against it and, when it climbs out of the repository,
 * rooted, so `../Users/a/x` counts. A path that stays inside the repository is never rooted: `users/src/index.ts`
 * there names a directory of the repository, and reading it as a home would leave the Worker's entrypoint unread.
 */
export function holdsHomePath(value: string, configDir?: string): boolean {
  if (containsHomePath(value)) return true;
  // A key or a name is joined into labels with "." and "#" (wrangler.jsonc#env.<name>.main), where a home path right
  // after one is easy to miss: it is read as it reads there.
  if (configDir === undefined) return containsHomePath(value.replace(/[.#]/g, " "));
  // A backslash may be a separator (Windows), so `..\Users\a` climbs out as `../Users/a` does.
  const resolved = resolveConfigPath(configDir, value.replaceAll("\\", "/"));
  if (resolved === null) return false;
  if (containsHomePath(resolved)) return true;
  const climbsOut = resolved === ".." || resolved.startsWith("../");
  return climbsOut && (containsHomePath(rooted(value)) || containsHomePath(rooted(resolved)));
}

/**
 * Whether a config path, shown as text, would spell a home path: as holdsHomePath, and rooted even inside the
 * repository, so `./Users/a/../../src/x.ts` is read (it is `src/x.ts`) but its text is never shown.
 */
export const showsHomePath = (value: string, configDir: string): boolean => holdsHomePath(value, configDir) || containsHomePath(rooted(value));
