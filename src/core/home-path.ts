// Home-path checks, kept free of FlarePlan's other modules: the parser child (collect/code/parse-worker.ts) loads it.
import { homedir } from "node:os";
import { join, posix } from "node:path";

/**
 * Control (Cc), format (Cf: bidi, zero-width, soft hyphen, Unicode tag characters), unassigned (Cn), line/paragraph
 * separator and default-ignorable characters (variation selectors, Hangul fillers, U+034F: invisible, yet Mn or Lo)
 * (spec §13.2): never in output text or a code key. A class body for a RegExp with the `u` flag. It is kept here, and
 * schema/common.ts re-exports it, so the parser child checks binding names without loading the schemas.
 */
export const UNSAFE_CHARS = String.raw`\p{Cc}\p{Cf}\p{Cn}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}`;
const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
const UNSAFE_NO_WS = new RegExp(String.raw`(?![\t\n\r])[${UNSAFE_CHARS}]`, "gu");
/** The text output shows for `value`: line breaks as spaces, hidden characters dropped (core/output.ts). */
const shownForm = (value: string) => value.replace(/[\t\n\r]+/g, " ").replace(UNSAFE, "");
/** The text the Markdown and HTML reports show for `value`: every hidden character as a space (report/report.ts). */
const spacedForm = (value: string) => value.replace(UNSAFE, " ");
/** `value` with "/" as its one separator, in runs of one, so no run of separators makes a match backtrack. */
function oneSlash(value: string, runs?: Set<number>): string {
  let dropped = 0;
  return value.replaceAll("\\", "/").replace(/\/{2,}/g, (run, at: number) => {
    runs?.add(at - dropped);
    dropped += run.length - 1;
    return "/";
  });
}

/** Collapse runs before trimming a single trailing separator or building a path matcher. */
export const normalizeHome = (home: string): string => oneSlash(home).replace(/\/$/, "");

// What may follow a home: the end, a separator, a space or a closing delimiter; `/rooted` is no home.
const HOME_END = String.raw`(?=$|[\/\s"'=,:;#(){}[\]<>|])`;
// The home forms after a boundary, on text oneSlash made: one body, so key and value checks never disagree on what a
// home looks like.
const USER = String.raw`(?!\.{1,2}(?:$|[/\s"']))[^/\s"']+`;
const HOME_BODY = String.raw`(?:\/(?:Users|home)\/${USER}|\/root${HOME_END}|[A-Za-z]:\/Users\/${USER})`;
const AFTER_SEPARATOR_RUN = new RegExp(HOME_BODY, "iy");
const homeRe = (boundary: string) => new RegExp(String.raw`(?:^|[\s"'=,:;({[${boundary}]|file:\/)${HOME_BODY}`, "i");
// The same boundaries around a custom home directory.
const BEFORE_HOME = /[\s"'=,:;({[/]/;
const KEY_BEFORE_HOME = /[\s"'=,:;({[/.#]/;
const AFTER_HOME = /[/\s"'=,:;#(){}[\]<>|]/;
const STANDARD_HOME_RE = homeRe("");
// Keys and names are joined into labels with "." and "#" (wrangler.jsonc#env.<name>.main): there, both end a word too.
const KEY_HOME_RE = homeRe(".#");

/**
 * The scan gap's text for a binding the code reads off the env by a name that holds a home path, after `<file>:<line>: `.
 * Unlike a computed `env[x]`, a rename fixes it, so binding.declared-vs-used asks for one (decision 21).
 */
export const HOME_NAME_OMITTED = "home-path binding name omitted";

let homeSet: string | null = null;

/**
 * Sets the home directory the checks use in place of this process's own, or with null goes back to it. The parser child
 * runs without HOME, so its own may not be its parent's (or may not exist): the parent sends its home in each request.
 */
export function setHome(home: string | null): void {
  homeSet = home;
}

/** The home directory the checks use: the one set, else this process's own, read each time ("" when it has none). */
export function currentHome(): string {
  if (homeSet !== null) return homeSet;
  try {
    return homedir();
  } catch {
    // No HOME and no passwd entry for the user (a container run with an arbitrary --user): no home to leak.
    return "";
  }
}

/** Expands a leading `~/` or `~\` against `currentHome()`; leaves `~otheruser/` and other paths untouched. */
export function expandHomePath(file: string): string {
  if (!file.startsWith("~/") && !file.startsWith("~\\")) return file;
  const home = currentHome();
  return home ? join(home, file.slice(2)) : file;
}

/**
 * Whether a string contains a user home directory path that must never leave the local machine. Output turns line
 * breaks into spaces and drops hidden characters (core/output.ts), so the text it would show is checked too:
 * `/U\u200Bsers/a` shows as `/Users/a`.
 */
export function containsHomePath(value: string): boolean {
  return containsIn(value, false);
}

/** Decode legacy code-key escapes only to decide whether the original field can be shown. */
export function hidesHomePath(value: string): boolean {
  if (holdsHomePath(value)) return true;
  if (!value.includes("$")) return false;
  const visible = value.replace(UNSAFE, "");
  return holdsHomePath(visible.replace(/\$u([0-9a-f]{4})/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16))));
}

/**
 * containsHomePath, where in a key or a name "." and "#" also end a word. Each form output can show is checked: as
 * written; with line breaks as spaces and hidden characters dropped (JSON output); with every control character dropped
 * too (JSON output's last redaction pass); and with hidden characters as spaces (the reports). One pass each.
 */
function containsIn(value: string, key: boolean): boolean {
  if (!/[\\/]/.test(value)) return false;
  const home = currentHome();
  if (holdsAsWritten(value, key, home)) return true;
  if (value.search(UNSAFE) === -1) return false;
  return [shownForm(value), value.replace(UNSAFE, ""), spacedForm(value), value.replace(UNSAFE_NO_WS, "")]
    .some((form) => form !== value && holdsAsWritten(form, key, home));
}

function holdsAsWritten(value: string, key: boolean, rawHome: string): boolean {
  const runs = new Set<number>();
  const norm = oneSlash(value.toLowerCase(), runs);
  if ((key ? KEY_HOME_RE : STANDARD_HOME_RE).test(norm)) return true;
  // A run can mark the start of a home and a second run can separate two of its components.
  for (const start of runs) {
    AFTER_SEPARATOR_RUN.lastIndex = start;
    if (AFTER_SEPARATOR_RUN.test(norm)) return true;
  }
  const home = normalizeHome(rawHome).toLowerCase();
  if (home.length <= 1 || /^[a-z]:$/.test(home)) return false;
  const before = key ? KEY_BEFORE_HOME : BEFORE_HOME;
  return homeAt(norm, home, before, runs);
}

/** Whether `home` is in `lower` as a whole path: after a boundary, and before a separator, a delimiter or the end. */
function homeAt(lower: string, home: string, before: RegExp, runs: Set<number>): boolean {
  for (let pos = lower.indexOf(home); pos >= 0; pos = lower.indexOf(home, pos + 1)) {
    const end = pos + home.length;
    if ((pos === 0 || runs.has(pos) || before.test(lower[pos - 1]!)) && (end === lower.length || AFTER_HOME.test(lower[end]!))) return true;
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
// Rooted as written (a home may hold a hidden character itself) and as output shows it (`.\u200B./Users/a`).
const rootedHolds = (p: string) => containsHomePath(rooted(p)) || containsHomePath(rooted(shownForm(p)));

/**
 * Whether a config string, a key or a value, holds a home path: such a string is never read (decision 21 of
 * docs/superpowers/specs/2026-12-11-home-path-decisions.md). So is a binding name the code reads off the env. A path
 * field, given the config's directory, is also checked resolved against it and, when it climbs out of the repository,
 * rooted, so `../Users/a/x` counts. A path that stays inside the repository is never rooted: `users/src/index.ts`
 * there names a directory of the repository, and reading it as a home would leave the Worker's entrypoint unread.
 */
export function holdsHomePath(value: string, configDir?: string): boolean {
  // A key or a name is joined into labels with "." and "#" (wrangler.jsonc#env.<name>.main), where a home path right
  // after one is easy to miss: there both end a word, in one pass (a home may hold a dot itself).
  if (configDir === undefined) return containsIn(value, true);
  if (containsHomePath(value)) return true;
  // Output drops hidden characters, so `.\u200B./Users/a` shows as `../Users/a`: the shown spelling is checked too.
  const shown = shownForm(value);
  return pathHolds(value, configDir) || (shown !== value && pathHolds(shown, configDir));
}

function pathHolds(value: string, configDir: string): boolean {
  // A backslash may be a separator (Windows: `..\Users\a` climbs out as `../Users/a` does) or part of a name (POSIX:
  // `x\y/../..` climbs out of the repository): both readings are resolved.
  return [value.replaceAll("\\", "/"), value].some((reading) => resolvedHolds(value, resolveConfigPath(configDir, reading)));
}

function resolvedHolds(value: string, resolved: string | null): boolean {
  if (resolved === null) return false;
  if (containsHomePath(resolved)) return true;
  const climbsOut = resolved === ".." || resolved.startsWith("../");
  return climbsOut && (rootedHolds(value) || rootedHolds(resolved));
}

// A path that starts with a dot segment, as written or as output shows it.
const DOT_START = /^\.{1,2}[\\/]/;

// One separator for each run, so a leading `..//..` is stripped whole when the path is rooted (`..//../Users/a`).
const oneSeparator = (p: string) => p.replace(/[\\/]{2,}/g, "/");
/** rootedHolds, for display: separator runs collapsed first, as written and as output shows it. */
const rootedShows = (p: string) => rootedHolds(oneSeparator(p)) || rootedHolds(oneSeparator(shownForm(p)));

const showsAsWritten = (value: string, configDir: string): boolean =>
  holdsHomePath(value, configDir) || ((DOT_START.test(value) || DOT_START.test(shownForm(value))) && rootedShows(value));

/**
 * Whether a config path, shown as text, would spell a home path: as holdsHomePath, and also, for a path that starts
 * with a dot segment, rooted, so `./Users/a/../../src/x.ts` is read (it is `src/x.ts`) but its text is never shown.
 * Any other path inside the repository shows as written: `home/index.ts` names the repository's home/ directory. Also
 * checked with every control character dropped, as JSON output's last redaction pass may print it (core/output.ts).
 */
export const showsHomePath = (value: string, configDir: string): boolean =>
  showsAsWritten(value, configDir) || showsAsWritten(value.replace(UNSAFE, ""), configDir);
