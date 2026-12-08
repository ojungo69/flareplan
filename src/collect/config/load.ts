import { digestText, type Digest } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { readFileCapped, safePath } from "../../core/paths.ts";
import type { Scope } from "../../core/schema/common.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import { bracketDepth } from "../code/scan.ts";
import { detectConfig } from "./detect.ts";
import { loadInheritanceTable } from "./inheritance.ts";
import { normalizeConfig } from "./normalize.ts";
import { readConfigTs, readJsonc, readToml, type RawConfigRead } from "./read.ts";

type NotExamined = Scope["not_examined"];

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_BRACKET_DEPTH = 1000;
const item = (s: string) => s.slice(0, 300);

async function readCapped(repo: string, rel: string, notExamined: NotExamined): Promise<string | null> {
  try {
    return await readFileCapped(await safePath(repo, rel), MAX_CONFIG_BYTES);
  } catch (e) {
    // A file system error (no permission, say) leaves the file not examined, as walk.ts records it: never a crash.
    const fsError = typeof (e as NodeJS.ErrnoException | null)?.code === "string";
    if (!(e instanceof FlareplanError) && !fsError) throw e;
    let reason: NotExamined[number]["reason"] = "other";
    if (e instanceof FlareplanError) {
      if (e.code === "E_VALIDATION") reason = "too_large";
      else if (e.code === "E_NOT_FOUND") reason = "not_configured";
      else reason = "outside_root";
    }
    notExamined.push({ item: rel, reason });
    return null;
  }
}

export interface LoadedConfig {
  config: ProjectConfig | null;
  /** The config file that was read, for the snapshot's file list; null when none was read. */
  file: { path: string; digest: Digest } | null;
  notExamined: NotExamined;
  tsconfig?: { paths: string[]; unresolved: boolean };
}

function extractTsconfigMeta(rawValue: unknown, config: ProjectConfig): { paths: string[]; unresolved: boolean } {
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  const paths = new Set<string>();
  let unresolved = config.environments.some((env) => env.unresolved.some((u) => u.key === "*" || u.key === "env" || u.key === "tsconfig"));
  const readField = (obj: Record<string, unknown>, envIdx: number) => {
    if (!Object.hasOwn(obj, "tsconfig")) return;
    const val = obj.tsconfig;
    if (typeof val === "string" && val.trim() !== "") {
      const env = config.environments[envIdx];
      if (!env?.unresolved.some((u) => u.key === "*" || u.key === "tsconfig")) paths.add(val.trim());
    } else {
      unresolved = true;
    }
  };
  if (isObj(rawValue)) {
    readField(rawValue, 0);
    if (isObj(rawValue.env)) {
      const entries = Object.entries(rawValue.env);
      for (const [name, envRaw] of entries) {
        if (!isObj(envRaw)) continue;
        const idx = config.environments.findIndex((e, i) => i > 0 && e.name === name);
        if (idx > 0) readField(envRaw, idx);
      }
    }
  }
  return { paths: [...paths], unresolved };
}

/** Picks and reads the project's Wrangler or cf config (spec §8.1). Several candidates and no `config:` setting: none is picked. */
export async function loadProjectConfig(repo: string, settings: ProjectSettings): Promise<LoadedConfig> {
  const notExamined: NotExamined = [];
  const { chosen, candidates, incompleteReason } = await detectConfig(repo, settings.config);
  if (chosen === null) {
    // Several configs, or one from a scan that could not finish, and no `config:` in flareplan.yaml: never pick one
    // silently. Each candidate is named, so the question to the user can list them; with none found, an incomplete
    // scan must not report the config as absent (`not_configured`).
    if (settings.config !== undefined) notExamined.push({ item: item(settings.config), reason: "unsupported_syntax" });
    else if (candidates.length === 0) notExamined.push({ item: "wrangler config", reason: incompleteReason ?? "not_configured" });
    else for (const c of candidates) notExamined.push({ item: item(c), reason: "not_configured" });
    return { config: null, file: null, notExamined };
  }
  const text = await readCapped(repo, chosen.file, notExamined);
  if (text === null) return { config: null, file: null, notExamined };
  const file = { path: chosen.file, digest: digestText(text) };
  const tooDeep = () => {
    notExamined.push({ item: item(chosen.file), reason: "too_deep" });
    return { config: null, file, notExamined };
  };
  // Spec §8.1: nesting deeper than 1,000 is turned away cheaply, before a recursive reader can overflow the stack.
  if (chosen.format !== "cloudflare-config-ts" && bracketDepth(text) > MAX_BRACKET_DEPTH) return tooDeep();

  let read: RawConfigRead;
  let normalized: ProjectConfig;
  try {
    read = chosen.format === "wrangler-toml" ? readToml(text) : chosen.format === "cloudflare-config-ts" ? await readConfigTs(text, chosen.file) : readJsonc(text);
    if (read.unreadable) {
      notExamined.push({ item: item(chosen.file), reason: read.unreadable.reason });
      return { config: null, file, notExamined };
    }
    if (read.errors.length > 0 || typeof read.value !== "object" || read.value === null || Array.isArray(read.value)) {
      notExamined.push({ item: item(chosen.file), reason: "unsupported_syntax" });
      return { config: null, file, notExamined };
    }
    normalized = normalizeConfig(read, chosen.file, chosen.format, loadInheritanceTable(), file.digest);
  } catch (e) {
    // A stack overflow on nesting the guard did not catch: the file is not examined, and its text never reported.
    if (e instanceof RangeError) return tooDeep();
    throw e;
  }

  const config = { ...normalized, candidates: candidates.includes(chosen.file) ? candidates : [chosen.file, ...candidates] };
  const tsconfig = extractTsconfigMeta(read.value, config);
  // What the reader could not resolve is reported, not dropped (spec §6.6 scope).
  for (const d of config.dynamic) notExamined.push({ item: item(`${chosen.file}#${d.path}`), reason: "unsupported_syntax" });
  for (const k of config.unknown_keys) notExamined.push({ item: item(`${chosen.file}#${k.path}`), reason: "unknown_binding_kind" });
  for (const env of config.environments) {
    for (const u of env.unresolved) notExamined.push({ item: item(`${chosen.file}#${env.name === "default" ? "" : `env.${env.name}.`}${u.key}`), reason: "other" });
  }
  return { config, file, notExamined, tsconfig };
}
