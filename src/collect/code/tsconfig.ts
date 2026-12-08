import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix } from "node:path";
import { type Digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { isSecretsFile, readFileCapped, safePath } from "../../core/paths.ts";
import type { Untrusted } from "../../core/schema/actions.ts";
import { RelPath, type Scope } from "../../core/schema/common.ts";
import type { EnvTsconfig } from "../config/normalize.ts";
import { readJsonc } from "../config/read.ts";
import { bracketDepth } from "./scan.ts";

export type InlineTypeMode = "preserve" | "erase" | "unknown";

const MAX_TSCONFIG_BYTES = 256 * 1024;
const MAX_BRACKET_DEPTH = 1000;
const MAX_TSCONFIG_DEPTH = 16;
const MAX_TSCONFIG_FILES = 64;
const MAX_TSCONFIG_STEPS = 256;
const MAX_TSCONFIG_UNTRUSTED = 64;

const STANDARD_HOME_RE =
  /(?:^|[\s"'=,:;({[]|file:\/\/)(?:\/+(?:Users|home)\/+[^/\s"'\\]+|\/+root(?:\/|$)|[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"']+)/i;
const HOME_NORM = homedir().replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

function containsHomePath(value: string): boolean {
  if (STANDARD_HOME_RE.test(value)) return true;
  if (HOME_NORM.length <= 1 || /^[a-z]:$/.test(HOME_NORM)) return false;
  const norm = value.replaceAll("\\", "/").toLowerCase();
  for (let pos = norm.indexOf(HOME_NORM); pos >= 0; pos = norm.indexOf(HOME_NORM, pos + 1)) {
    const end = pos + HOME_NORM.length;
    const beforeOk = pos === 0 || /[\s"'=,:;({[/]/.test(norm[pos - 1]!);
    const afterOk = end === norm.length || norm[end] === "/";
    if (beforeOk && afterOk) return true;
  }
  return false;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isAbsoluteConfigPath = (p: string) => p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p);

const hasSecretSegment = (rel: string): boolean =>
  posix.normalize(rel.replaceAll("\\", "/")).split("/").some((seg) => seg !== "" && seg !== "." && isSecretsFile(seg));

const isRecordablePath = (rel: string): boolean => RelPath.safeParse(rel).success && rel.length <= 300;

function resolveRelTarget(baseDir: string, raw: string): string | null {
  if (raw.includes("\0") || isAbsoluteConfigPath(raw)) return null;
  const slash = raw.replaceAll("\\", "/");
  const joined = posix.normalize(baseDir === "." ? slash : posix.join(baseDir, slash));
  if (joined === ".." || joined.startsWith("../")) return null;
  return joined;
}

function agreeModes(a: InlineTypeMode, b: InlineTypeMode): InlineTypeMode {
  return a === b ? a : "unknown";
}

type TriOpt = "unset" | "true" | "false" | "unknown";
type OptionResolve = {
  verbatim: TriOpt;
  importsNotUsed: TriOpt;
};

const UNKNOWN_OPTS: OptionResolve = { verbatim: "unknown", importsNotUsed: "unknown" };
const UNSET_OPTS: OptionResolve = { verbatim: "unset", importsNotUsed: "unset" };
const applyOpt = (prev: TriOpt, next: TriOpt): TriOpt => (next === "unset" ? prev : next);
const applyOptions = (prev: OptionResolve, next: OptionResolve): OptionResolve => ({
  verbatim: applyOpt(prev.verbatim, next.verbatim),
  importsNotUsed: applyOpt(prev.importsNotUsed, next.importsNotUsed),
});

function modeOfOptions(opts: OptionResolve): InlineTypeMode {
  if (opts.verbatim === "true") return "preserve";
  if (opts.verbatim === "unknown") return "unknown";
  if (opts.verbatim === "false") {
    return opts.importsNotUsed === "unset" || opts.importsNotUsed === "false" ? "erase" : "unknown";
  }
  if (opts.importsNotUsed === "true") return "preserve";
  if (opts.importsNotUsed === "unknown") return "unknown";
  return "erase";
}

type NotExaminedEntry = Scope["not_examined"][number];
type ProbeResult = { status: "missing" } | { status: "file" } | { status: "unreadable"; reason: NotExaminedEntry["reason"] };

/**
 * Safely reads `tsconfig.json` / `extends` / `references` per environment without running user code or following
 * symlinks, deciding whether inline type-only imports (`import { type T } from "..."`) are preserved at runtime,
 * erased, or unknown. Never opens secret files, never leaks raw external config strings into `not_examined`,
 * omits home paths from `untrusted[]`, and never exceeds bounded DAG traversal work.
 */
export function createInlineTypeResolver(
  repo: string,
  configDir: string,
  envTsconfigs?: readonly EnvTsconfig[],
  configFile?: string,
): {
  modeFor(fromFile: string): Promise<InlineTypeMode>;
  modeForEnv(envIndex: number, fromFile: string): Promise<InlineTypeMode>;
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
  const configCache = new Map<string, InlineTypeMode>();
  const dirCache = new Map<string, Promise<InlineTypeMode>>();
  const envCache = new Map<number, Promise<InlineTypeMode>>();
  let steps = 0;

  const note = (item: string, reason: NotExaminedEntry["reason"]) => {
    const truncated = item.slice(0, 300);
    const key = `${truncated}\0${reason}`;
    if (notedKeys.has(key)) return;
    notedKeys.add(key);
    notExaminedList.push({ item: truncated, reason });
  };

  const noteUntrusted = (source: string, rawValue: string) => {
    if (untrustedList.length >= MAX_TSCONFIG_UNTRUSTED) return;
    if (containsHomePath(rawValue)) return;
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
      noteUntrusted(loc, spec);
      return { file: null, unreadable: true };
    }
    if (spec !== "." && spec !== ".." && !spec.startsWith("./") && !spec.startsWith("../")) {
      note(loc, "other");
      noteUntrusted(loc, spec);
      return { file: null, unreadable: true };
    }
    const base = resolveRelTarget(fromDir, spec);
    if (base === null) {
      note(loc, "outside_root");
      noteUntrusted(loc, spec);
      return { file: null, unreadable: true };
    }
    const candidates = base.endsWith(".json") ? [base] : [base, `${base}.json`, posix.join(base, "tsconfig.json")];
    for (const cand of candidates) {
      const probed = await probeFile(cand);
      if (probed.status === "file") return { file: cand, unreadable: false };
      if (probed.status === "unreadable") {
        note(loc, probed.reason);
        noteUntrusted(loc, spec);
        return { file: null, unreadable: true };
      }
    }
    note(loc, "other");
    noteUntrusted(loc, spec);
    return { file: null, unreadable: true };
  };

  const resolveRefPath = async (
    fromDir: string,
    rawPath: string,
    loc: string,
  ): Promise<{ file: string | null; unreadable: boolean }> => {
    if (!consumeStep(loc)) return { file: null, unreadable: true };
    const base = resolveRelTarget(fromDir, rawPath);
    if (base === null) {
      note(loc, "outside_root");
      noteUntrusted(loc, rawPath);
      return { file: null, unreadable: true };
    }
    const candidates = base.endsWith(".json") ? [base] : [base, posix.join(base, "tsconfig.json")];
    for (const cand of candidates) {
      const probed = await probeFile(cand);
      if (probed.status === "file") return { file: cand, unreadable: false };
      if (probed.status === "unreadable") {
        note(loc, probed.reason);
        noteUntrusted(loc, rawPath);
        return { file: null, unreadable: true };
      }
    }
    note(loc, "other");
    noteUntrusted(loc, rawPath);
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
            if (co.importsNotUsedAsValues === "preserve") out.importsNotUsed = "true";
            else if (co.importsNotUsedAsValues === "remove" || co.importsNotUsedAsValues === "error") out.importsNotUsed = "false";
            else {
              out.importsNotUsed = "unknown";
              note(`${file}#compilerOptions.importsNotUsedAsValues`, "unsupported_syntax");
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

  const inspectConfig = async (
    file: string,
    stack: Set<string> = new Set(),
    depth = 0,
    diagLoc?: string,
  ): Promise<{ mode: InlineTypeMode; cacheable: boolean }> => {
    const cached = configCache.get(file);
    if (cached !== undefined) return { mode: cached, cacheable: true };
    if (depth > MAX_TSCONFIG_DEPTH || stack.has(file)) {
      note(file, "too_deep");
      return { mode: "unknown", cacheable: false };
    }
    if (!consumeStep(file)) return { mode: "unknown", cacheable: false };
    stack.add(file);
    try {
      const obj = await readTsconfigObj(file, diagLoc);
      if (!obj) return { mode: "unknown", cacheable: false };
      const isSolution =
        Array.isArray(obj.files) &&
        obj.files.length === 0 &&
        !Object.hasOwn(obj, "include") &&
        !Object.hasOwn(obj, "extends");
      let cacheable = true;
      let ownMode: InlineTypeMode | null = null;
      if (!isSolution) {
        const optsOut = await resolveOptions(file, new Set(), depth, diagLoc);
        cacheable = optsOut.cacheable;
        ownMode = modeOfOptions(optsOut.res);
      }

      let mode: InlineTypeMode;
      if (Object.hasOwn(obj, "references")) {
        if (!Array.isArray(obj.references)) {
          note(`${file}#references`, "unsupported_syntax");
          mode = "unknown";
        } else if (obj.references.length === 0) {
          mode = ownMode ?? "unknown";
        } else {
          const dir = posix.dirname(file);
          let combined: InlineTypeMode | null = ownMode;
          for (const [i, ref] of obj.references.entries()) {
            const refLoc = `${file}#references[${i}].path`;
            if (!isObj(ref) || typeof ref.path !== "string" || ref.path.trim() === "") {
              note(refLoc, "unsupported_syntax");
              combined = "unknown";
              continue;
            }
            const rawPath = ref.path.trim();
            const target = await resolveRefPath(dir, rawPath, refLoc);
            if (!target.file || target.unreadable) {
              cacheable = false;
              combined = "unknown";
              if (steps >= MAX_TSCONFIG_STEPS) break;
              continue;
            }
            const child = await inspectConfig(target.file, stack, depth + 1, refLoc);
            if (!child.cacheable) cacheable = false;
            combined = combined === null ? child.mode : agreeModes(combined, child.mode);
          }
          mode = combined ?? "unknown";
        }
      } else {
        mode = ownMode ?? "unknown";
      }

      if (cacheable) configCache.set(file, mode);
      return { mode, cacheable };
    } finally {
      stack.delete(file);
    }
  };

  const resolveConfiguredEnv = (envIndex: number, envTs: EnvTsconfig): Promise<InlineTypeMode> => {
    const cached = envCache.get(envIndex);
    if (cached) return cached;
    const work = (async (): Promise<InlineTypeMode> => {
      const cfg = configFile ?? "wrangler config";
      const envLoc = envIndex === 0 && envTs.env === "default" ? `${cfg}#tsconfig` : `${cfg}#environments[${envIndex}].tsconfig`;
      if (envTs.unresolved) {
        note(envLoc, "other");
        return "unknown";
      }
      const rawTs = envTs.path!;
      const target = resolveRelTarget(configDir, rawTs);
      if (!target) {
        note(envLoc, "outside_root");
        noteUntrusted(envLoc, rawTs);
        return "unknown";
      }
      const probed = await probeFile(target);
      if (probed.status === "file") return (await inspectConfig(target, new Set(), 0, envLoc)).mode;
      note(envLoc, probed.status === "unreadable" ? probed.reason : "other");
      noteUntrusted(envLoc, rawTs);
      return "unknown";
    })();
    envCache.set(envIndex, work);
    return work;
  };

  const resolveForDir = (fromDir: string): Promise<InlineTypeMode> => {
    const cached = dirCache.get(fromDir);
    if (cached) return cached;
    const work = (async (): Promise<InlineTypeMode> => {
      let cur = fromDir;
      while (true) {
        const cand = cur === "." ? "tsconfig.json" : posix.join(cur, "tsconfig.json");
        const probed = await probeFile(cand);
        if (probed.status === "file") return (await inspectConfig(cand)).mode;
        if (probed.status === "unreadable") {
          note(cand, probed.reason);
          return "unknown";
        }
        if (cur === ".") break;
        const parent = posix.dirname(cur);
        cur = parent === cur ? "." : parent;
      }
      if (configDir !== ".") {
        const atCfg = posix.join(configDir, "tsconfig.json");
        const probed = await probeFile(atCfg);
        if (probed.status === "file") return (await inspectConfig(atCfg)).mode;
        if (probed.status === "unreadable") {
          note(atCfg, probed.reason);
          return "unknown";
        }
      }
      note(configDir === "." ? "tsconfig.json" : posix.join(configDir, "tsconfig.json"), "not_configured");
      return "unknown";
    })();
    dirCache.set(fromDir, work);
    return work;
  };

  const modeForEnv = (envIndex: number, fromFile: string): Promise<InlineTypeMode> => {
    const envTs = envTsconfigs?.[envIndex];
    if (envTs && (envTs.unresolved || envTs.path !== null)) {
      return resolveConfiguredEnv(envIndex, envTs);
    }
    return resolveForDir(posix.dirname(posix.normalize(fromFile)));
  };

  const modeFor = async (fromFile: string): Promise<InlineTypeMode> => {
    if (!envTsconfigs || envTsconfigs.length === 0) {
      return resolveForDir(posix.dirname(posix.normalize(fromFile)));
    }
    let agreed: InlineTypeMode | null = null;
    for (let i = 0; i < envTsconfigs.length; i++) {
      const m = await modeForEnv(i, fromFile);
      agreed = agreed === null ? m : agreeModes(agreed, m);
      if (agreed === "unknown") return "unknown";
    }
    return agreed ?? "unknown";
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
