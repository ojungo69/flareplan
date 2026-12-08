import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { type Digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { isSecretsFile, readFileCapped, safePath } from "../../core/paths.ts";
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

function combineModes(a: InlineTypeMode, b: InlineTypeMode): InlineTypeMode {
  if (a === "preserve" || b === "preserve") return "preserve";
  if (a === "unknown" || b === "unknown") return "unknown";
  return "erase";
}

type OptionResolve = {
  explicitPreserve: boolean;
  explicitFalse: boolean;
  legacyPreserve: boolean;
  gap: boolean;
};

type NotExaminedEntry = Scope["not_examined"][number];

/**
 * Safely reads `tsconfig.json` / `extends` / `references` per environment without running user code or following
 * symlinks, deciding whether inline type-only imports (`import { type T } from "..."`) are preserved at runtime,
 * erased, or unknown. Never opens secret files or exceeds bounded DAG traversal work.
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
} {
  const filesRead = new Map<string, { digest: Digest; parsed: boolean }>();
  const notExaminedList: NotExaminedEntry[] = [];
  const notedKeys = new Set<string>();
  const probeCache = new Map<string, Promise<"missing" | "file" | "unreadable">>();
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

  const probeFile = (rel: string): Promise<"missing" | "file" | "unreadable"> => {
    const cached = probeCache.get(rel);
    if (cached) return cached;
    const p = (async (): Promise<"missing" | "file" | "unreadable"> => {
      if (hasSecretSegment(rel)) {
        note(rel, "other");
        return "unreadable";
      }
      try {
        const real = await safePath(repo, rel);
        if (!(await lstat(real)).isFile()) return "missing";
        if (!isRecordablePath(rel)) {
          note(rel, "other");
          return "unreadable";
        }
        return "file";
      } catch (e) {
        if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return "missing";
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return "missing";
        note(rel, fsReason(e));
        return "unreadable";
      }
    })();
    probeCache.set(rel, p);
    return p;
  };

  const readTsconfigObj = (rel: string): Promise<Record<string, unknown> | null> => {
    if (hasSecretSegment(rel) || !isRecordablePath(rel)) {
      note(rel, "other");
      return Promise.resolve(null);
    }
    const cached = parsedCache.get(rel);
    if (cached) return cached;
    if (parsedCache.size >= MAX_TSCONFIG_FILES) {
      note(rel, "too_large");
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

  const resolveExtendSpec = async (fromFile: string, fromDir: string, spec: string): Promise<{ file: string | null; unreadable: boolean }> => {
    if (!consumeStep(fromFile)) return { file: null, unreadable: true };
    if (spec !== "." && spec !== ".." && !spec.startsWith("./") && !spec.startsWith("../")) {
      note(`${fromFile}: extends ${spec}`, "other");
      return { file: null, unreadable: true };
    }
    const base = resolveRelTarget(fromDir, spec);
    if (base === null) {
      note(`${fromFile}: extends ${spec}`, "outside_root");
      return { file: null, unreadable: true };
    }
    const candidates = base.endsWith(".json") ? [base] : [base, `${base}.json`, posix.join(base, "tsconfig.json")];
    for (const cand of candidates) {
      const status = await probeFile(cand);
      if (status === "file") return { file: cand, unreadable: false };
      if (status === "unreadable") return { file: null, unreadable: true };
    }
    note(`${fromFile}: extends ${spec}`, "other");
    return { file: null, unreadable: true };
  };

  const resolveRefPath = async (fromFile: string, fromDir: string, rawPath: string): Promise<{ file: string | null; unreadable: boolean }> => {
    if (!consumeStep(fromFile)) return { file: null, unreadable: true };
    const base = resolveRelTarget(fromDir, rawPath);
    if (base === null) {
      note(`${fromFile}: references ${rawPath}`, "outside_root");
      return { file: null, unreadable: true };
    }
    const candidates = base.endsWith(".json") ? [base] : [base, posix.join(base, "tsconfig.json")];
    for (const cand of candidates) {
      const status = await probeFile(cand);
      if (status === "file") return { file: cand, unreadable: false };
      if (status === "unreadable") return { file: null, unreadable: true };
    }
    note(`${fromFile}: references ${rawPath}`, "other");
    return { file: null, unreadable: true };
  };

  const resolveOptions = async (file: string, stack: Set<string>, depth: number): Promise<{ res: OptionResolve; cacheable: boolean }> => {
    const cached = optionsCache.get(file);
    if (cached) return { res: cached, cacheable: true };
    const gapOut = (cacheable: boolean) => ({
      res: { explicitPreserve: false, explicitFalse: false, legacyPreserve: false, gap: true },
      cacheable,
    });
    if (depth > MAX_TSCONFIG_DEPTH || stack.has(file)) {
      note(file, "too_deep");
      return gapOut(false);
    }
    if (!consumeStep(file)) return gapOut(false);
    stack.add(file);
    try {
      const obj = await readTsconfigObj(file);
      if (!obj) return gapOut(false);
      const dir = posix.dirname(file);

      let cacheable = true;
      const inherited: OptionResolve = { explicitPreserve: false, explicitFalse: false, legacyPreserve: false, gap: false };
      if (Object.hasOwn(obj, "extends")) {
        const ext = obj.extends;
        const specs = typeof ext === "string" ? [ext] : Array.isArray(ext) && ext.every((x) => typeof x === "string") ? (ext as string[]) : null;
        if (!specs) {
          inherited.gap = true;
          note(`${file}#extends`, "unsupported_syntax");
        } else {
          for (const spec of specs) {
            const target = await resolveExtendSpec(file, dir, spec);
            if (!target.file || target.unreadable) {
              cacheable = false;
              inherited.gap = true;
              if (steps >= MAX_TSCONFIG_STEPS) break;
              continue;
            }
            const baseOut = await resolveOptions(target.file, stack, depth + 1);
            if (!baseOut.cacheable) cacheable = false;
            const base = baseOut.res;
            if (base.explicitPreserve) {
              inherited.explicitPreserve = true;
              inherited.explicitFalse = false;
            } else if (base.explicitFalse) {
              inherited.explicitPreserve = false;
              inherited.explicitFalse = true;
            }
            if (base.legacyPreserve) inherited.legacyPreserve = true;
            if (base.gap) inherited.gap = true;
          }
        }
      }

      const out: OptionResolve = { ...inherited };
      if (Object.hasOwn(obj, "compilerOptions")) {
        if (!isObj(obj.compilerOptions)) {
          out.gap = true;
          note(`${file}#compilerOptions`, "unsupported_syntax");
        } else {
          const co = obj.compilerOptions;
          if (Object.hasOwn(co, "verbatimModuleSyntax")) {
            if (co.verbatimModuleSyntax === true) {
              out.explicitPreserve = true;
              out.explicitFalse = false;
            } else if (co.verbatimModuleSyntax === false) {
              out.explicitPreserve = false;
              out.explicitFalse = true;
            } else {
              out.gap = true;
              note(`${file}#compilerOptions.verbatimModuleSyntax`, "unsupported_syntax");
            }
          }
          if (Object.hasOwn(co, "importsNotUsedAsValues")) {
            if (co.importsNotUsedAsValues === "preserve") {
              out.legacyPreserve = true;
            } else if (co.importsNotUsedAsValues === "remove" || co.importsNotUsedAsValues === "error") {
              out.legacyPreserve = false;
            } else {
              out.gap = true;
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

  const inspectConfig = async (file: string, stack: Set<string> = new Set(), depth = 0): Promise<{ mode: InlineTypeMode; cacheable: boolean }> => {
    const cached = configCache.get(file);
    if (cached !== undefined) return { mode: cached, cacheable: true };
    if (depth > MAX_TSCONFIG_DEPTH || stack.has(file)) {
      note(file, "too_deep");
      return { mode: "unknown", cacheable: false };
    }
    if (!consumeStep(file)) return { mode: "unknown", cacheable: false };
    stack.add(file);
    try {
      const obj = await readTsconfigObj(file);
      if (!obj) return { mode: "unknown", cacheable: false };
      const optsOut = await resolveOptions(file, new Set(), depth);
      let cacheable = optsOut.cacheable;
      const opts = optsOut.res;
      let mode: InlineTypeMode =
        opts.explicitPreserve || (!opts.explicitFalse && opts.legacyPreserve)
          ? "preserve"
          : opts.gap
            ? "unknown"
            : "erase";
      if (mode === "preserve") {
        if (cacheable) configCache.set(file, mode);
        return { mode, cacheable };
      }

      if (Object.hasOwn(obj, "references")) {
        if (!Array.isArray(obj.references)) {
          note(`${file}#references`, "unsupported_syntax");
          mode = combineModes(mode, "unknown");
        } else {
          const dir = posix.dirname(file);
          for (const ref of obj.references) {
            if (!isObj(ref) || typeof ref.path !== "string" || ref.path.trim() === "") {
              note(`${file}#references`, "unsupported_syntax");
              mode = combineModes(mode, "unknown");
              continue;
            }
            const target = await resolveRefPath(file, dir, ref.path.trim());
            if (!target.file || target.unreadable) {
              cacheable = false;
              mode = combineModes(mode, "unknown");
              if (steps >= MAX_TSCONFIG_STEPS) break;
              continue;
            }
            const child = await inspectConfig(target.file, stack, depth + 1);
            if (!child.cacheable) cacheable = false;
            mode = combineModes(mode, child.mode);
            if (mode === "preserve") break;
          }
        }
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
      if (envTs.unresolved) {
        note(`${configFile ?? "wrangler config"}#${envTs.env === "default" ? "" : `env.${envTs.env}.`}tsconfig`, "other");
        return "unknown";
      }
      const target = resolveRelTarget(configDir, envTs.path!);
      if (!target) {
        note(envTs.path!, "outside_root");
        return "unknown";
      }
      const status = await probeFile(target);
      if (status === "file") return (await inspectConfig(target)).mode;
      if (status === "missing") note(target, "other");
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
        const status = await probeFile(cand);
        if (status === "file") return (await inspectConfig(cand)).mode;
        if (status === "unreadable") return "unknown";
        if (cur === ".") break;
        const parent = posix.dirname(cur);
        cur = parent === cur ? "." : parent;
      }
      if (configDir !== ".") {
        const atCfg = posix.join(configDir, "tsconfig.json");
        const status = await probeFile(atCfg);
        if (status === "file") return (await inspectConfig(atCfg)).mode;
        if (status === "unreadable") return "unknown";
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
    let combined: InlineTypeMode = "erase";
    for (let i = 0; i < envTsconfigs.length; i++) {
      combined = combineModes(combined, await modeForEnv(i, fromFile));
      if (combined === "preserve") return "preserve";
    }
    return combined;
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
  };
}
