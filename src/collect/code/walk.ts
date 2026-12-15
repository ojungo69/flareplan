import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { FlareplanError } from "../../core/errors.ts";
import { HOME_NAME_OMITTED } from "../../core/home-path.ts";
import { containsHomePath, isSecretsFile, readFileCapped, safePath, splitSafeRelPath } from "../../core/paths.ts";
import { redactField } from "../../core/redact.ts";
import type { Untrusted } from "../../core/schema/actions.ts";
import { type Scope, UNSAFE_CHARS } from "../../core/schema/common.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";
import { type BindingKinds, type ParsedFile, parseSources, type SourceFile, type TypeImportKind } from "./scan.ts";
import type { TypeImportModes } from "./tsconfig.ts";

type NotExamined = Scope["not_examined"];

// Short stable paths are comparison keys. Protect only text that would otherwise be clipped or escaped before output.
const scopePath = (value: string) =>
  value.length > 300 || UNSAFE_RE.test(value) ? redactField(value).slice(0, 300) : value;
export type ResolvedTypeImports = Map<string, Map<TypeImportKind, Map<string, string>>>;

export const WALK_LIMITS = { maxFiles: 5000, maxFileBytes: 1024 * 1024, maxDepth: 50 } as const;
/** Source text held at once (characters): a repository of many files near the per-file cap must not exhaust the heap. */
const MAX_TOTAL_CHARS = 64 * 1024 * 1024;
export const PARSE_TIMEOUT_MS = 20_000;

const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
const CODE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const JS_TO_TS: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
// A code key cannot hold whitespace, '#', a quote, a backtick or an invisible or control character (UNSAFE_CHARS), and must fit 300 characters with its kind and symbol.
const UNSAFE_RE = new RegExp(`[${UNSAFE_CHARS}]`, "u");
const UNKEYABLE = new RegExp(`[\\s#'\`${UNSAFE_CHARS}]`, "u");
const MAX_SCOPE_ITEM = 300;
const KEYABLE = (p: string) => !UNKEYABLE.test(p) && p.length <= 200;

function langOf(path: string): SourceFile["lang"] {
  if (DECLARATION.test(path)) return "dts";
  if (/\.[jt]sx$/.test(path)) return "tsx";
  return /\.[cm]?ts$/.test(path) ? "ts" : "js";
}

/** Why a read failed, as a scope reason. Only FlareplanError and errno errors are expected here. */
function reasonOf(e: unknown): NotExamined[number]["reason"] {
  if (e instanceof FlareplanError) {
    if (e.code === "E_VALIDATION") return "too_large";
    if (e.code === "E_NOT_FOUND") return "not_configured";
    return "outside_root";
  }
  const code = (e as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return "not_configured";
  if (typeof code === "string") return "other";
  throw e;
}

// Files that hold real values (`.dev.vars`, `.dev.vars.staging`, `.env.local`, …): only the two example files are
// read, by exact name (spec §8.1). Matched in lower case, since macOS volumes open `.DEV.VARS` as `.dev.vars`.
const EXAMPLE_FILES = new Set([".dev.vars.example", ".env.example"]);

/** A file under the repo, never through a symlink (spec §8.1); null and a scope entry when it cannot be read. */
export async function readInside(repo: string, rel: string, maxBytes: number, notExamined: NotExamined): Promise<string | null> {
  if (containsHomePath(rel)) {
    notExamined.push({ item: "home-path target omitted", reason: "outside_root" });
    return null;
  }
  // The single read path, so a config `main` or an import cannot point it at a secrets file.
  const name = posix.basename(posix.normalize(rel.replaceAll("\\", "/")));
  // isSecretsFile folds case and NFKC, as a case-insensitive volume opens `.dev.var\u017f` (a long s) as `.dev.vars`.
  if (isSecretsFile(rel) && !EXAMPLE_FILES.has(name)) {
    notExamined.push({ item: rel.slice(0, 300), reason: "other" });
    return null;
  }
  try {
    return await readFileCapped(await safePath(repo, rel), maxBytes);
  } catch (e) {
    notExamined.push({ item: rel, reason: reasonOf(e) });
    return null;
  }
}

const WALK_CAP = /^(.+?) and later files(?: under (.+?))?: (?:file|entry|omission) cap \d+ reached$/;
const UNRESOLVED_ENTRYPOINT = /: unresolved main entrypoint$/;
const UNEXAMINED_CONFIG_MAIN = /#(?:environments\[\d+\]\.)?main$/;

function configMainPath(config: ProjectConfig | null | undefined, item: string): string | null {
  if (!config || !item.startsWith(`${config.file}#`)) return null;
  const suffix = item.slice(config.file.length + 1);
  const env = /^environments\[(\d+)\]\.main$/.exec(suffix);
  const raw = suffix === "main" ? config.main : env ? config.environments[Number(env[1])]?.main : null;
  if (!raw || raw.startsWith("/") || raw.startsWith("\\") || /^[A-Za-z]:/.test(raw)) return null;
  return posix.normalize(posix.join(posix.dirname(config.file), raw));
}

function atOrAfter(file: string, firstSkipped: string): boolean {
  if (firstSkipped === ".") return true;
  const a = file.split("/");
  const b = firstSkipped.split("/");
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!;
  }
  return a.length >= b.length;
}

// The one in-file gap with a text after its line (collect/code/patterns/env-use.ts).
const HOME_NAME_GAP = `: ${HOME_NAME_OMITTED}`;

/** The file an in-file gap names: before `#<function>`, `:<line>`, or `:<line>: home-path binding name omitted`. */
function gapFile(item: string): string {
  const hash = item.indexOf("#");
  if (hash >= 0) return item.slice(0, hash);
  const line = item.endsWith(HOME_NAME_GAP) ? item.slice(0, -HOME_NAME_GAP.length) : item;
  return line.replace(/:\d+$/, "");
}

/**
 * Whether `code.scope.not_examined` leaves `file` unexamined: exact file, parent directory, root ".",
 * walk file/entry/omission cap when the file is absent from `code.files`, or (when `includeInFile`) an in-file gap.
 */
export function isFileNotExamined(
  code: { config?: ProjectConfig | null; files: readonly { path: string }[]; scope: { not_examined: readonly { item: string; reason: string }[] } },
  file: string,
  opts?: { includeInFile?: boolean; skipNotConfigured?: boolean; skipWalkCap?: boolean; skipUnresolvedEntrypoint?: boolean },
): boolean {
  const norm = posix.normalize(file);
  const scanned = code.files.some((f) => f.path === norm);
  const includeInFile = opts?.includeInFile ?? false;
  const skipNotConfigured = opts?.skipNotConfigured ?? false;
  const skipWalkCap = opts?.skipWalkCap ?? false;
  const skipUnresolvedEntrypoint = opts?.skipUnresolvedEntrypoint ?? false;
  const directlyMissing = skipNotConfigured && code.scope.not_examined.some(({ item, reason }) =>
    reason === "not_configured" && (item === norm || (UNEXAMINED_CONFIG_MAIN.test(item) && configMainPath(code.config, item) === norm)),
  );
  return code.scope.not_examined.some(({ item, reason }) => {
    if (skipNotConfigured && reason === "not_configured") {
      return !scanned && !skipUnresolvedEntrypoint && !directlyMissing && UNEXAMINED_CONFIG_MAIN.test(item);
    }
    if (item === "." || norm === item || norm.startsWith(`${item}/`)) return true;
    if (includeInFile && (gapFile(item) === norm || item.startsWith(`${norm}: `))) return true;
    if (!scanned && !skipUnresolvedEntrypoint && (UNRESOLVED_ENTRYPOINT.test(item) || UNEXAMINED_CONFIG_MAIN.test(item))) return true;
    if (!scanned && !skipWalkCap) return walkCapSkips(item, reason, norm);
    return false;
  });
}

/** Whether a walk cap (an entry, file or omission limit) leaves `norm`, which the walk did not read, unexamined. */
function walkCapSkips(item: string, reason: string, norm: string): boolean {
  const cap = WALK_CAP.exec(item);
  if (cap) {
    const [, firstSkipped, under] = cap;
    if (under !== undefined && norm !== under && !norm.startsWith(`${under}/`)) return false;
    return atOrAfter(norm, firstSkipped!);
  }
  return reason === "too_large" && item.includes(" and later files");
}

export interface ListFilesOptions {
  recursive?: boolean;
  maxEntries?: number;
  maxNotExamined?: number;
}

/**
 * Files under `dir` that `accept` takes, skipping dot entries, node_modules and symlinks; at most `max`. A
 * sub-directory whose entry names `skipDir` takes is left out whole. Visited entries and omission notes are also
 * bounded independently of accepted files so huge trees of symlinks or unkeyable names cannot grow unboundedly.
 */
export async function listFiles(
  repo: string,
  dir: string,
  accept: (name: string) => boolean,
  notExamined: NotExamined,
  max: number,
  skipDir: (names: string[]) => boolean = () => false,
  opts: ListFilesOptions = {},
): Promise<string[]> {
  const out: string[] = [];
  const recursive = opts.recursive ?? true;
  const maxEntries = opts.maxEntries ?? Math.max(max * 10, 50_000);
  const maxNotExamined = opts.maxNotExamined ?? 500;
  let capped = false;
  let visited = 0;
  let omissions = 0;
  const under = dir === "." ? "" : ` under ${dir}`;
  const safeUnder = under !== "" && !UNSAFE_RE.test(under) && under.length <= 180 ? under : "";
  const noteCap = (path: string, kind: "file" | "entry" | "omission", limit: number) => {
    const suffix = ` and later files${safeUnder}: ${kind} cap ${limit} reached`;
    const budget = MAX_SCOPE_ITEM - suffix.length;
    let head = ".";
    if (!UNSAFE_RE.test(path) && budget > 0) {
      let cut = path.length <= budget ? path : path.slice(0, budget);
      if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
      if (cut.length > 0) head = cut;
    }
    notExamined.push({ item: `${head}${suffix}`, reason: "too_large" });
    capped = true;
  };
  const pushNote = (path: string, item: string, reason: NotExamined[number]["reason"]): boolean => {
    if (omissions >= maxNotExamined) {
      noteCap(path, "omission", maxNotExamined);
      return false;
    }
    omissions++;
    notExamined.push({ item, reason });
    return true;
  };
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(await safePath(repo, rel), { withFileTypes: true });
    } catch (e) {
      pushNote(rel, rel, reasonOf(e));
      return;
    }
    if (rel !== dir && skipDir(entries.map((e) => e.name))) return;
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (capped) return;
      const path = rel === "." ? e.name : posix.join(rel, e.name);
      // Dot entries hold .dev.vars, .env and .git; none of them is ever read (spec §8.1).
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (visited >= maxEntries) {
        noteCap(path, "entry", maxEntries);
        return;
      }
      visited++;
      // shortcut: every symlink counts as outside the repo, even one that points inside; resolve them if that hides code.
      if (e.isSymbolicLink()) pushNote(path, path, "outside_root");
      else if (e.isDirectory()) {
        if (recursive) await walk(path);
      } else if (e.isFile() && accept(e.name)) {
        if (out.length >= max) {
          // One entry for the rest: the walk stops here, so a huge tree cannot grow the scope without bound.
          noteCap(path, "file", max);
          return;
        } else if (!KEYABLE(path)) pushNote(path, path.slice(0, 300), "other");
        else out.push(path);
      }
    }
  };
  await walk(dir);
  return out;
}

export interface ImportResolution {
  target: string | null;
  notExamined?: NotExamined[number];
}

export interface ImportResolverFs {
  lstat: (path: string) => Promise<Pick<Stats, "isSymbolicLink" | "isDirectory" | "isFile">>;
  readdir: (path: string, opts: { withFileTypes: true }) => Promise<Dirent[]>;
}

type DirStatus = "dir" | "missing" | "unsafe" | "error";
type EntryKind = "file" | "dir" | "symlink" | "other" | "unknown";
type DirEntries = { exact: Map<string, EntryKind>; lower: Set<string> };
type CachedResolution =
  | { target: string }
  | { target: null; noteKind: "none" }
  | { target: null; noteKind: "outside_root"; item: string }
  | { target: null; noteKind: "unresolved" };

const MAX_FS_CONCURRENCY = 64;

function entryKindOf(d: Dirent): EntryKind {
  if (d.isSymbolicLink()) return "symlink";
  if (d.isFile()) return "file";
  if (d.isDirectory()) return "dir";
  if (d.isBlockDevice() || d.isCharacterDevice() || d.isFIFO() || d.isSocket()) return "other";
  return "unknown";
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

/**
 * Walk-scoped import resolver that caches verified directory segments, directory entries, leaf fallback probes,
 * and `(dir, spec)` resolution outcomes, sharing in-flight promises across concurrent lookups.
 */
export function createImportResolver(
  repo: string,
  fsOps: ImportResolverFs = { lstat, readdir },
): { resolveImport: (from: string, spec: string) => Promise<ImportResolution> } {
  const dirStatusCache = new Map<string, Promise<DirStatus>>();
  const dirEntriesCache = new Map<string, Promise<DirEntries | null>>();
  const lstatLeafCache = new Map<string, Promise<boolean | "symlink">>();
  const resolveCache = new Map<string, Promise<CachedResolution>>();

  let activeFs = 0;
  const fsQueue: (() => void)[] = [];
  const withFsLimit = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activeFs >= MAX_FS_CONCURRENCY) {
      await new Promise<void>((resolve) => fsQueue.push(resolve));
    }
    activeFs++;
    try {
      return await fn();
    } finally {
      activeFs--;
      const next = fsQueue.shift();
      if (next) next();
    }
  };

  const verifyDir = (dirParts: readonly string[]): Promise<DirStatus> => {
    if (dirParts.length === 0) return Promise.resolve("dir");
    const key = dirParts.join("/");
    const cached = dirStatusCache.get(key);
    if (cached) return cached;
    const promise = (async (): Promise<DirStatus> => {
      const parentParts = dirParts.slice(0, -1);
      const parentStatus = await verifyDir(parentParts);
      if (parentStatus !== "dir") return parentStatus;
      const parentKey = parentParts.join("/");
      const parentEntriesPromise = dirEntriesCache.get(parentKey);
      if (parentEntriesPromise) {
        const parentEntries = await parentEntriesPromise;
        if (parentEntries) {
          const name = dirParts[dirParts.length - 1]!;
          const kind = parentEntries.exact.get(name);
          if (kind === "dir") return "dir";
          if (kind === "symlink" || kind === "file" || kind === "other") return "unsafe";
          if (kind === undefined && !parentEntries.lower.has(name.toLowerCase())) return "missing";
        }
      }
      try {
        const st = await withFsLimit(() => fsOps.lstat(join(repo, ...dirParts)));
        if (st.isSymbolicLink() || !st.isDirectory()) return "unsafe";
        return "dir";
      } catch (e) {
        return errnoCode(e) === "ENOENT" ? "missing" : "error";
      }
    })();
    dirStatusCache.set(key, promise);
    return promise;
  };

  const getDirEntries = (dirParts: readonly string[]): Promise<DirEntries | null> => {
    const key = dirParts.join("/");
    const cached = dirEntriesCache.get(key);
    if (cached) return cached;
    const promise = (async (): Promise<DirEntries | null> => {
      try {
        const list = await withFsLimit(() => fsOps.readdir(join(repo, ...dirParts), { withFileTypes: true }));
        const exact = new Map<string, EntryKind>();
        const lower = new Set<string>();
        for (const d of list) {
          exact.set(d.name, entryKindOf(d));
          lower.add(d.name.toLowerCase());
        }
        return { exact, lower };
      } catch {
        return null;
      }
    })();
    dirEntriesCache.set(key, promise);
    return promise;
  };

  const lstatLeaf = (parts: readonly string[]): Promise<boolean | "symlink"> => {
    const key = parts.join("/");
    const cached = lstatLeafCache.get(key);
    if (cached) return cached;
    const promise = (async (): Promise<boolean | "symlink"> => {
      try {
        const st = await withFsLimit(() => fsOps.lstat(join(repo, ...parts)));
        if (st.isSymbolicLink()) return "symlink";
        if (st.isFile()) return true;
        if (st.isDirectory()) return false;
        return "symlink";
      } catch {
        return false;
      }
    })();
    lstatLeafCache.set(key, promise);
    return promise;
  };

  const isFile = async (rel: string): Promise<boolean | "symlink"> => {
    let parts: string[];
    try {
      parts = splitSafeRelPath(rel);
    } catch (e) {
      if (e instanceof FlareplanError) return "symlink";
      return false;
    }
    if (parts.length === 0) return false;
    const parentParts = parts.slice(0, -1);
    const parentStatus = await verifyDir(parentParts);
    if (parentStatus === "unsafe") return "symlink";
    if (parentStatus !== "dir") return false;
    const entries = await getDirEntries(parentParts);
    if (!entries) return lstatLeaf(parts);
    const leaf = parts[parts.length - 1]!;
    const kind = entries.exact.get(leaf);
    if (kind === "file") return true;
    if (kind === "dir") return false;
    if (kind === "symlink" || kind === "other") return "symlink";
    if (kind === "unknown" || entries.lower.has(leaf.toLowerCase())) return lstatLeaf(parts);
    return false;
  };

  const resolveRelative = (dir: string, spec: string): Promise<CachedResolution> => {
    const key = `${dir}\0${spec}`;
    const cached = resolveCache.get(key);
    if (cached) return cached;
    const promise = (async (): Promise<CachedResolution> => {
      const base = posix.normalize(posix.join(dir, spec));
      if (base.startsWith("../")) {
        return { target: null, noteKind: "outside_root", item: scopePath(base) };
      }
      const ext = posix.extname(base);
      const isCode = CODE_EXT.includes(ext);
      // A data module (json, wasm, text) that exists: nothing to parse.
      if (!isCode && ext !== "" && (await isFile(base)) === true) return { target: null, noteKind: "none" };
      const candidates = isCode
        ? [base, ...(JS_TO_TS[ext] ?? []).map((e) => base.slice(0, -ext.length) + e)]
        : [...CODE_EXT.map((e) => base + e), ...CODE_EXT.map((e) => `${base}/index${e}`), `${base}.d.ts`];
      for (const c of candidates) {
        const found = await isFile(c);
        if (found === "symlink") {
          return { target: null, noteKind: "outside_root", item: scopePath(c) };
        }
        // A declaration file holds types only: nothing of it runs.
        if (found) return DECLARATION.test(c) ? { target: null, noteKind: "none" } : { target: c };
      }
      return { target: null, noteKind: "unresolved" };
    })();
    resolveCache.set(key, promise);
    return promise;
  };

  /**
   * The repo path a relative import points at: the file itself, `.js` written for a `.ts` source, or an extension
   * or `/index` added. Package imports are not followed; null for those and for data modules (json, wasm, …).
   */
  const resolveImport = async (from: string, spec: string): Promise<ImportResolution> => {
    if (spec !== "." && spec !== ".." && !spec.startsWith("./") && !spec.startsWith("../")) {
      // `#x`, `~/x`, `@/x` and `/x` are never npm packages: path aliases (tsconfig paths, package imports) not followed.
      // shortcut: a workspace package (`@acme/db`) looks like any npm package and is skipped without a note.
      if (/^(?:#|~\/|@\/|\/)/.test(spec)) {
        if (containsHomePath(spec)) {
          return { target: null, notExamined: { item: `${from}: home-path import omitted`.slice(0, 300), reason: "outside_root" } };
        }
        return { target: null, notExamined: { item: scopePath(`${from}: ${redactField(spec)}`), reason: "other" } };
      }
      return { target: null };
    }
    const outcome = await resolveRelative(posix.dirname(from), spec);
    if (outcome.target !== null) return { target: outcome.target };
    if (outcome.noteKind === "outside_root") return { target: null, notExamined: { item: outcome.item, reason: "outside_root" } };
    if (outcome.noteKind === "unresolved") return { target: null, notExamined: { item: scopePath(`${from}: ${redactField(spec)}`), reason: "other" } };
    return { target: null };
  };

  return { resolveImport };
}

const isNonBareSpec = (spec: string) =>
  spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../") || /^(?:#|~\/|@\/|\/)/.test(spec);

/**
 * The Worker's sources, read and parsed: relative imports followed from `entry` (the config's `main`) up to
 * `maxDepth` levels, one parser child per level. Without an entry, every source file under the repo is read.
 */
export async function walkSources(
  repo: string,
  entry: string | readonly string[] | null,
  limits: { maxFiles: number; maxFileBytes: number; maxDepth: number; maxTotalChars?: number },
  bindings: BindingKinds = {},
  resolveTypeImportModes?: (fromFile: string, envIndex?: number) => Promise<TypeImportModes>,
  entryEnvs?: ReadonlyMap<string, readonly number[]>,
  /** Per entrypoint, its config labels and raw text, null where the text must not be shown (showsHomePath). */
  entryLabels?: ReadonlyMap<string, readonly { label: string; raw: string | null }[]>,
): Promise<{
  files: { path: string; text: string }[];
  parsed: ParsedFile[];
  notExamined: NotExamined;
  resolvedImports: Map<string, Map<string, string>>;
  typeImports: ResolvedTypeImports;
  untrusted: Untrusted[];
}> {
  const notExamined: NotExamined = [];
  const untrusted: Untrusted[] = [];
  const files: SourceFile[] = [];
  const parsed: ParsedFile[] = [];
  const resolvedImports = new Map<string, Map<string, string>>();
  const typeImports: ResolvedTypeImports = new Map();
  const parsedByPath = new Map<string, ParsedFile>();
  const cohortEnvs: (readonly number[])[] = [];
  const cohortByKey = new Map<string, number>();
  const internCohort = (rawEnvs: readonly number[]): number => {
    const sorted = rawEnvs.length <= 1 ? [...rawEnvs] : [...new Set(rawEnvs)].sort((a, b) => a - b);
    const key = sorted.join(",");
    const existing = cohortByKey.get(key);
    if (existing !== undefined) return existing;
    const id = cohortEnvs.length;
    cohortEnvs.push(sorted);
    cohortByKey.set(key, id);
    return id;
  };
  const fileCohorts = new Map<string, Set<number>>();
  const propagatedCohorts = new Map<string, Set<number>>();
  const unknownTypeNoted = new Set<string>();
  const unknownTypeSpecs = new Set<string>();
  const seen = new Set<string>();
  let chars = 0;
  const addFileCohort = (file: string, cohortId: number) => {
    (fileCohorts.get(file) ?? fileCohorts.set(file, new Set()).get(file)!).add(cohortId);
  };
  const isSource = (n: string) => SOURCE.test(n) && !DECLARATION.test(n);
  const entries = entry === null ? [] : typeof entry === "string" ? [posix.normalize(entry)] : [...new Set(entry.map((e) => posix.normalize(e)))];
  const hasEntries = entries.length > 0;
  if (hasEntries) {
    for (const e of entries) {
      addFileCohort(e, internCohort(entryEnvs?.get(e) ?? [-1]));
    }
  }
  const resolver = createImportResolver(repo);
  let frontier = hasEntries ? entries : await listFiles(repo, ".", isSource, notExamined, limits.maxFiles);
  for (let depth = 0; frontier.length > 0; depth++) {
    if (depth > limits.maxDepth) {
      for (const p of frontier) notExamined.push({ item: p, reason: "too_deep" });
      break;
    }
    const batch: SourceFile[] = [];
    for (const path of frontier) {
      if (seen.has(path)) continue;
      seen.add(path);
      const labels = depth === 0 && hasEntries ? entryLabels?.get(path) : undefined;
      const entryNotes: NotExamined = [];
      const targetNotes = labels && labels.length > 0 ? entryNotes : notExamined;
      if (files.length + batch.length >= limits.maxFiles) targetNotes.push({ item: path, reason: "too_large" });
      else if (!KEYABLE(path)) targetNotes.push({ item: scopePath(path), reason: "other" });
      else {
        const text = await readInside(repo, path, limits.maxFileBytes, targetNotes);
        if (text !== null && chars + text.length > (limits.maxTotalChars ?? MAX_TOTAL_CHARS)) targetNotes.push({ item: path, reason: "too_large" });
        else if (text !== null) {
          chars += text.length;
          batch.push({ path, text, lang: langOf(path) });
        }
      }
      if (labels && entryNotes.length > 0) {
        for (const { reason } of entryNotes) {
          for (const { label, raw } of labels) {
            notExamined.push({ item: label.slice(0, 300), reason });
            if (raw !== null && !containsHomePath(path)) {
              // Whole, as inspect lists it: buildEnvelope cuts each entry after it redacts it.
              untrusted.push({ source: label, provenance: "observed", text: raw });
            }
          }
        }
      }
    }
    const results = await parseSources(batch, { timeoutMs: PARSE_TIMEOUT_MS, bindings });
    // Inventory scans already include the source files, but still need edges for environment handoffs.
    const specsPerResult = results.map((r) => (hasEntries ? r.imports : [...new Set(r.envCalls?.map((c) => c.spec))]));
    const resolvedBatch = await Promise.all(
      results.map((r, i) => Promise.all(specsPerResult[i]!.map((spec) => resolver.resolveImport(r.path, spec)))),
    );
    for (const [i, r] of results.entries()) {
      files.push(batch[i]!);
      parsed.push(r);
      parsedByPath.set(r.path, r);
      const edges = new Map<string, string>();
      const specs = specsPerResult[i]!;
      const outcomes = resolvedBatch[i]!;
      for (const [j, spec] of specs.entries()) {
        const outcome = outcomes[j]!;
        if (outcome.notExamined) notExamined.push(outcome.notExamined);
        if (outcome.target !== null) edges.set(spec, outcome.target);
      }
      if (edges.size > 0) resolvedImports.set(r.path, edges);
    }
    if (!hasEntries) {
      frontier = [];
      break;
    }
    const work: { file: string; cohortId: number }[] = [];
    for (const r of results) {
      for (const cohortId of fileCohorts.get(r.path) ?? []) work.push({ file: r.path, cohortId });
    }
    const next = new Set<string>();
    while (work.length > 0) {
      const { file, cohortId } = work.pop()!;
      const doneCohorts = propagatedCohorts.get(file) ?? propagatedCohorts.set(file, new Set()).get(file)!;
      if (doneCohorts.has(cohortId)) continue;
      doneCohorts.add(cohortId);
      const pf = parsedByPath.get(file);
      if (!pf) continue;
      const reach = (target: string, cid: number) => {
        addFileCohort(target, cid);
        if (parsedByPath.has(target)) {
          if (!propagatedCohorts.get(target)?.has(cid)) work.push({ file: target, cohortId: cid });
        } else if (!seen.has(target)) {
          next.add(target);
        }
      };
      for (const target of resolvedImports.get(file)?.values() ?? []) reach(target, cohortId);
      const typeSpecs = pf.typeImports?.filter(({ spec }) => isNonBareSpec(spec)) ?? [];
      for (const [kind, specs] of Map.groupBy(typeSpecs, ({ kind }) => kind)) {
        const envs = cohortEnvs[cohortId]!;
        const followEnvs: number[] = [];
        let sawUnknown = false;
        for (const envIdx of envs) {
          const modes = await resolveTypeImportModes?.(file, envIdx >= 0 ? envIdx : undefined);
          const mode = modes?.[kind] ?? "unknown";
          if (mode !== "erase") {
            followEnvs.push(envIdx);
            if (mode === "unknown") sawUnknown = true;
          }
        }
        if (followEnvs.length === 0) continue;
        const byKind = typeImports.get(file) ?? typeImports.set(file, new Map()).get(file)!;
        let edges = byKind.get(kind);
        if (!edges) {
          edges = new Map();
          const outcomes = await Promise.all(specs.map(({ spec }) => resolver.resolveImport(file, spec)));
          for (const [j, { spec }] of specs.entries()) {
            const outcome = outcomes[j]!;
            if (outcome.notExamined) notExamined.push(outcome.notExamined);
            if (outcome.target !== null) edges.set(spec, outcome.target);
          }
          byKind.set(kind, edges);
        }
        if (sawUnknown && edges.size > 0) {
          const label = kind === "inline" ? "inline type import" : "type import";
          const noteKey = `${file}\0${label}`;
          if (!unknownTypeNoted.has(noteKey)) {
            unknownTypeNoted.add(noteKey);
            notExamined.push({ item: `${file}: ${label} erasure unknown`.slice(0, 300), reason: "other" });
          }
          for (const spec of edges.keys()) {
            const specKey = `${file}\0${spec}`;
            if (unknownTypeSpecs.has(specKey)) continue;
            unknownTypeSpecs.add(specKey);
            if (containsHomePath(spec)) continue;
            untrusted.push({
              source: `code ${file}#${label.replaceAll(" ", "_")}`,
              provenance: "observed",
              text: spec,
            });
          }
        }
        const nextCohortId = followEnvs.length === envs.length ? cohortId : internCohort(followEnvs);
        for (const target of edges.values()) reach(target, nextCohortId);
      }
    }
    frontier = [...next];
  }
  // A parsed import alone says nothing about which parameter the scanner actually followed (decision 35).
  const envParams = new Map<string, Map<string, Set<number>>>();
  for (const file of parsed) {
    for (const call of file.envCalls ?? []) {
      const target = resolvedImports.get(file.path)?.get(call.spec);
      if (target && !envParams.has(target)) {
        const names = parsedByPath.get(target)?.exports?.named ?? [];
        envParams.set(target, new Map(names.flatMap((n) => n.envParams ? [[n.exported, new Set(n.envParams)]] : [])));
      }
      if (!target || !envParams.get(target)?.get(call.imported)?.has(call.index)) {
        notExamined.push({ item: call.item, reason: "unresolved_binding_read" });
      }
    }
  }
  untrusted.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  return { files, parsed, notExamined, resolvedImports, typeImports, untrusted };
}
