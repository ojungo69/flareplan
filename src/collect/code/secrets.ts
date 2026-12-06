import { posix } from "node:path";
import { type Digest, digestText } from "../../core/canonical.ts";
import type { Scope } from "../../core/schema/common.ts";
import { parseSources } from "./scan.ts";
import { listFiles, PARSE_TIMEOUT_MS, readInside, WALK_LIMITS } from "./walk.ts";

const EXAMPLE = ".dev.vars.example";
const DECLARATION = /\.d\.[cm]?ts$/;
const NAME_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const MAX_DECLARATION_FILES = 200;

/**
 * Secret names only, never values (spec §8.1): the names in `.dev.vars.example` and the string members of
 * `interface Env` in `*.d.ts` files under `dir`, minus the names the config declares. `.dev.vars` and `.env*`
 * hold real values and are never opened; dot files are skipped by name, and only the example file is read.
 * Each file read is added to `read` with its digest (spec §8.1 records the hash), `parsed` false when it did
 * not parse and so gave no names.
 */
export async function collectSecretNames(
  repo: string,
  declaredNames: Set<string>,
  dir = ".",
  notExamined: Scope["not_examined"] = [],
  read: { path: string; digest: Digest; parsed: boolean }[] = [],
): Promise<{ name: string; source: string }[]> {
  const out = new Map<string, string>();
  const add = (name: string, source: string) => {
    if (!declaredNames.has(name) && !out.has(name)) out.set(name, source);
  };
  const example = posix.join(dir, EXAMPLE);
  const missing: Scope["not_examined"] = [];
  const text = await readInside(repo, example, WALK_LIMITS.maxFileBytes, missing);
  // An absent example file is normal; any other failure is reported.
  notExamined.push(...missing.filter((m) => m.reason !== "not_configured"));
  if (text !== null) read.push({ path: example, digest: digestText(text), parsed: true });
  for (const line of text?.split("\n") ?? []) {
    const name = NAME_LINE.exec(line)?.[1];
    if (name) add(name, example);
  }
  const paths = await listFiles(repo, dir, (n) => DECLARATION.test(n), notExamined, MAX_DECLARATION_FILES);
  const files = [];
  for (const path of paths) {
    const t = await readInside(repo, path, WALK_LIMITS.maxFileBytes, notExamined);
    if (t !== null) files.push({ path, text: t, lang: "dts" as const });
  }
  for (const [i, r] of (await parseSources(files, { timeoutMs: PARSE_TIMEOUT_MS })).entries()) {
    read.push({ path: r.path, digest: digestText(files[i]!.text), parsed: r.ok });
    // A syntax error has no reason; a timeout has no scope reason of its own.
    if (!r.ok) notExamined.push({ item: r.path, reason: r.reason === undefined ? "unsupported_syntax" : r.reason === "timeout" ? "other" : r.reason });
    for (const name of r.envMembers ?? []) add(name, r.path);
  }
  return [...out].map(([name, source]) => ({ name, source })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
