import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { type Digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { containsHomePath, isSecretsFile, readFileCapped, safePath, showsHomePath } from "../../core/paths.ts";
export { containsHomePath } from "../../core/paths.ts";
import type { Untrusted } from "../../core/schema/actions.ts";
import { RelPath, type Scope } from "../../core/schema/common.ts";
import type { EnvTsconfig } from "../config/normalize.ts";
import { readJsonc } from "../config/read.ts";
import { bracketDepth, type TypeImportKind } from "./scan.ts";

type TypeImportMode = "preserve" | "erase" | "unknown";
export type TypeImportModes = Readonly<Record<TypeImportKind, TypeImportMode>>;
const UNKNOWN_MODES: TypeImportModes = { inline: "unknown", inferred: "unknown", implicit: "unknown" };

const MAX_TSCONFIG_BYTES = 256 * 1024;
const MAX_BRACKET_DEPTH = 1000;
const MAX_TSCONFIG_DEPTH = 16;
const MAX_TSCONFIG_FILES = 64;
const MAX_TSCONFIG_STEPS = 256;
const MAX_TSCONFIG_UNTRUSTED = 64;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isAbsoluteConfigPath = (p: string) => p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p);

const pathSegments = (rel: string): string[] =>
  process.platform === "win32" ? posix.normalize(rel.replaceAll("\\", "/")).split("/") : posix.normalize(rel).split(/[\\/]/);

const hasSecretSegment = (rel: string): boolean =>
  pathSegments(rel).some((seg) => seg !== "" && seg !== "." && isSecretsFile(seg));

const isRecordablePath = (rel: string): boolean => RelPath.safeParse(rel).success && rel.length <= 300;

function resolveRelTarget(baseDir: string, raw: string): string | null {
  // A string that holds a home path is not read (decision 21), though `..` would erase the home from the path it names.
  if (raw.includes("\0") || isAbsoluteConfigPath(raw) || containsHomePath(raw)) return null;
  const target = process.platform === "win32" ? raw.replaceAll("\\", "/") : raw;
  const joined = posix.normalize(baseDir === "." ? target : posix.join(baseDir, target));
  // A target that spells a home path is not read (decision 21), as walk.ts does for an import.
  if (joined === ".." || joined.startsWith("../") || containsHomePath(joined)) return null;
  return joined;
}

function agreeMode(a: TypeImportMode, b: TypeImportMode): TypeImportMode {
  return a === b ? a : "unknown";
}

type TriOpt = "unset" | "true" | "false" | "unknown";
type OptionResolve = {
  verbatim: TriOpt;
  importsNotUsed: TriOpt;
  preserveValues: TriOpt;
};

const UNKNOWN_OPTS: OptionResolve = { verbatim: "unknown", importsNotUsed: "unknown", preserveValues: "unknown" };
const UNSET_OPTS: OptionResolve = { verbatim: "unset", importsNotUsed: "unset", preserveValues: "unset" };
const applyOpt = (prev: TriOpt, next: TriOpt): TriOpt => (next === "unset" ? prev : next);
const applyOptions = (prev: OptionResolve, next: OptionResolve): OptionResolve => ({
  verbatim: applyOpt(prev.verbatim, next.verbatim),
  importsNotUsed: applyOpt(prev.importsNotUsed, next.importsNotUsed),
  preserveValues: applyOpt(prev.preserveValues, next.preserveValues),
});

function inlineModeOfOptions(opts: OptionResolve): TypeImportMode {
  if (opts.verbatim === "true") return "preserve";
  if (opts.verbatim === "unknown") return "unknown";
  if (opts.verbatim === "false") {
    return opts.importsNotUsed === "unset" || opts.importsNotUsed === "false" ? "erase" : "unknown";
  }
  if (opts.importsNotUsed === "true") return "preserve";
  if (opts.importsNotUsed === "unknown") return "unknown";
  return "erase";
}

function modesOfOptions(opts: OptionResolve): TypeImportModes {
  const inline = inlineModeOfOptions(opts);
  let inferred = inline;
  if (opts.preserveValues === "true") inferred = "preserve";
  else if (inline === "erase" && opts.preserveValues === "unknown") inferred = "unknown";
  return { inline, inferred, implicit: inferred === "preserve" ? "preserve" : "unknown" };
}

type NotExaminedEntry = Scope["not_examined"][number];
type ProbeResult = { status: "missing" } | { status: "file" } | { status: "unreadable"; reason: NotExaminedEntry["reason"] };

/**
 * Safely reads `tsconfig.json` and its `extends` chain per environment (ignoring TypeScript project `references`,
 * which esbuild/Wrangler never inherit into runtime compilation) without running user code or following symlinks,
 * deciding whether imports used only as types are preserved at runtime, erased, or
 * unknown. Never opens secret files, never leaks raw external config strings into `not_examined`, omits home paths
 * from `untrusted[]`, and never exceeds bounded DAG traversal work.
 */
export function createInlineTypeResolver(
  repo: string,
  configDir: string,
  envTsconfigs?: readonly EnvTsconfig[],
  configFile?: string,
  probedDirs?: Set<string>,
): {
  modeFor(fromFile: string): Promise<TypeImportModes>;
  modeForEnv(envIndex: number, fromFile: string): Promise<TypeImportModes>;
  readFiles(): { path: string; digest: Digest; parsed: boolean }[];
  notExamined(): NotExaminedEntry[];
  untrusted(): Untrusted[];
} {
  const filesRead = new Map<string, { digest: Digest; parsed: boolean }>();
  const notExaminedList: NotExaminedEntry[] = [];
  const notedKeys = new Set<string>();
  const untrustedList: Untrusted[] = [];
  const untrustedKeys = new Set<string>();
  const probeCache = new Map<string, Promise<ProbeResult>>();
  const parsedCache = new Map<string, Promise<Record<string, unknown> | null>>();
  const optionsCache = new Map<string, OptionResolve>();
  const dirCache = new Map<string, Promise<TypeImportModes>>();
  const envCache = new Map<number, Promise<TypeImportModes>>();
  let steps = 0;

  const recordParentDir = (rel: string) => {
    if (!probedDirs || rel.includes("\0")) return;
    const dir = posix.dirname(posix.normalize(rel.replaceAll("\\", "/")));
    if (dir === "" || dir === ".") {
      probedDirs.add(".");
      return;
    }
    if (dir === ".." || dir.startsWith("../") || dir.startsWith("/") || /^[A-Za-z]:/.test(dir)) return;
    probedDirs.add(dir);
  };

  const note = (item: string, reason: NotExaminedEntry["reason"]) => {
    const truncated = item.slice(0, 300);
    const key = `${truncated}\0${reason}`;
    if (notedKeys.has(key)) return;
    notedKeys.add(key);
    notExaminedList.push({ item: truncated, reason });
  };

  // `dir`: the directory a path in `rawValue` is relative to. Such a path is not listed when it shows as a home path,
  // even through a leading `..` (decision 21).
  const noteUntrusted = (source: string, rawValue: string, dir?: string) => {
    if (untrustedList.length >= MAX_TSCONFIG_UNTRUSTED) return;
    if (dir === undefined ? containsHomePath(rawValue) : showsHomePath(rawValue, dir)) return;
    const src = source.slice(0, 200);
    const text = rawValue.slice(0, 300);
    const key = `${src}\0${text}`;
    if (untrustedKeys.has(key)) return;
    untrustedKeys.add(key);
    untrustedList.push({ source: src, provenance: "observed", text });
  };

  const consumeStep = (item: string): boolean => {
    if (steps >= MAX_TSCONFIG_STEPS) {
      note(item, "too_large");
      return false;
    }
    steps++;
    return true;
  };

  const fsReason = (e: unknown): NotExaminedEntry["reason"] => {
    if (e instanceof FlareplanError) {
      if (e.code === "E_VALIDATION") return "too_large";
      if (e.code === "E_SYMLINK" || e.code === "E_OUT_OF_ROOT") return "outside_root";
      return "other";
    }
    if (typeof (e as NodeJS.ErrnoException | null)?.code === "string") return "other";
    throw e;
  };

  const probeFile = (rel: string): Promise<ProbeResult> => {
    const cached = probeCache.get(rel);
    if (cached) return cached;
    recordParentDir(rel);
    const p = (async (): Promise<ProbeResult> => {
      if (hasSecretSegment(rel)) return { status: "unreadable", reason: "other" };
      try {
        const real = await safePath(repo, rel);
        if (!(await lstat(real)).isFile()) return { status: "missing" };
        if (!isRecordablePath(rel)) return { status: "unreadable", reason: "other" };
        return { status: "file" };
      } catch (e) {
        if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return { status: "missing" };
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return { status: "missing" };
        return { status: "unreadable", reason: fsReason(e) };
      }
    })();
    probeCache.set(rel, p);
    return p;
  };

  const readTsconfigObj = (rel: string, diagLoc?: string): Promise<Record<string, unknown> | null> => {
    recordParentDir(rel);
    if (hasSecretSegment(rel) || !isRecordablePath(rel)) {
      note(diagLoc ?? "tsconfig", "other");
      return Promise.resolve(null);
    }
    const cached = parsedCache.get(rel);
    if (cached) return cached;
    if (parsedCache.size >= MAX_TSCONFIG_FILES) {
      note(diagLoc ?? rel, "too_large");
      return Promise.resolve(null);
    }
    const work = (async (): Promise<Record<string, unknown> | null> => {
      let text: string;
      try {
        const real = await safePath(repo, rel);
        text = await readFileCapped(real, MAX_TSCONFIG_BYTES);
      } catch (e) {
        note(rel, fsReason(e));
        return null;
      }
      const d = digestText(text);
      if (bracketDepth(text) > MAX_BRACKET_DEPTH) {
        filesRead.set(rel, { digest: d, parsed: false });
        note(rel, "too_deep");
        return null;
      }
      const parsed = readJsonc(text);
      if (parsed.errors.length > 0 || !isObj(parsed.value)) {
        filesRead.set(rel, { digest: d, parsed: false });
        note(rel, "unsupported_syntax");
        return null;
      }
      filesRead.set(rel, { digest: d, parsed: true });
      return parsed.value;
    })();
    parsedCache.set(rel, work);
    return work;
  };

  const resolveExtendSpec = async (
    fromDir: string,
    spec: string,
    loc: string,
  ): Promise<{ file: string | null; unreadable: boolean }> => {
    if (!consumeStep(loc)) return { file: null, unreadable: true };
    if (spec.includes("\0") || isAbsoluteConfigPath(spec)) {
      note(loc, "outside_root");
      noteUntrusted(loc, spec, fromDir);
      return { file: null, unreadable: true };
    }
    if (spec !== "." && spec !== ".." && !spec.startsWith("./") && !spec.startsWith("../")) {
      note(loc, "other");
      noteUntrusted(loc, spec, fromDir);
      return { file: null, unreadable: true };
    }
    const base = resolveRelTarget(fromDir, spec);
    if (base === null) {
      note(loc, "outside_root");
      noteUntrusted(loc, spec, fromDir);
      return { file: null, unreadable: true };
    }
    // A candidate that spells a home path is not probed, and the ones after it neither: the target is not read.
    const all = base.endsWith(".json") ? [base] : [base, `${base}.json`, posix.join(base, "tsconfig.json")];
    const home = all.findIndex((cand) => containsHomePath(cand));
    const candidates = home < 0 ? all : all.slice(0, home);
    for (const cand of candidates) {
      const probed = await probeFile(cand);
      if (probed.status === "file") return { file: cand, unreadable: false };
      if (probed.status === "unreadable") {
        note(loc, probed.reason);
        noteUntrusted(loc, spec, fromDir);
        return { file: null, unreadable: true };
      }
    }
    note(loc, home < 0 ? "other" : "outside_root");
    noteUntrusted(loc, spec, fromDir);
    return { file: null, unreadable: true };
  };

  const resolveOptions = async (
    file: string,
    stack: Set<string>,
    depth: number,
    diagLoc?: string,
  ): Promise<{ res: OptionResolve; cacheable: boolean }> => {
    const cached = optionsCache.get(file);
    if (cached) return { res: cached, cacheable: true };
    const gapOut = (cacheable: boolean) => ({
      res: { ...UNKNOWN_OPTS },
      cacheable,
    });
    if (depth > MAX_TSCONFIG_DEPTH || stack.has(file)) {
      note(file, "too_deep");
      return gapOut(false);
    }
    if (!consumeStep(file)) return gapOut(false);
    stack.add(file);
    try {
      const obj = await readTsconfigObj(file, diagLoc);
      if (!obj) return gapOut(false);
      const dir = posix.dirname(file);

      let cacheable = true;
      let inherited: OptionResolve = { ...UNSET_OPTS };
      if (Object.hasOwn(obj, "extends")) {
        const ext = obj.extends;
        const specs = typeof ext === "string" ? [ext] : Array.isArray(ext) && ext.every((x) => typeof x === "string") ? (ext as string[]) : null;
        if (!specs) {
          inherited = applyOptions(inherited, UNKNOWN_OPTS);
          note(`${file}#extends`, "unsupported_syntax");
        } else {
          for (const [i, spec] of specs.entries()) {
            const extLoc = Array.isArray(ext) ? `${file}#extends[${i}]` : `${file}#extends`;
            const target = await resolveExtendSpec(dir, spec, extLoc);
            if (!target.file || target.unreadable) {
              cacheable = false;
              inherited = applyOptions(inherited, UNKNOWN_OPTS);
              if (steps >= MAX_TSCONFIG_STEPS) break;
              continue;
            }
            const baseOut = await resolveOptions(target.file, stack, depth + 1, extLoc);
            if (!baseOut.cacheable) cacheable = false;
            inherited = applyOptions(inherited, baseOut.res);
          }
        }
      }

      let out: OptionResolve = { ...inherited };
      if (Object.hasOwn(obj, "compilerOptions")) {
        if (!isObj(obj.compilerOptions)) {
          out = { ...UNKNOWN_OPTS };
          note(`${file}#compilerOptions`, "unsupported_syntax");
        } else {
          const co = obj.compilerOptions;
          if (Object.hasOwn(co, "verbatimModuleSyntax")) {
            if (co.verbatimModuleSyntax === true) out.verbatim = "true";
            else if (co.verbatimModuleSyntax === false) out.verbatim = "false";
            else {
              out.verbatim = "unknown";
              note(`${file}#compilerOptions.verbatimModuleSyntax`, "unsupported_syntax");
            }
          }
          if (Object.hasOwn(co, "importsNotUsedAsValues")) {
            // esbuild treats both "preserve" and "error" identically as preserving inline type imports at runtime.
            if (co.importsNotUsedAsValues === "preserve" || co.importsNotUsedAsValues === "error") out.importsNotUsed = "true";
            else if (co.importsNotUsedAsValues === "remove") out.importsNotUsed = "false";
            else {
              out.importsNotUsed = "unknown";
              note(`${file}#compilerOptions.importsNotUsedAsValues`, "unsupported_syntax");
            }
          }
          if (Object.hasOwn(co, "preserveValueImports")) {
            if (typeof co.preserveValueImports === "boolean") out.preserveValues = co.preserveValueImports ? "true" : "false";
            else {
              out.preserveValues = "unknown";
              note(`${file}#compilerOptions.preserveValueImports`, "unsupported_syntax");
            }
          }
        }
      }
      if (cacheable) optionsCache.set(file, out);
      return { res: out, cacheable };
    } finally {
      stack.delete(file);
    }
  };

  const inspectConfig = async (file: string, diagLoc?: string): Promise<TypeImportModes> => {
    const out = await resolveOptions(file, new Set(), 0, diagLoc);
    return modesOfOptions(out.res);
  };

  const resolveConfiguredEnv = (envIndex: number, envTs: EnvTsconfig): Promise<TypeImportModes> => {
    const cached = envCache.get(envIndex);
    if (cached) return cached;
    const work = (async (): Promise<TypeImportModes> => {
      const cfg = configFile ?? "wrangler config";
      const envLoc = envIndex === 0 && envTs.env === "default" ? `${cfg}#tsconfig` : `${cfg}#environments[${envIndex}].tsconfig`;
      if (envTs.unresolved) {
        note(envLoc, "other");
        return UNKNOWN_MODES;
      }
      const rawTs = envTs.path!;
      // A tsconfig spelled as a home path is never shown, even one inside the repository (decision 21).
      const shownTs = showsHomePath(rawTs, configDir) ? null : rawTs;
      const target = resolveRelTarget(configDir, rawTs);
      if (!target) {
        note(envLoc, "outside_root");
        if (shownTs !== null) noteUntrusted(envLoc, shownTs);
        return UNKNOWN_MODES;
      }
      const probed = await probeFile(target);
      if (probed.status === "file") return inspectConfig(target, envLoc);
      note(envLoc, probed.status === "unreadable" ? probed.reason : "other");
      if (shownTs !== null) noteUntrusted(envLoc, shownTs);
      return UNKNOWN_MODES;
    })();
    envCache.set(envIndex, work);
    return work;
  };

  const resolveForDir = (fromDir: string): Promise<TypeImportModes> => {
    const cached = dirCache.get(fromDir);
    if (cached) return cached;
    const work = (async (): Promise<TypeImportModes> => {
      let cur = fromDir;
      while (true) {
        const cand = cur === "." ? "tsconfig.json" : posix.join(cur, "tsconfig.json");
        const probed = await probeFile(cand);
        if (probed.status === "file") return inspectConfig(cand);
        if (probed.status === "unreadable") {
          note(cand, probed.reason);
          return UNKNOWN_MODES;
        }
        if (cur === ".") break;
        const parent = posix.dirname(cur);
        cur = parent === cur ? "." : parent;
      }
      if (configDir !== ".") {
        const atCfg = posix.join(configDir, "tsconfig.json");
        const probed = await probeFile(atCfg);
        if (probed.status === "file") return inspectConfig(atCfg);
        if (probed.status === "unreadable") {
          note(atCfg, probed.reason);
          return UNKNOWN_MODES;
        }
      }
      note(configDir === "." ? "tsconfig.json" : posix.join(configDir, "tsconfig.json"), "not_configured");
      return UNKNOWN_MODES;
    })();
    dirCache.set(fromDir, work);
    return work;
  };

  const modeForEnv = (envIndex: number, fromFile: string): Promise<TypeImportModes> => {
    const envTs = envTsconfigs?.[envIndex];
    if (envTs && (envTs.unresolved || envTs.path !== null)) {
      return resolveConfiguredEnv(envIndex, envTs);
    }
    return resolveForDir(posix.dirname(posix.normalize(fromFile)));
  };

  const modeFor = async (fromFile: string): Promise<TypeImportModes> => {
    if (!envTsconfigs || envTsconfigs.length === 0) {
      return resolveForDir(posix.dirname(posix.normalize(fromFile)));
    }
    let agreed: TypeImportModes | undefined;
    for (let i = 0; i < envTsconfigs.length; i++) {
      const m = await modeForEnv(i, fromFile);
      agreed = agreed === undefined ? m : {
        inline: agreeMode(agreed.inline, m.inline),
        inferred: agreeMode(agreed.inferred, m.inferred),
        implicit: agreeMode(agreed.implicit, m.implicit),
      };
      if (agreed.inline === "unknown" && agreed.inferred === "unknown" && agreed.implicit === "unknown") return UNKNOWN_MODES;
    }
    return agreed ?? UNKNOWN_MODES;
  };

  return {
    modeFor,
    modeForEnv,
    readFiles(): { path: string; digest: Digest; parsed: boolean }[] {
      return [...filesRead.entries()].map(([path, v]) => ({ path, digest: v.digest, parsed: v.parsed }));
    },
    notExamined(): NotExaminedEntry[] {
      return [...notExaminedList];
    },
    untrusted(): Untrusted[] {
      return [...untrustedList];
    },
  };
}
