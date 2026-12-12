import { posix } from "node:path";
import { type Digest, digestText } from "../../core/canonical.ts";
import type { Scope } from "../../core/schema/common.ts";
import { CONFIG_NAMES } from "../config/detect.ts";
import { parseSources } from "./scan.ts";
import { listFiles, PARSE_TIMEOUT_MS, readInside, recordProbedDir, WALK_LIMITS } from "./walk.ts";

const EXAMPLE = ".dev.vars.example";
const DECLARATION = /\.d\.[cm]?ts$/;
// One entry per match, its value included: a quoted value may span lines (dotenv allows it), and a `NAME=` on one of
// those lines is part of the value, not a name.
const ENTRY = /^[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)[ \t]*=[ \t]*(?:'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|`(?:\\[\s\S]|[^`\\])*`|.*)/gm;
const MAX_DECLARATION_FILES = 200;

/**
 * Secret names only, never values (spec §8.1): the names in `.dev.vars.example` and the string members of
 * `interface Env` in `*.d.ts` files under `dir` (not in another Worker's sub-directory), minus the names the config
 * declares. `.dev.vars` and `.env*` hold real values and are never opened; dot files are skipped by name, and only
 * the example file is read.
 * Each file read is added to `read` with its digest (spec §8.1 records the hash), `parsed` false when it did
 * not parse and so gave no names.
 */
export async function collectSecretNames(
  repo: string,
  declaredNames: Set<string>,
  dir = ".",
  notExamined: Scope["not_examined"] = [],
  read: { path: string; digest: Digest; parsed: boolean }[] = [],
  probedDirs?: Set<string>,
): Promise<{ name: string; source: string }[]> {
  recordProbedDir(probedDirs, dir);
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
  for (const m of text?.matchAll(ENTRY) ?? []) add(m[1]!, example);
  // A sub-directory with its own Wrangler or cf config is another Worker: its `interface Env` names its secrets.
  const otherWorker = (names: string[]) => CONFIG_NAMES.some((c) => names.includes(c));
  const paths = await listFiles(repo, dir, (n) => DECLARATION.test(n), notExamined, MAX_DECLARATION_FILES, otherWorker, { probedDirs });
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
