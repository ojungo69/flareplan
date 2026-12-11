import { describe, expect, it } from "vitest";
import { digestText } from "../../../src/core/canonical.ts";
import { loadInheritanceTable } from "../../../src/collect/config/inheritance.ts";
import { BINDING_KEYS, HOME_CHECKED, HOME_PATH_REASON, normalizeConfig } from "../../../src/collect/config/normalize.ts";
import { pathKey, readJsonc, type RawConfigRead } from "../../../src/collect/config/read.ts";
import type { ProjectConfig } from "../../../src/core/schema/config.ts";

// Decision 21: HOME_CHECKED is the list of keys the reader leaves unresolved because a string there holds a home path.
// config.coverage and the audit rows (test/audit/home-path-coverage-*.test.ts) are keyed on it, so it must match what
// the reader does: a home path is put in every key and every string of a config that uses each kind of key the reader
// knows, one at a time, and every key the reader then lists for it must be in HOME_CHECKED, and every entry reached.
// A section the inheritance table knows that declares no binding (observability) is listed by its own name when a part
// that is not literal sits under a key of it that holds a home path (review of PR #19, C16): config.coverage shows it
// as unknown_keys, and attest does not refuse for it.

const table = loadInheritanceTable();
const ID = "0000000000000000000000000000000a";
const HOME = "/Users/x/h";
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Path = (string | number)[];

const NAMED = new Set(["kv_namespaces", "d1_databases", "r2_buckets", "queues", "durable_objects", "services", "unsafe", "vars"]);
const NAME_MAPS = ["wasm_modules", "text_blobs", "data_blobs"];
const NAMED_BY_NAME = new Set(["ratelimits", "send_email"]);
const others = BINDING_KEYS.filter((k) => !NAMED.has(k) && !NAME_MAPS.includes(k));

const scope: Record<string, Json> = {
  main: "src/index.ts",
  tsconfig: "tsconfig.json",
  kv_namespaces: [{ binding: "KV", id: ID, preview_id: ID }],
  d1_databases: [{ binding: "DB", database_id: ID, database_name: "db", preview_database_id: ID, migrations_dir: "migrations", migrations_pattern: "migrations/*.sql" }],
  r2_buckets: [{ binding: "R2", bucket_name: "b", preview_bucket_name: "pb", jurisdiction: "eu" }],
  queues: { producers: [{ binding: "QP", queue: "q" }], consumers: [{ queue: "q", dead_letter_queue: "dlq" }] },
  durable_objects: { bindings: [{ name: "DO", class_name: "C", script_name: "s", environment: "e" }] },
  services: [{ binding: "SVC", service: "svc", environment: "e", entrypoint: "E" }],
  unsafe: { bindings: [{ name: "U", type: "x" }] },
  vars: { V: "v" },
  ...Object.fromEntries(others.map((k) => [k, [{ [NAMED_BY_NAME.has(k) ? "name" : "binding"]: `B_${k}` }]])),
  ...Object.fromEntries(NAME_MAPS.map((k) => [k, { [`M_${k}`]: "a.bin" }])),
  secrets: { required: ["S"] },
  triggers: { crons: ["0 * * * *"] },
  exports: { C: { type: "durable-object", state: "s", storage: "sqlite" } },
  migrations: [{ tag: "v1", new_classes: ["C"], new_sqlite_classes: ["D"] }],
  observability: { enabled: true },
  unknown_key: true,
};
// The environment's copy is its own: a variant puts a home path in one place, never in both scopes at once.
const BASE: Json = { name: "w", compatibility_date: "2026-11-01", ...scope, env: { staging: { name: "w-staging", ...structuredClone(scope) } } };

/** Every path to a string and to an object key in `v`. */
function places(v: Json, at: Path = []): { strings: Path[]; keys: Path[] } {
  const out = { strings: [] as Path[], keys: [] as Path[] };
  if (typeof v === "string") out.strings.push(at);
  else if (Array.isArray(v)) v.forEach((x, i) => merge(out, places(x, [...at, i])));
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      out.keys.push([...at, k]);
      merge(out, places(x, [...at, k]));
    }
  }
  return out;
}
const merge = (a: { strings: Path[]; keys: Path[] }, b: { strings: Path[]; keys: Path[] }) => {
  a.strings.push(...b.strings);
  a.keys.push(...b.keys);
};
const parentOf = (root: Json, path: Path): Record<string, Json> | Json[] => path.slice(0, -1).reduce<Json>((cur, seg) => (cur as Record<string, Json>)[seg as string]!, root) as Record<string, Json>;
/** A copy of `root` with the string at `path` set to `to`. */
function withString(root: Json, path: Path, to: string): Json {
  const copy = structuredClone(root);
  (parentOf(copy, path) as Record<string, Json>)[path.at(-1) as string] = to;
  return copy;
}
/** A copy of `root` with the key at `path` renamed to `to`, its value set to `value` (or kept). */
function withKey(root: Json, path: Path, to: string, value?: Json): Json {
  const copy = structuredClone(root);
  const parent = parentOf(copy, path) as Record<string, Json>;
  const entries = Object.entries(parent).map(([k, x]) => (k === path.at(-1) ? [to, value === undefined ? x : value] : [k, x]) as [string, Json]);
  for (const k of Object.keys(parent)) delete parent[k];
  Object.assign(parent, Object.fromEntries(entries));
  return copy;
}

const normalize = (read: RawConfigRead): ProjectConfig => normalizeConfig(read, "wrangler.jsonc", "wrangler-jsonc", table, digestText("x"));
/** A key the reader may list for a home path: one in HOME_CHECKED, or a section the inheritance table knows. */
const listable = (k: string) => HOME_CHECKED.includes(k) || Object.hasOwn(table.keys, k);
const homeKeys = (c: ProjectConfig) => c.environments.flatMap((e) => e.unresolved.filter((u) => u.reason === HOME_PATH_REASON).map((u) => u.key));

const { strings, keys } = places(BASE);
/** The config with a home path in one string or one key, for every string and key of BASE. */
const variants = () => [
  ...strings.map((p) => ({ what: `string at ${pathKey(p)}`, value: withString(BASE, p, HOME) })),
  ...keys.map((p) => ({ what: `key at ${pathKey(p)}`, value: withKey(BASE, p, HOME) })),
];

describe("HOME_CHECKED lists every key the reader leaves unread for a home path", () => {
  it("a home path in any string or key: the reader lists only keys in HOME_CHECKED, and keeps no home path", () => {
    for (const { what, value } of variants()) {
      const c = normalize(readJsonc(JSON.stringify(value)));
      expect(JSON.stringify(c), what).not.toContain("/Users/x");
      for (const k of homeKeys(c)) expect(HOME_CHECKED, `${what} lists ${k}`).toContain(k);
    }
  });

  it("a key that holds a home path, with a value that is not a literal or a spread inside it: the scope lists the home path", () => {
    for (const p of keys) {
      // A computed value under the key, and a spread inside an object written under it (C14, C5 of the review).
      for (const [what, value, kept] of [["computed", null, undefined], ["spread", {}, []]] as const) {
        const read: RawConfigRead = { value: withKey(BASE, p, HOME, value), lineOf: () => 1, errors: [], dynamic: [{ path: pathKey([...p.slice(0, -1), HOME]), line: 1, ...(kept ? { kept: [...kept] } : {}) }] };
        const c = normalize(read);
        const label = `${what} under a home key at ${pathKey(p)}`;
        expect(JSON.stringify(c), label).not.toContain("/Users/x");
        expect(homeKeys(c).length, label).toBeGreaterThan(0);
        for (const k of homeKeys(c)) expect(listable(k), `${label} lists ${k}`).toBe(true);
      }
    }
  });

  it("a known section that declares no binding is listed by its own name, not as unknown_keys (C16)", () => {
    const p = ["observability", "enabled"];
    const read: RawConfigRead = { value: withKey(BASE, p, HOME, null), lineOf: () => 1, errors: [], dynamic: [{ path: pathKey(["observability", HOME]), line: 1 }] };
    expect(normalize(read).environments[0]!.unresolved).toContainEqual({ key: "observability", reason: HOME_PATH_REASON });
  });

  it("every entry of HOME_CHECKED is reached by some home path", () => {
    const reached = new Set(variants().flatMap(({ value }) => homeKeys(normalize(readJsonc(JSON.stringify(value))))));
    expect([...reached].sort()).toEqual([...new Set(HOME_CHECKED)].sort());
  });
});
