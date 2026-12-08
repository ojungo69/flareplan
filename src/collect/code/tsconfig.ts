import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { type Digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { readFileCapped, safePath } from "../../core/paths.ts";
import { readJsonc } from "../config/read.ts";
import { bracketDepth } from "./scan.ts";

export type InlineTypeMode = "preserve" | "erase" | "unknown";

const MAX_TSCONFIG_BYTES = 256 * 1024;
const MAX_BRACKET_DEPTH = 1000;
const MAX_TSCONFIG_DEPTH = 16;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isAbsoluteConfigPath = (p: string) => p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p);

function resolveRelTarget(baseDir: string, raw: string): string | null {
  if (isAbsoluteConfigPath(raw)) return null;
  const joined = posix.normalize(baseDir === "." ? raw : posix.join(baseDir, raw));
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

/**
 * Safely reads `tsconfig.json` / `extends` / `references` without running user code or following symlinks, to decide
 * whether inline type-only imports (`import { type T } from "..."`) are preserved at runtime, erased, or unknown.
 */
export function createInlineTypeResolver(
  repo: string,
  configDir: string,
  configTsconfig?: { paths: string[]; unresolved: boolean },
): { modeFor(fromFile: string): Promise<InlineTypeMode>; readFiles(): { path: string; digest: Digest }[] } {
  const filesRead = new Map<string, Digest>();
  const probeCache = new Map<string, Promise<"missing" | "file" | "unreadable">>();
  const configCache = new Map<string, Promise<InlineTypeMode>>();
  const dirCache = new Map<string, Promise<InlineTypeMode>>();

  const probeFile = (rel: string): Promise<"missing" | "file" | "unreadable"> => {
    const cached = probeCache.get(rel);
    if (cached) return cached;
    const p = (async (): Promise<"missing" | "file" | "unreadable"> => {
      try {
        const real = await safePath(repo, rel);
        return (await lstat(real)).isFile() ? "file" : "missing";
      } catch (e) {
        if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return "missing";
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return "missing";
        return "unreadable";
      }
    })();
    probeCache.set(rel, p);
    return p;
  };

  const resolveExtendSpec = async (fromDir: string, spec: string): Promise<{ file: string | null; unreadable: boolean }> => {
    if (spec !== "." && spec !== ".." && !spec.startsWith("./") && !spec.startsWith("../")) {
      return { file: null, unreadable: true };
    }
    const base = resolveRelTarget(fromDir, spec);
    if (base === null) return { file: null, unreadable: true };
    const candidates = base.endsWith(".json") ? [base] : [base, `${base}.json`, posix.join(base, "tsconfig.json")];
    for (const cand of candidates) {
      const status = await probeFile(cand);
      if (status === "file") return { file: cand, unreadable: false };
      if (status === "unreadable") return { file: null, unreadable: true };
    }
    return { file: null, unreadable: true };
  };

  const resolveRefPath = async (fromDir: string, rawPath: string): Promise<{ file: string | null; unreadable: boolean }> => {
    const base = resolveRelTarget(fromDir, rawPath);
    if (base === null) return { file: null, unreadable: true };
    const candidates = base.endsWith(".json") ? [base] : [base, posix.join(base, "tsconfig.json")];
    for (const cand of candidates) {
      const status = await probeFile(cand);
      if (status === "file") return { file: cand, unreadable: false };
      if (status === "unreadable") return { file: null, unreadable: true };
    }
    return { file: null, unreadable: true };
  };

  const readTsconfigObj = async (rel: string): Promise<Record<string, unknown> | null> => {
    try {
      const real = await safePath(repo, rel);
      const text = await readFileCapped(real, MAX_TSCONFIG_BYTES);
      filesRead.set(rel, digestText(text));
      if (bracketDepth(text) > MAX_BRACKET_DEPTH) return null;
      const parsed = readJsonc(text);
      if (parsed.errors.length > 0 || !isObj(parsed.value)) return null;
      return parsed.value;
    } catch {
      return null;
    }
  };

  const resolveOptions = async (file: string, stack: Set<string>, depth: number): Promise<OptionResolve> => {
    if (depth > MAX_TSCONFIG_DEPTH || stack.has(file)) {
      return { explicitPreserve: false, explicitFalse: false, legacyPreserve: false, gap: true };
    }
    stack.add(file);
    try {
      const obj = await readTsconfigObj(file);
      if (!obj) return { explicitPreserve: false, explicitFalse: false, legacyPreserve: false, gap: true };
      const dir = posix.dirname(file);

      let inherited: OptionResolve = { explicitPreserve: false, explicitFalse: false, legacyPreserve: false, gap: false };
      if (Object.hasOwn(obj, "extends")) {
        const ext = obj.extends;
        const specs = typeof ext === "string" ? [ext] : Array.isArray(ext) && ext.every((x) => typeof x === "string") ? (ext as string[]) : null;
        if (!specs) {
          inherited.gap = true;
        } else {
          for (const spec of specs) {
            const target = await resolveExtendSpec(dir, spec);
            if (!target.file || target.unreadable) {
              inherited.gap = true;
              continue;
            }
            const base = await resolveOptions(target.file, stack, depth + 1);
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
            }
          }
          if (Object.hasOwn(co, "importsNotUsedAsValues")) {
            if (co.importsNotUsedAsValues === "preserve") {
              out.legacyPreserve = true;
            } else if (co.importsNotUsedAsValues === "remove" || co.importsNotUsedAsValues === "error") {
              out.legacyPreserve = false;
            } else {
              out.gap = true;
            }
          }
        }
      }
      return out;
    } finally {
      stack.delete(file);
    }
  };

  const inspectConfig = (file: string, stack: Set<string> = new Set(), depth = 0): Promise<InlineTypeMode> => {
    if (depth === 0) {
      const cached = configCache.get(file);
      if (cached) return cached;
    }
    const work = (async (): Promise<InlineTypeMode> => {
      if (depth > MAX_TSCONFIG_DEPTH || stack.has(file)) return "unknown";
      stack.add(file);
      try {
        const obj = await readTsconfigObj(file);
        if (!obj) return "unknown";
        const opts = await resolveOptions(file, new Set(), depth);
        let mode: InlineTypeMode =
          opts.explicitPreserve || (!opts.explicitFalse && opts.legacyPreserve)
            ? "preserve"
            : opts.gap
              ? "unknown"
              : "erase";

        if (Object.hasOwn(obj, "references")) {
          if (!Array.isArray(obj.references)) {
            mode = combineModes(mode, "unknown");
          } else {
            const dir = posix.dirname(file);
            for (const ref of obj.references) {
              if (!isObj(ref) || typeof ref.path !== "string" || ref.path.trim() === "") {
                mode = combineModes(mode, "unknown");
                continue;
              }
              const target = await resolveRefPath(dir, ref.path.trim());
              if (!target.file || target.unreadable) {
                mode = combineModes(mode, "unknown");
                continue;
              }
              mode = combineModes(mode, await inspectConfig(target.file, stack, depth + 1));
            }
          }
        }
        return mode;
      } finally {
        stack.delete(file);
      }
    })();
    if (depth === 0) configCache.set(file, work);
    return work;
  };

  let configuredPromise: Promise<InlineTypeMode> | null = null;
  const resolveConfigured = (): Promise<InlineTypeMode> => {
    if (configuredPromise) return configuredPromise;
    configuredPromise = (async (): Promise<InlineTypeMode> => {
      const paths = configTsconfig?.paths ?? [];
      let mode: InlineTypeMode | null = null;
      for (const raw of paths) {
        const target = resolveRelTarget(configDir, raw);
        if (!target) {
          mode = combineModes(mode ?? "erase", "unknown");
          continue;
        }
        const status = await probeFile(target);
        if (status !== "file") {
          mode = combineModes(mode ?? "erase", "unknown");
          continue;
        }
        const m = await inspectConfig(target);
        mode = mode === null ? m : combineModes(mode, m);
      }
      if (configTsconfig?.unresolved) mode = combineModes(mode ?? "unknown", "unknown");
      return mode ?? "unknown";
    })();
    return configuredPromise;
  };

  const resolveForDir = (fromDir: string): Promise<InlineTypeMode> => {
    const cached = dirCache.get(fromDir);
    if (cached) return cached;
    const work = (async (): Promise<InlineTypeMode> => {
      let cur = fromDir;
      while (true) {
        const cand = cur === "." ? "tsconfig.json" : posix.join(cur, "tsconfig.json");
        const status = await probeFile(cand);
        if (status === "file") return inspectConfig(cand);
        if (status === "unreadable") return "unknown";
        if (cur === ".") break;
        const parent = posix.dirname(cur);
        cur = parent === cur ? "." : parent;
      }
      if (configDir !== ".") {
        const atCfg = posix.join(configDir, "tsconfig.json");
        const status = await probeFile(atCfg);
        if (status === "file") return inspectConfig(atCfg);
        if (status === "unreadable") return "unknown";
      }
      return "unknown";
    })();
    dirCache.set(fromDir, work);
    return work;
  };

  return {
    modeFor(fromFile: string): Promise<InlineTypeMode> {
      if ((configTsconfig?.paths.length ?? 0) > 0 || configTsconfig?.unresolved) {
        return resolveConfigured();
      }
      return resolveForDir(posix.dirname(posix.normalize(fromFile)));
    },
    readFiles(): { path: string; digest: Digest }[] {
      return [...filesRead.entries()].map(([path, digest]) => ({ path, digest }));
    },
  };
}
