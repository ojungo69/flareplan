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

// Doc facts that override or back the schema. durable_objects: the docs say it is not inherited but the schema
// description carries no note (a known disagreement), so both origins are listed. migrations: nothing in the
// schema or the docs says whether named environments inherit it, so it stays unknown.
const OVERLAY: Record<string, { status?: InheritanceStatus; fact: string | null }> = {
  durable_objects: { status: "not_inherited", fact: "SF-env-non-inheritable-def" },
  exports: { status: "inherited", fact: "SF-do-exports-env-inherit" },
  migrations: { status: "unknown", fact: null },
  vars: { fact: "SF-env-bindings-vars-per-env" },
  secrets: { fact: "SF-env-secrets-non-inheritable" },
};

export function buildTable(schema: Schema, schemaSha256: string, wranglerVersion: string): InheritanceTable {
  const top = schema.definitions.RawConfig.properties;
  const env = schema.definitions.RawEnvironment.properties;
  const keys: InheritanceTable["keys"] = {};
  for (const key of [...new Set([...Object.keys(top), ...Object.keys(env)])].sort()) {
    const inEnv = env[key];
    const status: InheritanceStatus = !inEnv ? "top_level_only" : /not (automatically )?inherited/i.test(inEnv.description ?? "") ? "not_inherited" : "inherited";
    const o = OVERLAY[key];
    keys[key] = {
      status: o?.status ?? status,
      sources: [ref(inEnv ? "RawEnvironment" : "RawConfig", key), ...(o?.fact ? [o.fact] : [])],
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
