import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig, parseSources, type SourceFile } from "../collect/code/scan.ts";
import { PARSE_TIMEOUT_MS, WALK_LIMITS } from "../collect/code/walk.ts";
import { type Digest, digestText, merkle } from "../core/canonical.ts";
import { holdsHomePath, isSecretsFile, readFileCapped, safePath } from "../core/paths.ts";

const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./run-inputs-worker.ts" : "./run-inputs-worker.js", import.meta.url));
const parser = { worker, timeoutMs: PARSE_TIMEOUT_MS };
const CONFIG_EXTS = ["ts", "mts", "cts", "js", "mjs", "cjs"];
const BUILTIN_ENVIRONMENTS = ["node", "jsdom", "happy-dom", "edge-runtime"];
const SOURCE_EXTS = [...CONFIG_EXTS, "tsx", "jsx", "json"];
const TS_SOURCES: Record<string, string[]> = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
const EXECUTABLE_OPTIONS = new Set([
  "cwd", "dir", "workspace", "project", "projects", "noconfig", "setupfiles", "globalsetup", "diff", "runner",
  "snapshotserializers", "snapshotenvironment", "execargv", "coverage.customprovidermodule", "coverage.reporter", "browser.provider",
]);

function unresolved(): never {
  throw new Error("unresolved");
}

function localPath(base: string, value: string): string {
  if (!value || /[\\%:?#\0]/.test(value) || posix.isAbsolute(value) || holdsHomePath(value, base)) unresolved();
  const path = posix.join(base, value);
  if (path === ".." || path.startsWith("../") || path.split("/").some(isSecretsFile) || path.length > 500) unresolved();
  return path;
}

/** Vitest's CLI resolves an explicit config first, then vitest.config.*, then vite.config.* in its root. */
async function vitestConfig(runner: readonly string[], probe: (file: string) => Promise<Probe>): Promise<{ path: string; root: string } | null> {
  const options = new Map<string, string>();
  for (let i = 1; i < runner.length; i++) {
    const arg = runner[i]!;
    const flag = arg.startsWith("--") ? arg.split("=", 1)[0]!.replaceAll("-", "").toLowerCase() : "";
    if (/^-C(?:=|$)/.test(arg) || flag.startsWith("pool") || EXECUTABLE_OPTIONS.has(flag)) unresolved();
    if (flag === "environment" || flag === "reporter" || flag === "reporters") {
      const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : runner[++i];
      const allowed = flag === "environment" ? BUILTIN_ENVIRONMENTS : ["default", "verbose", "tree", "dot", "json", "tap", "tap-flat", "minimal"];
      if (!value || !allowed.includes(value)) unresolved();
      continue;
    }
    const match = /^(--root|-r|--config|-c)(?:=(.*))?$/.exec(arg);
    if (!match) continue;
    const key = match[1] === "--root" || match[1] === "-r" ? "root" : "config";
    const value = match[2] ?? runner[++i];
    if (!value || value.startsWith("-") || options.has(key)) unresolved();
    options.set(key, value);
  }
  const root = localPath(".", options.get("root") ?? ".");
  const config = options.get("config");
  // Older Vitest versions also discover workspaces. A workspace can load additional, independent configs.
  for (const ext of [...CONFIG_EXTS, "json"]) {
    if (await probe(posix.join(root, `vitest.workspace.${ext}`)) !== "missing") unresolved();
  }
  if (config) {
    if (config.split("/").includes("..")) unresolved();
    const path = localPath(root, config);
    if (!/\.[cm]?[jt]s$/.test(path) || await probe(path) !== "file") unresolved();
    return { path, root };
  }
  for (const kind of ["vitest", "vite"]) {
    for (const ext of CONFIG_EXTS) {
      const path = posix.join(root, `${kind}.config.${ext}`);
      const found = await probe(path);
      if (found === "file") return { path, root };
      if (found !== "missing") unresolved();
    }
  }
  return null;
}

type Probe = "missing" | "directory" | "file";
async function inspect(repo: string, rel: string): Promise<Probe> {
  const file = await safePath(repo, rel);
  try {
    const stat = await lstat(file);
    if (stat.isDirectory()) return "directory";
    if (stat.isFile() && stat.nlink === 1) return "file";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "missing";
  }
  return unresolved();
}

/** Like the Worker walk, but include JSON and refuse ambiguous candidates instead of guessing a runner's order. */
async function resolveLocal(from: string, spec: string, node: boolean, probe: (file: string) => Promise<Probe>): Promise<string | null> {
  if (!/^\.\.?(?:\/|$)/.test(spec)) {
    // Node and Workers builtins and bare package imports are outside the local graph. Never follow aliases or URLs.
    if (/^(?:node|cloudflare):[\w/-]+$/.test(spec) || /^(?:@[\w.-]+\/)?[\w-][\w.-]*(?:\/[\w.-]+)*$/.test(spec)) return null;
    return unresolved();
  }
  const base = localPath(posix.dirname(from), spec);
  const ext = posix.extname(base);
  const exact = await probe(base);
  if (exact === "file") return SOURCE_EXTS.includes(ext.slice(1)) ? base : unresolved();
  // Node can append .js to a missing .js path, but it never substitutes a .ts sibling.
  const knownExtension = SOURCE_EXTS.includes(ext.slice(1));
  if (node && (knownExtension || await probe(`${base}.node`) !== "missing")) unresolved();
  const extensions = node ? ["js", "json"] : SOURCE_EXTS;
  const candidates = (TS_SOURCES[ext] ?? []).map((suffix) => base.slice(0, -ext.length) + suffix);
  if (exact === "directory") {
    if (await probe(posix.join(base, "package.json")) !== "missing") unresolved();
    candidates.push(...extensions.map((suffix) => posix.join(base, `index.${suffix}`)));
  }
  if (!knownExtension) candidates.push(...extensions.map((suffix) => `${base}.${suffix}`));
  let found: string | undefined;
  for (const path of candidates) {
    if (await probe(path) !== "file") continue;
    if (found) unresolved();
    found = path;
  }
  return found ?? unresolved();
}

export type RunInputs = { digest: Digest; files: string[]; config?: string; unchanged(): Promise<boolean> };

/** A per-attempt snapshot. Negative probes matter too: a new higher-priority config or import changes the run. */
export async function runInputs(repo: string, runner: readonly string[] | null, wrangler: string, test: string, text: string): Promise<RunInputs | "config" | "imports"> {
  const probes = new Map<string, Probe>();
  const hashes = new Map<string, Digest>([[test, digestText(text)]]);
  let selected: string | undefined;
  let problem: "config" | "imports" = "config";
  const probe = async (file: string) => {
    if (probes.size >= 20_000) unresolved();
    const found = probes.get(file) ?? await inspect(repo, file);
    probes.set(file, found);
    return found;
  };
  const read = async (file: string) => readFileCapped(await safePath(repo, file), WALK_LIMITS.maxFileBytes);
  try {
    const config = runner && await vitestConfig(runner, probe);
    if (config) {
      const { path, root } = config;
      const source = await read(path);
      const parsed = await parseConfig({ path, text: source }, parser);
      if (!parsed.ok || (parsed.value !== null && (typeof parsed.value !== "string" || localPath(root, parsed.value) !== posix.normalize(wrangler)))) unresolved();
      hashes.set(path, digestText(source));
      selected = path;
    }
    problem = "imports";
    // Vitest 5.1.2 detectCodeBlock scans the whole test entry, including strings, before loading its environment.
    const environment = runner && text.match(/@(?:vitest|jest)-environment\s+([\w-]+)\b/)?.[1];
    if (environment && !BUILTIN_ENVIRONMENTS.includes(environment)) unresolved();
    let pending: SourceFile[] = [{ path: test, text, lang: "ts" }];
    let chars = text.length;
    for (let depth = 0; pending.length; depth++) {
      if (depth > WALK_LIMITS.maxDepth) unresolved();
      const parsed = await parseSources(pending, parser);
      pending = [];
      for (const file of parsed) {
        if (!file.ok) unresolved();
        for (const spec of file.imports) {
          const target = await resolveLocal(file.path, spec, runner === null, probe);
          if (!target || hashes.has(target)) continue;
          const content = await read(target);
          chars += content.length;
          if (hashes.size >= WALK_LIMITS.maxFiles || chars > 64 * 1024 * 1024) unresolved();
          hashes.set(target, digestText(content));
          if (!target.endsWith(".json")) pending.push({ path: target, text: content, lang: "ts" });
        }
      }
    }
  } catch {
    return problem;
  }
  return {
    digest: merkle([...hashes]),
    files: [...hashes.keys()],
    config: selected,
    async unchanged() {
      try {
        for (const [file, kind] of probes) if (kind !== "file" && await inspect(repo, file) !== kind) return false;
        for (const [file, hash] of hashes) if (digestText(await read(file)) !== hash) return false;
        return true;
      } catch {
        return false;
      }
    },
  };
}
