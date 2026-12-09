// Builds catalog/wrangler-keys.json (the environment inheritance table, spec §8.1) from the vendored
// wrangler config schema. Usage: pnpm gen:wrangler-keys
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { sha256Hex } from "../src/core/canonical.ts";
import { InheritanceTable, type InheritanceStatus } from "../src/core/schema/config.ts";

interface Schema {
  definitions: { RawConfig: { properties: Record<string, unknown> }; RawEnvironment: { properties: Record<string, { description?: string }> } };
}

const ref = (def: string, key: string) => `wrangler-schema#${def}.${key}`;

// Doc facts that override or back the schema. Keep the existing conservative treatment of legacy migrations.
const OVERLAY: Record<string, { status?: InheritanceStatus; fact: string | null }> = {
  durable_objects: { status: "not_inherited", fact: "SF-env-non-inheritable-def" },
  exports: { status: "inherited", fact: "SF-do-exports-env-inherit" },
  migrations: { status: "unknown", fact: null },
  vars: { fact: "SF-env-bindings-vars-per-env" },
  secrets: { fact: "SF-env-secrets-non-inheritable" },
};

// RawEnvironment describes which keys are allowed in env, not which inherit. Use the pinned validator for
// positive inheritance claims the schema's descriptions cannot establish, including helper-normalized keys.
const VALIDATION_VERSION = "4.171.0";
const VALIDATION_SOURCE = `https://github.com/cloudflare/workers-sdk/blob/wrangler@${VALIDATION_VERSION}/packages/workers-utils/src/config/validation.ts`;
const INHERITED = new Set([
  "access", "account_id", "assets", "base_dir", "build", "cache", "compatibility_date", "compatibility_flags", "compliance_region",
  "find_additional_modules", "first_party_worker", "jsx_factory", "jsx_fragment", "keep_names", "limits", "logfwdr", "logpush",
  "main", "minify", "name", "no_bundle", "observability", "placement", "preserve_file_names", "preview_urls", "previews",
  "python_modules", "route", "routes", "rules", "triggers", "tsconfig", "upload_source_maps", "workers_dev",
]);
const NOT_INHERITED = new Set(["k2", "version_metadata"]);

export function buildTable(schema: Schema, schemaSha256: string, wranglerVersion: string): InheritanceTable {
  const top = schema.definitions.RawConfig.properties;
  const env = schema.definitions.RawEnvironment.properties;
  const keys: InheritanceTable["keys"] = {};
  for (const key of [...new Set([...Object.keys(top), ...Object.keys(env)])].sort()) {
    const inEnv = env[key];
    const o = OVERLAY[key];
    let validation: InheritanceStatus | null = null;
    if (wranglerVersion === VALIDATION_VERSION && inEnv) {
      if (NOT_INHERITED.has(key)) validation = "not_inherited";
      else if (INHERITED.has(key)) validation = "inherited";
    }
    let status: InheritanceStatus = "unknown";
    if (!inEnv) status = "top_level_only";
    else if (/not (automatically )?inherited/i.test(inEnv.description ?? "")) status = "not_inherited";
    keys[key] = {
      status: o?.status ?? validation ?? status,
      sources: [ref(inEnv ? "RawEnvironment" : "RawConfig", key), ...(o?.fact ? [o.fact] : []), ...(validation ? [VALIDATION_SOURCE] : [])],
    };
  }
  return InheritanceTable.parse({ wrangler_version: wranglerVersion, schema_sha256: schemaSha256, keys });
}

/** The wrangler version is recorded in vendor/wrangler/NOTICE.md next to the schema; the schema itself has none. */
export function wranglerVersionFromNotice(notice: string): string {
  const m = /version (\d+\.\d+\.\d+)/.exec(notice);
  if (!m?.[1]) throw new Error("NOTICE.md next to the schema does not state the wrangler version");
  return m[1];
}

// import.meta.main is newer than the supported Node floor (22.12); comparing paths works everywhere and is false under vitest.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  const file = process.argv[2];
  if (!file) throw new Error("usage: node scripts/wrangler-keys.ts <path-to-config-schema.json>");
  const bytes = readFileSync(file);
  const version = wranglerVersionFromNotice(readFileSync(join(dirname(file), "NOTICE.md"), "utf8"));
  const table = buildTable(JSON.parse(bytes.toString("utf8")) as Schema, sha256Hex(bytes), version);
  writeFileSync(new URL("../catalog/wrangler-keys.json", import.meta.url), `${JSON.stringify(table, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ written: "catalog/wrangler-keys.json", keys: Object.keys(table.keys).length })}\n`);
}
