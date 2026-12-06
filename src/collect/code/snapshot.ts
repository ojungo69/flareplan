// shortcut: Task 6 slice stub. It finds `env.X` with a regex (no destructuring; comments and strings are not
// skipped). Owner: plan Task 8, which replaces it; config reading lives in ../config/load.ts (Task 7).
import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { digest, digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { makeId } from "../../core/ids.ts";
import { readFileCapped, safePath } from "../../core/paths.ts";
import { CodeSnapshot } from "../../core/schema/code.ts";
import type { Scope } from "../../core/schema/common.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import { loadProjectConfig } from "../config/load.ts";

type CodeFact = CodeSnapshot["facts"][number];
type NotExamined = Scope["not_examined"];

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;
const SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const ENV_USE = /\benv\.([A-Za-z_$][\w$]*)/g;

async function readCapped(repo: string, rel: string, max: number, notExamined: NotExamined): Promise<string | null> {
  try {
    return await readFileCapped(await safePath(repo, rel), max);
  } catch (e) {
    if (!(e instanceof FlareplanError)) throw e;
    const reason = e.code === "E_VALIDATION" ? "too_large" : e.code === "E_NOT_FOUND" ? "not_configured" : "outside_root";
    notExamined.push({ item: rel, reason });
    return null;
  }
}

/** Source files under `dir`, skipping dot entries, node_modules and symlinks (never followed out of the repo). */
async function listSources(repo: string, dir: string, notExamined: NotExamined): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(await safePath(repo, rel), { withFileTypes: true });
    } catch (e) {
      if (!(e instanceof FlareplanError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      notExamined.push({ item: rel, reason: e instanceof FlareplanError ? "outside_root" : "not_configured" });
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = rel === "." ? e.name : posix.join(rel, e.name);
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isSymbolicLink()) notExamined.push({ item: path, reason: "outside_root" });
      else if (e.isDirectory()) await walk(path);
      else if (e.isFile() && SOURCE.test(e.name)) {
        if (out.length >= MAX_FILES) notExamined.push({ item: path, reason: "too_large" });
        // A code key cannot hold whitespace or '#'.
        else if (/[\s#]/.test(path)) notExamined.push({ item: path, reason: "other" });
        else out.push(path);
      }
    }
  };
  await walk(dir);
  return out;
}

function envUses(path: string, text: string): CodeFact[] {
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const seen = new Map<string, number>();
  const facts: CodeFact[] = [];
  let line = 1;
  for (const m of text.matchAll(ENV_USE)) {
    const name = m[1]!;
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    const index = m.index + "env.".length;
    // Matches come in source order, so the line cursor only moves forward.
    while (line < lineStarts.length && lineStarts[line]! <= index) line++;
    // Spec §6.4 keys env.use by the binding name; ~n numbers repeats in the same file.
    facts.push({
      kind: "env.use",
      key: `env.use:${path}#${name}${n > 1 ? `~${n}` : ""}`,
      binding: name,
      fn: "<unknown>",
      loc: { file: path, line, column: index - lineStarts[line - 1]! },
    });
  }
  return facts;
}

export async function buildCodeSnapshot(repo: string, settings: ProjectSettings, now: string): Promise<CodeSnapshot> {
  const notExamined: NotExamined = [];
  const files: { path: string; digest: CodeSnapshot["digest"] }[] = [];
  const loaded = await loadProjectConfig(repo, settings);
  const config: ProjectConfig | null = loaded.config;
  notExamined.push(...loaded.notExamined);
  if (loaded.file) files.push(loaded.file);
  const facts: CodeFact[] = [];
  // Wrangler resolves `main` against the config file's directory.
  const main = config?.main ? posix.join(posix.dirname(config.file), config.main) : null;
  for (const path of await listSources(repo, main ? posix.dirname(main) : ".", notExamined)) {
    const text = await readCapped(repo, path, MAX_FILE_BYTES, notExamined);
    if (text === null) continue;
    files.push({ path, digest: digestText(text) });
    facts.push(...envUses(path, text));
  }
  // The digest covers content only (not the time or git HEAD), so equal trees give equal digests and reuse.
  const body = {
    files,
    config,
    facts,
    secret_names: [],
    unique_constraints: [],
    scope: { examined: files.map((f) => f.path), not_examined: notExamined },
  };
  const d = digest(body);
  return CodeSnapshot.parse({ kind: "CodeSnapshot", id: makeId("SNAP", "code", d), taken_at: now, git_head: null, ...body, digest: d });
}
