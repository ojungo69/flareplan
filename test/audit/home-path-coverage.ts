// Harness for the home-path coverage audit (decision 21, its addendum on the catch-all for unread parts): a config the reader leaves
// partly unread because a string holds a home path must leave the run open, never `complete`, and never print the
// path; the same config without the home path must reach `complete`. Each row swaps one string of a config that is
// `complete` with nothing else open: no requirement, resources that exist in fixtures/account/basic, trivial code.
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { replayExec } from "../../src/collect/account/fixture.ts";
import { main } from "../../src/cli.ts";
import { type Envelope as EnvelopeT, Envelope } from "../../src/core/schema/actions.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";

const FX = (p: string) => fileURLToPath(new URL(`../../fixtures/${p}`, import.meta.url));
const NOW = "2026-12-06T10:05:00.000Z";

export const H = "/Users/x";
export const HOME_DONE_WHEN = /holds? no home-directory path/;
export const TOP = { name: "booking-api", main: "src/index.ts", compatibility_date: "2026-11-01", account_id: "00000000000000000000000000000001" };
export const CODE = "export default { fetch() { return new Response('ok'); } };\n";
export const DO_CODE = "export class Counter {}\nexport default { fetch() { return new Response('ok'); } };\n";
// Resources fixtures/account/basic lists.
export const KV_ID = "0000000000000000000000000000000a";
export const D1 = { database_id: "00000000-0000-4000-8000-000000000041", database_name: "example-name-14" };
export const R2 = "example-name-16";
export const Q = "example-queue-name-1";
export const DLQ = "example-queue-name-9";
export const DO = { class_name: "example-class-1", script_name: "example-script-7" };
export const SVC = "example-name-2";

/** A repository state: the Wrangler config (an object for wrangler.jsonc, text for cloudflare.config.ts), code, files. */
export interface Setup {
  config: object | string;
  /** Where the config sits; wrangler.jsonc at the root by default. */
  configFile?: string;
  code?: string;
  files?: Record<string, string>;
}
export interface Out {
  exit: number;
  env: EnvelopeT;
  raw: string;
}
export type Command = "inspect" | "check" | "next" | "report";
const ARGV: Record<Command, string[]> = {
  inspect: ["inspect", "--account", "--json"],
  check: ["check", "--json"],
  next: ["next", "--json"],
  report: ["report", "--format", "json", "--json"],
};

/** Runs `commands` in order on a fresh copy of booking-kv set up as `setup`. */
export async function runAll(setup: Setup, commands: Command[] = ["inspect", "check", "next", "report"]): Promise<Partial<Record<Command, Out>>> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "fp-audit-home-")));
  const saved = process.env.FLAREPLAN_HOME;
  process.env.FLAREPLAN_HOME = join(base, "home");
  const repo = join(base, "repo");
  try {
    await cp(FX("workers/booking-kv"), repo, { recursive: true });
    // Nothing else open: no requirement, no other binding, and code that reads nothing off the env.
    await rm(join(repo, ".flareplan/inputs"), { recursive: true, force: true });
    await rm(join(repo, "src/booking.ts"), { force: true });
    await writeFile(join(repo, "src/index.ts"), setup.code ?? CODE);
    const configFile = setup.configFile ?? (typeof setup.config === "string" ? "cloudflare.config.ts" : "wrangler.jsonc");
    if (configFile !== "wrangler.jsonc") {
      await rm(join(repo, "wrangler.jsonc"));
      const settings = join(repo, ".flareplan/flareplan.yaml");
      await writeFile(settings, (await readFile(settings, "utf8")).replace("config: wrangler.jsonc", `config: ${configFile}`));
    }
    const files = { ...setup.files, [configFile]: typeof setup.config === "string" ? setup.config : JSON.stringify(setup.config) };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), text);
    }
    const out: Partial<Record<Command, Out>> = {};
    for (const command of commands) {
      let raw = "";
      const exit = await main(ARGV[command], {
        cwd: repo,
        now: NOW,
        exec: replayExec(FX("account/basic")),
        fetcher: async () => {
          throw new Error("offline");
        },
        stdout: (s) => (raw += s),
      });
      out[command] = { exit, env: Envelope.parse(JSON.parse(raw)), raw };
    }
    return out;
  } finally {
    if (saved === undefined) delete process.env.FLAREPLAN_HOME;
    else process.env.FLAREPLAN_HOME = saved;
    await rm(base, { recursive: true, force: true });
  }
}

export const checkResults = (out: Out | undefined): CheckResult[] =>
  (out?.env.results ?? []).filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r);

/** One row: a config with a home path in one place, and the same config without it. */
export interface Row {
  /** The HOME_CHECKED key the row covers. */
  key: string;
  what: string;
  home: Setup;
  plain: Setup;
  /** Config text that must not reach config.coverage's result (a key the reader does not list). */
  absent?: string;
  /** For a path read but never shown: its target is not there, so neither run ends complete. */
  missing?: true;
  /** A value the plain config writes: read, so inspect shows it (a field only some configs write, say). */
  shown?: string;
}

/** No command prints the text, and none lists an empty untrusted entry (a value not read has no text to show). */
function expectUnshown(outs: Partial<Record<Command, Out>>, text: string): void {
  for (const [command, out] of Object.entries(outs)) {
    expect.soft(out.raw, `${command} prints ${text}`).not.toContain(text);
    expect.soft(out.env.untrusted.filter((u) => u.text === ""), `${command} lists an empty untrusted text`).toEqual([]);
  }
}

/**
 * The home path is not read: check, next and report are not complete, an Action asks for a value without a home path,
 * and no command prints it. Without it, check is complete. Soft, so a row lists every way it fails.
 */
export async function expectUnread(row: Row): Promise<void> {
  const home = await runAll(row.home);
  expectUnshown(home, H);
  // Open for the unread part itself, not for a crash: no error, Actions pending, among them config.coverage's own for
  // this row's key (another rule's Action with the same words proves nothing about the backstop).
  for (const command of ["check", "next", "report"] as const) {
    const env = home[command]!.env;
    expect.soft(env.errors, `${command}'s errors with the home path`).toEqual([]);
    expect.soft(["needs_input", "blocked_on_human"], `${command} with the home path`).toContain(env.state);
    const own = env.actions.filter((a) => a.why.template === "config_home_path_unread" && String(a.why.params.keys).split(", ").includes(row.key));
    expect.soft(own.map((a) => a.done_when), `${command}: config.coverage asks for ${row.key} without a home path`).toContainEqual(expect.stringMatching(HOME_DONE_WHEN));
  }
  // The backstop itself, whatever other rule also reports the part: other rules' Actions prove nothing about it.
  const coverage = checkResults(home.check).filter((r) => r.rule === "config.coverage");
  expect.soft(coverage.map((r) => r.status), "config.coverage with the home path").toContain("unknown");
  if (row.absent) expect.soft(JSON.stringify(coverage), "config.coverage names the config's own key").not.toContain(row.absent);
  const plain = await runAll(row.plain, ["inspect", "check"]);
  expect.soft(plain.check!.env.state, "check without the home path").toBe("complete");
  expect.soft(plain.check!.exit, "check's exit without the home path").toBe(0);
  expect.soft(checkResults(plain.check).filter((r) => r.rule === "config.coverage"), "config.coverage without the home path").toEqual([]);
  // The value must appear in the config result inspect returns, not only in its untrusted[] (review of PR #24, C12).
  if (row.shown) expect.soft(JSON.stringify(plain.inspect!.env.results[0]), "inspect shows the value without the home path").toContain(row.shown);
}

/**
 * A path that only spells a home path on its way into the repository (`./Users/x/../../src/index.ts` is
 * `src/index.ts`): it is read, as decision 21's implementation notes say, so the run ends as the same config with the
 * resolved path does; its text is never printed.
 */
export async function expectReadUnshown(row: Row): Promise<void> {
  const home = await runAll(row.home);
  expectUnshown(home, H);
  const plain = await runAll(row.plain, ["inspect", "check"]);
  expect.soft(home.check!.env.state, "check ends as without the home path").toBe(plain.check!.env.state);
  expect.soft(home.check!.exit, "check's exit as without the home path").toBe(plain.check!.exit);
  // Read, so nothing asks for a value without a home path; a missing target is the same question either way.
  expect.soft(home.check!.env.actions.map((a) => a.done_when), "an Action asks for a value without a home path").not.toContainEqual(expect.stringMatching(HOME_DONE_WHEN));
  if (row.missing) {
    // The plain run itself reports the missing entrypoint, so the two runs are compared on something.
    expect.soft(plain.check!.env.errors, "check's errors without the home path").toEqual([]);
    expect.soft(checkResults(plain.check).filter((r) => r.status === "unknown" && r.actions.some((a) => a.why.template === "config_unexamined_main")), "the missing main without the home path").not.toEqual([]);
    expect.soft(plain.check!.env.actions.map((a) => a.why.template), "check's Actions without the home path").toContain("config_unexamined_main");
    const summary = (out: Out | undefined) => checkResults(out).map((r) => `${r.rule} ${r.subject} ${r.status}`);
    expect.soft(summary(home.check), "check's results as without the home path").toEqual(summary(plain.check));
    expect.soft(home.check!.env.actions.map((a) => a.done_when), "check's Actions as without the home path").toEqual(plain.check!.env.actions.map((a) => a.done_when));
  } else expect.soft(plain.check!.env.state, "check without the home path").toBe("complete");
}

const NAME_MAPS = ["wasm_modules", "text_blobs", "data_blobs"];
const NAMED_BY_NAME = new Set(["ratelimits", "send_email", "unsafe", "durable_objects"]);
/** A config that declares one binding of `key` named `name`. */
export function bindingConfig(key: string, name: string): object {
  const entry = (extra: object) => [{ [NAMED_BY_NAME.has(key) ? "name" : "binding"]: name, ...extra }];
  switch (key) {
    case "kv_namespaces": return { ...TOP, kv_namespaces: entry({ id: KV_ID }) };
    case "d1_databases": return { ...TOP, d1_databases: entry(D1) };
    case "r2_buckets": return { ...TOP, r2_buckets: entry({ bucket_name: R2 }) };
    case "queues": return { ...TOP, queues: { producers: entry({ queue: Q }) } };
    case "durable_objects": return { ...TOP, durable_objects: { bindings: entry(DO) } };
    case "services": return { ...TOP, services: entry({ service: SVC }) };
    case "unsafe": return { ...TOP, unsafe: { bindings: entry({ type: "x" }) } };
    case "vars": return { ...TOP, vars: { [name]: "v" } };
    default: return { ...TOP, [key]: NAME_MAPS.includes(key) ? { [name]: "a.bin" } : entry({}) };
  }
}

const d1 = (extra: object) => ({ ...TOP, d1_databases: [{ binding: "DB", ...D1, ...extra }] });
const consumers = (list: object[]) => ({ ...TOP, queues: { consumers: list } });
const TSCONFIG = { "tsconfig.json": "{}\n" };
const TYPE_IMPORT = {
  code: 'import { type Foo } from "./foo";\nexport default { fetch() { const f: Foo = "x"; return new Response(f); } };\n',
  files: { "src/foo.ts": "export type Foo = string;\nexport const bar = 1;\n" },
};
/** A cloudflare.config.ts with these properties after the top-level ones. */
export const ts = (props: string, before = "") =>
  `${before}export default { name: "booking-api", main: "src/index.ts", compatibility_date: "2026-11-01", account_id: "00000000000000000000000000000001", ${props} };\n`;

/** Rows for every key but the binding names, which bindingConfig covers. */
export const FIELD_ROWS: Row[] = [
  { key: "name", what: "the Worker name", home: { config: { ...TOP, name: `${H}/booking-api` } }, plain: { config: TOP } },
  { key: "main", what: "main, absolute", home: { config: { ...TOP, main: `${H}/index.ts` } }, plain: { config: TOP } },
  { key: "compatibility_date", what: "compatibility_date", home: { config: { ...TOP, compatibility_date: H } }, plain: { config: TOP } },
  { key: "tsconfig", what: "tsconfig, absolute", home: { config: { ...TOP, tsconfig: `${H}/tsconfig.json` }, files: TSCONFIG }, plain: { config: { ...TOP, tsconfig: "tsconfig.json" }, files: TSCONFIG } },
  { key: "env", what: "an environment name", home: { config: { ...TOP, env: { [`${H}/staging`]: {} } } }, plain: { config: { ...TOP, env: { staging: {} } } } },
  { key: "unknown_keys", what: "a key FlarePlan does not know", home: { config: { ...TOP, [`${H}/k`]: true } }, plain: { config: { ...TOP, k: true } } },
  { key: "kv_namespaces.id", what: "a KV id", home: { config: { ...TOP, kv_namespaces: [{ binding: "KV", id: `${H}/ns` }] } }, plain: { config: bindingConfig("kv_namespaces", "KV") } },
  { key: "d1_databases.database_id", what: "a D1 database_id", home: { config: d1({ database_id: `${H}/db` }) }, plain: { config: d1({}) } },
  { key: "d1_databases.database_name", what: "a D1 database_name", home: { config: d1({ database_name: `${H}/db` }) }, plain: { config: d1({}) } },
  { key: "d1_databases.migrations_dir", what: "migrations_dir, absolute", home: { config: d1({ migrations_dir: `${H}/migrations` }) }, plain: { config: d1({ migrations_dir: "migrations" }) } },
  { key: "d1_databases.migrations_pattern", what: "migrations_pattern, absolute", home: { config: d1({ migrations_pattern: `${H}/*.sql` }) }, plain: { config: d1({ migrations_pattern: "migrations/*.sql" }) } },
  { key: "r2_buckets.bucket_name", what: "an R2 bucket_name", home: { config: { ...TOP, r2_buckets: [{ binding: "R2", bucket_name: `${H}/b` }] } }, plain: { config: bindingConfig("r2_buckets", "R2") } },
  { key: "r2_buckets.jurisdiction", what: "an R2 jurisdiction", home: { config: { ...TOP, r2_buckets: [{ binding: "R2", bucket_name: R2, jurisdiction: H }] } }, plain: { config: { ...TOP, r2_buckets: [{ binding: "R2", bucket_name: R2, jurisdiction: "eu" }] } } },
  { key: "queues.queue", what: "a producer's queue", home: { config: { ...TOP, queues: { producers: [{ binding: "Q", queue: `${H}/q` }] } } }, plain: { config: bindingConfig("queues", "Q") } },
  { key: "durable_objects.class_name", what: "a Durable Object class_name", home: { config: { ...TOP, durable_objects: { bindings: [{ name: "D", ...DO, class_name: `${H}/C` }] } } }, plain: { config: bindingConfig("durable_objects", "D") } },
  { key: "durable_objects.script_name", what: "a Durable Object script_name", home: { config: { ...TOP, durable_objects: { bindings: [{ name: "D", ...DO, script_name: `${H}/s` }] } } }, plain: { config: bindingConfig("durable_objects", "D") } },
  { key: "services.service", what: "a service binding's service", home: { config: { ...TOP, services: [{ binding: "S", service: `${H}/svc` }] } }, plain: { config: bindingConfig("services", "S") } },
  // Decision 20's fields: the resource Wrangler's dev paths use in place of the other, and what picks another Worker.
  { key: "kv_namespaces.preview_id", what: "a KV preview_id", home: { config: { ...TOP, kv_namespaces: [{ binding: "KV", id: KV_ID, preview_id: `${H}/ns` }] } }, plain: { config: { ...TOP, kv_namespaces: [{ binding: "KV", id: KV_ID, preview_id: "0000000000000000000000000000000d" }] } }, shown: "0000000000000000000000000000000d" },
  { key: "d1_databases.preview_database_id", what: "a D1 preview_database_id", home: { config: d1({ preview_database_id: `${H}/db` }) }, plain: { config: d1({ preview_database_id: "00000000-0000-4000-8000-0000000000d2" }) }, shown: "00000000-0000-4000-8000-0000000000d2" },
  { key: "r2_buckets.preview_bucket_name", what: "an R2 preview_bucket_name", home: { config: { ...TOP, r2_buckets: [{ binding: "R2", bucket_name: R2, preview_bucket_name: `${H}/b` }] } }, plain: { config: { ...TOP, r2_buckets: [{ binding: "R2", bucket_name: R2, preview_bucket_name: "example-preview-bucket" }] } }, shown: "example-preview-bucket" },
  { key: "durable_objects.environment", what: "a Durable Object's environment", home: { config: { ...TOP, durable_objects: { bindings: [{ name: "D", ...DO, environment: `${H}/e` }] } } }, plain: { config: { ...TOP, durable_objects: { bindings: [{ name: "D", ...DO, environment: "example-do-env" }] } } }, shown: "example-do-env" },
  { key: "services.environment", what: "a service binding's environment", home: { config: { ...TOP, services: [{ binding: "S", service: SVC, environment: `${H}/e` }] } }, plain: { config: { ...TOP, services: [{ binding: "S", service: SVC, environment: "example-svc-env" }] } }, shown: "example-svc-env" },
  { key: "services.entrypoint", what: "a service binding's entrypoint", home: { config: { ...TOP, services: [{ binding: "S", service: SVC, entrypoint: `${H}/E` }] } }, plain: { config: { ...TOP, services: [{ binding: "S", service: SVC, entrypoint: "ExampleEntrypoint" }] } }, shown: "ExampleEntrypoint" },
  { key: "queues.consumers", what: "a consumer's queue", home: { config: consumers([{ queue: `${H}/q`, dead_letter_queue: DLQ }, { queue: DLQ }]) }, plain: { config: consumers([{ queue: Q, dead_letter_queue: DLQ }, { queue: DLQ }]) } },
  { key: "queues.consumers", what: "a consumer's dead letter queue", home: { config: consumers([{ queue: Q, dead_letter_queue: `${H}/dlq` }, { queue: DLQ }]) }, plain: { config: consumers([{ queue: Q, dead_letter_queue: DLQ }, { queue: DLQ }]) } },
  { key: "secrets", what: "a required secret", home: { config: { ...TOP, secrets: { required: [`${H}/S`] } } }, plain: { config: { ...TOP, secrets: { required: ["S"] } } } },
  { key: "triggers", what: "a cron", home: { config: { ...TOP, triggers: { crons: [H] } } }, plain: { config: { ...TOP, triggers: { crons: ["0 * * * *"] } } } },
  { key: "exports", what: "an export's class name", home: { config: { ...TOP, exports: { [`${H}/C`]: { type: "durable-object" } } }, code: DO_CODE }, plain: { config: { ...TOP, exports: { Counter: { type: "durable-object" } } }, code: DO_CODE } },
  { key: "migrations", what: "a migration tag", home: { config: { ...TOP, migrations: [{ tag: H, new_classes: ["Counter"] }] }, code: DO_CODE }, plain: { config: { ...TOP, migrations: [{ tag: "v1", new_classes: ["Counter"] }] }, code: DO_CODE } },
  // A key that holds a home path, written over a value that is not a literal (C14 of the review) or a spread (C5).
  { key: "vars", what: "a var name over a computed value", home: { config: ts(`vars: { "${H}/k": String(1) }`) }, plain: { config: ts("vars: { k: String(1) }") } },
  { key: "unknown_keys", what: "a key over a spread", home: { config: ts(`"${H}/ignored": { ...extra }`, "const extra = {};\n") }, plain: { config: ts("ignored: { ...extra }", "const extra = {};\n") } },
  { key: "unknown_keys", what: "a key under an unknown key, over a computed value", home: { config: ts(`custom: { "${H}/k": String(1) }`) }, plain: { config: ts("custom: { k: String(1) }") }, absent: "custom" },
];

/** The path fields, each spelled to climb out of the repository into a home, and with a hidden character in `..`. */
const PATH_FIELDS: { key: string; home: (p: string) => Setup; plain: Setup; tail: string; inRepo: string }[] = [
  { key: "main", home: (p) => ({ config: { ...TOP, main: p } }), plain: { config: TOP }, tail: "index.ts", inRepo: "src/index.ts" },
  { key: "d1_databases.migrations_dir", home: (p) => ({ config: d1({ migrations_dir: p }) }), plain: { config: d1({ migrations_dir: "migrations" }) }, tail: "migrations", inRepo: "migrations" },
  { key: "d1_databases.migrations_pattern", home: (p) => ({ config: d1({ migrations_pattern: p }) }), plain: { config: d1({ migrations_pattern: "migrations/*.sql" }) }, tail: "*.sql", inRepo: "migrations/*.sql" },
  { key: "tsconfig", home: (p) => ({ config: { ...TOP, tsconfig: p }, files: TSCONFIG }), plain: { config: { ...TOP, tsconfig: "tsconfig.json" }, files: TSCONFIG }, tail: "tsconfig.json", inRepo: "tsconfig.json" },
];
export const PATH_ROWS: Row[] = PATH_FIELDS.flatMap((f) => [
  { key: f.key, what: `${f.key} climbing out with ..`, home: f.home(`../Users/x/${f.tail}`), plain: f.plain },
  { key: f.key, what: `${f.key} with a hidden character inside a leading ..`, home: f.home(`.\u200B./Users/x/${f.tail}`), plain: f.plain },
]);
/** Paths that resolve inside the repository and spell a home path only on the way (read, never shown). */
export const SHOWN_ROWS: Row[] = [
  ...PATH_FIELDS.map((f) => ({ key: f.key, what: `${f.key} spelled ./Users/x/../../`, home: f.home(`./Users/x/../../${f.inRepo}`), plain: f.home(f.inRepo) })),
  // C10: an entrypoint that is not there, so the scanner notes it and neither run is complete. A tsconfig that is not
  // there is noted too, but leaves the run complete.
  { key: "main", what: "a missing main spelled ./Users/x/../../", home: { config: { ...TOP, main: "./Users/x/../../missing.ts" } }, plain: { config: { ...TOP, main: "missing.ts" } }, missing: true },
  // An inline type import makes the scanner read the configured tsconfig, and note it when it is not there.
  { key: "tsconfig", what: "a missing tsconfig spelled ./Users/x/../../", home: { config: { ...TOP, tsconfig: "./Users/x/../../missing.json" }, ...TYPE_IMPORT }, plain: { config: { ...TOP, tsconfig: "missing.json" }, ...TYPE_IMPORT } },
  // C8: a config in a sub-directory whose main climbs to a repository directory named Users.
  {
    key: "main",
    what: "main ../Users/x/index.ts from a config in deploy/",
    home: { config: { ...TOP, main: "../Users/x/index.ts" }, configFile: "deploy/wrangler.jsonc", files: { "Users/x/index.ts": CODE } },
    plain: { config: { ...TOP, main: "../src/index.ts" }, configFile: "deploy/wrangler.jsonc" },
  },
];
