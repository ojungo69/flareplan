import { lstat } from "node:fs/promises";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parseConfig, parseSources, type SourceFile } from "../collect/code/scan.ts";
import { PARSE_TIMEOUT_MS, WALK_LIMITS } from "../collect/code/walk.ts";
import { type Digest, digest, digestText, merkle } from "../core/canonical.ts";
import { readInOrder } from "../core/io.ts";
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

/** The registered command may select a built-in reporter or environment, but cannot inject a module here. */
function checkRunnerOverride(arg: string, args: Iterator<string, undefined>): void {
  const flag = arg.startsWith("--") ? arg.split("=", 1)[0]!.replaceAll("-", "").toLowerCase() : "";
  if (/^-C(?:=|$)/.test(arg) || flag.startsWith("pool") || EXECUTABLE_OPTIONS.has(flag)) unresolved();
  if (flag !== "environment" && flag !== "reporter" && flag !== "reporters") return;
  const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args.next().value;
  const allowed = flag === "environment" ? BUILTIN_ENVIRONMENTS : ["default", "verbose", "tree", "dot", "json", "tap", "tap-flat", "minimal"];
  if (!value || !allowed.includes(value)) unresolved();
}

function vitestPaths(runner: readonly string[]) {
  const options = new Map<string, string>();
  const args = runner.slice(1).values();
  for (const arg of args) {
    const match = /^(--root|-r|--config|-c)(?:=(.*))?$/.exec(arg);
    if (!match) {
      checkRunnerOverride(arg, args);
      continue;
    }
    const key = match[1] === "--root" || match[1] === "-r" ? "root" : "config";
    const value = match[2] ?? args.next().value;
    if (!value || value.startsWith("-") || options.has(key)) unresolved();
    options.set(key, value);
  }
  return { root: localPath(".", options.get("root") ?? "."), config: options.get("config") };
}

type Probe = "missing" | "directory" | "file";
type ProbePath = (file: string) => Promise<Probe>;

/** Vitest's CLI resolves an explicit config first, then vitest.config.*, then vite.config.* in its root. */
async function vitestConfig(runner: readonly string[], probe: ProbePath): Promise<{ path: string; root: string } | null> {
  const { root, config } = vitestPaths(runner);
  // Older Vitest versions also discover workspaces. A workspace can load additional, independent configs.
  await readInOrder([...CONFIG_EXTS, "json"].values(), async ext => {
    if (await probe(posix.join(root, `vitest.workspace.${ext}`)) !== "missing") unresolved();
  });
  if (config) {
    if (config.split("/").includes("..")) unresolved();
    const path = localPath(root, config);
    if (!/\.[cm]?[jt]s$/.test(path) || await probe(path) !== "file") unresolved();
    return { path, root };
  }
  // Only probes up to the first match can affect which file Vitest loads.
  for (const name of ["vitest", "vite"].flatMap(kind => CONFIG_EXTS.map(ext => `${kind}.config.${ext}`))) {
    const path = posix.join(root, name);
    const found = await probe(path);
    if (found === "file") return { path, root };
    if (found !== "missing") unresolved();
  }
  return null;
}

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

async function uniqueTarget(candidates: string[], probe: ProbePath): Promise<string> {
  let found: string | undefined;
  await readInOrder(candidates.values(), async path => {
    if (await probe(path) !== "file") return;
    if (found) unresolved();
    found = path;
  });
  return found ?? unresolved();
}

/** Like the Worker walk, but include JSON and refuse ambiguous candidates instead of guessing a runner's order. */
async function resolveLocal(from: string, spec: string, node: boolean, probe: ProbePath): Promise<string | null> {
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
  return uniqueTarget(candidates, probe);
}

export type RunInputs = { digest: Digest; files: string[]; config?: string; unchanged(): Promise<boolean> };
type InputProblem = { problem: "config" | "imports"; path: string };

/** A package scope stops at the nearest manifest, the repository root or the node_modules boundary. */
async function nearestPackage(dir: string, probe: ProbePath): Promise<string | undefined> {
  if (posix.basename(dir) === "node_modules") return;
  const path = localPath(dir, "package.json");
  const kind = await probe(path);
  if (kind === "file") return path;
  if (kind !== "missing") unresolved();
  if (dir !== ".") return nearestPackage(posix.dirname(dir), probe);
}

/** Parse one depth at a time. Reads share a file count and a text budget, so charge them in discovery order. */
async function walkTestImports(entry: SourceFile, node: boolean, hashes: Map<string, Digest>, probe: ProbePath, read: (file: string) => Promise<string>) {
  let chars = entry.text.length;
  const include = async (target: string) => {
    if (hashes.size >= WALK_LIMITS.maxFiles) unresolved();
    const content = await read(target);
    chars += content.length;
    if (chars > 64 * 1024 * 1024) unresolved();
    hashes.set(target, digestText(content));
    return content;
  };
  const visit = async (batch: SourceFile[], depth: number): Promise<void> => {
    if (depth > WALK_LIMITS.maxDepth) unresolved();
    const parsed = await parseSources(batch, parser);
    const next: SourceFile[] = [];
    await readInOrder(parsed.values(), async file => {
      if (!file.ok) unresolved();
      await readInOrder(file.imports.values(), async spec => {
        const target = await resolveLocal(file.path, spec, node, probe);
        if (!target || hashes.has(target)) return;
        const content = await include(target);
        if (!target.endsWith(".json")) next.push({ path: target, text: content, lang: "ts" });
      });
    });
    if (next.length) return visit(next, depth + 1);
  };
  await visit([entry], 0);
  // The entry, selected Vitest config and helpers can all inherit their module format from a package.
  await readInOrder([...hashes.keys()].values(), async file => {
    if (!/\.[jt]sx?$/.test(file)) return;
    const manifest = await nearestPackage(posix.dirname(file), probe);
    if (manifest && !hashes.has(manifest)) await include(manifest);
  });
}

/** A per-attempt snapshot. Negative probes matter too: a new higher-priority config or import changes the run. */
export async function runInputs(repo: string, runner: readonly string[] | null, wrangler: string, test: string, text: string): Promise<RunInputs | InputProblem> {
  const probes = new Map<string, Probe>();
  const hashes = new Map<string, Digest>([[test, digestText(text)]]);
  let selected: string | undefined;
  let failure: InputProblem = { problem: "config", path: "config.json#runners" };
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
      failure.path = path;
      const source = await read(path);
      const parsed = await parseConfig({ path, text: source }, parser);
      if (!parsed.ok || (parsed.value !== null && (typeof parsed.value !== "string" || localPath(root, parsed.value) !== posix.normalize(wrangler)))) unresolved();
      hashes.set(path, digestText(source));
      selected = path;
    }
    failure = { problem: "imports", path: "test.file" };
    // Vitest 5.1.2 detectCodeBlock scans the whole test entry, including strings, before loading its environment.
    const environment = runner && /@(?:vitest|jest)-environment\s+([\w-]+)\b/.exec(text)?.[1];
    if (environment && !BUILTIN_ENVIRONMENTS.includes(environment)) unresolved();
    await walkTestImports({ path: test, text, lang: "ts" }, runner === null, hashes, probe, read);
  } catch {
    return failure;
  }
  // Match merkle's UTF-16 order across locales without ever reading a missing manifest.
  const missingPackages = [...probes].flatMap(([file, kind]) =>
    kind === "missing" && posix.basename(file) === "package.json" ? [file] : []);

  const snapshot = {
    digest: merkle([...hashes]),
    missingPackages: missingPackages.toSorted((a, b) => a < b ? -1 : Number(a > b)),
  };
  return {
    digest: snapshot.missingPackages.length ? digest(snapshot) : snapshot.digest,
    files: [...hashes.keys()],
    config: selected,
    async unchanged() {
      try {
        // A changed lookup or digest invalidates the snapshot just like an unreadable file. Stop at the first mismatch.
        await readInOrder(probes.entries(), async ([file, kind]) => {
          if (kind !== "file" && await inspect(repo, file) !== kind) unresolved();
        });
        await readInOrder(hashes.entries(), async ([file, hash]) => {
          if (digestText(await read(file)) !== hash) unresolved();
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}
