import { digestText, type Digest } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import { readFileCapped, safePath } from "../../core/paths.ts";
import type { Scope } from "../../core/schema/common.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import { detectConfig } from "./detect.ts";
import { loadInheritanceTable } from "./inheritance.ts";
import { normalizeConfig } from "./normalize.ts";
import { readConfigTs, readJsonc, readToml, type RawConfigRead } from "./read.ts";

type NotExamined = Scope["not_examined"];

const MAX_CONFIG_BYTES = 256 * 1024;
const item = (s: string) => s.slice(0, 300);

async function readCapped(repo: string, rel: string, notExamined: NotExamined): Promise<string | null> {
  try {
    return await readFileCapped(await safePath(repo, rel), MAX_CONFIG_BYTES);
  } catch (e) {
    if (!(e instanceof FlareplanError)) throw e;
    const reason = e.code === "E_VALIDATION" ? "too_large" : e.code === "E_NOT_FOUND" ? "not_configured" : "outside_root";
    notExamined.push({ item: rel, reason });
    return null;
  }
}

export interface LoadedConfig {
  config: ProjectConfig | null;
  /** The config file that was read, for the snapshot's file list; null when none was read. */
  file: { path: string; digest: Digest } | null;
  notExamined: NotExamined;
}

/** Picks and reads the project's Wrangler or cf config (spec §8.1). Several candidates and no `config:` setting: none is picked. */
export async function loadProjectConfig(repo: string, settings: ProjectSettings): Promise<LoadedConfig> {
  const notExamined: NotExamined = [];
  const { chosen, candidates } = await detectConfig(repo, settings.config);
  if (chosen === null) {
    // Several configs and no `config:` in flareplan.yaml: never pick one silently.
    const named = settings.config !== undefined;
    notExamined.push(
      named ? { item: item(settings.config as string), reason: "unsupported_syntax" } : { item: item(candidates.length > 1 ? candidates.join(", ") : "wrangler.jsonc"), reason: "not_configured" },
    );
    return { config: null, file: null, notExamined };
  }
  const text = await readCapped(repo, chosen.file, notExamined);
  if (text === null) return { config: null, file: null, notExamined };
  const file = { path: chosen.file, digest: digestText(text) };

  const read: RawConfigRead = chosen.format === "wrangler-toml" ? readToml(text) : chosen.format === "cloudflare-config-ts" ? await readConfigTs(text, chosen.file) : readJsonc(text);
  if (read.unreadable) {
    notExamined.push({ item: item(chosen.file), reason: read.unreadable.reason });
    return { config: null, file, notExamined };
  }
  if (read.errors.length > 0 || typeof read.value !== "object" || read.value === null || Array.isArray(read.value)) {
    notExamined.push({ item: item(chosen.file), reason: "unsupported_syntax" });
    return { config: null, file, notExamined };
  }

  const config = { ...normalizeConfig(read, chosen.file, chosen.format, loadInheritanceTable(), file.digest), candidates: candidates.includes(chosen.file) ? candidates : [chosen.file, ...candidates] };
  // What the reader could not resolve is reported, not dropped (spec §6.6 scope).
  for (const d of config.dynamic) notExamined.push({ item: item(`${chosen.file}#${d.path}`), reason: "unsupported_syntax" });
  for (const k of config.unknown_keys) notExamined.push({ item: item(`${chosen.file}#${k.path}`), reason: "unknown_binding_kind" });
  for (const env of config.environments) {
    for (const u of env.unresolved) notExamined.push({ item: item(`${chosen.file}#${env.name === "default" ? "" : `env.${env.name}.`}${u.key}`), reason: "other" });
  }
  return { config, file, notExamined };
}
