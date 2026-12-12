// Decision 22 (docs/superpowers/specs/2026-12-11-unread-migrations-decision.md): a D1 binding whose migrations
// FlarePlan did not read has an unknown schema, never an empty one. d1.check-then-act is then unknown, never fail, with
// an Action that fits why the migrations were not read, and a passing test cannot stand in for migrations not read.
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot } from "../../src/collect/code/snapshot.ts";
import { digestText } from "../../src/core/canonical.ts";
import type { CodeFact, CodeSnapshot } from "../../src/core/schema/code.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { codeScanGaps } from "../../src/rules/heuristic-support.ts";
import { type Sandbox, sandbox } from "../cli/helpers.ts";
import { model } from "./deterministic-model.ts";
import { withProof as withFakeProof } from "./heuristic-model.ts";

// The scanner runs in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

const BOOKING_D1 = fileURLToPath(new URL("../../fixtures/workers/booking-d1", import.meta.url));
const NOW = "2026-12-11T09:00:00.000Z";
const KEY = "d1.check-then-act:src/index.ts#claim";
const DB = { binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1" };
const UNIQUE_SQL = "CREATE TABLE slots (id TEXT NOT NULL, booked_by TEXT, UNIQUE (id));\n";
const SELECT = "SELECT booked_by FROM slots WHERE id = ?";
const jsonc = (cfg: object) => JSON.stringify({ name: "booking-api", main: "src/index.ts", compatibility_date: "2026-11-01", ...cfg });

type Write = "insert" | "update";
/** A check-then-act on `slots`: the write is an INSERT, or an UPDATE, which a UNIQUE never mitigates in the scanner's model. */
const code = (write: Write, select = SELECT) =>
  [
    "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
    `  const row = await env.DB.prepare("${select}").bind(slot).first<{ booked_by: string | null }>();`,
    write === "insert" ? "  if (row) return false;" : "  if (row?.booked_by) return false;",
    write === "insert"
      ? '  await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();'
      : '  await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();',
    "  return true;",
    "}",
    'export default { async fetch(r: Request, env: { DB: D1Database }) { await claim(env, "s", "u"); return new Response("ok"); } };',
  ].join("\n");

// By outcome: the scan lists nothing in the directory as not examined; the rest only says what usually stops it.
const PARTIAL_DONE_WHEN = (entry: string) =>
  `the code scan reads the migrations directory of the D1 entry at ${entry} whole and lists nothing in it as not examined (inside the repository and readable, no symbolic link, no file name with whitespace, #, a quote or a backtick, at most 500 .sql files, none over 1 MB)`;

type Unread = NonNullable<Extract<CodeFact, { kind: "d1.check-then-act" }>["migrations_unread"]>;
interface Case {
  name: string;
  files: Record<string, string>;
  links?: Record<string, string>;
  unread: Unread;
  template: string;
  action: { params: Record<string, string | number>; done_when: string };
  /** Whether the code scan has a gap, so attest refuses and a passing run is no proof. */
  gap: boolean;
}

const CASES: Case[] = [
  {
    name: "1: a spread in the D1 entry (d1_databases not read whole)",
    files: {
      "cloudflare.config.ts": [
        'const base = { migrations_dir: "migrations" };',
        "export default {",
        '  name: "booking-api",',
        '  main: "src/index.ts",',
        '  compatibility_date: "2026-11-01",',
        `  d1_databases: [{ ...base, binding: "DB", database_name: "bookings", database_id: "${DB.database_id}" }],`,
        "};",
      ].join("\n"),
      "migrations/0001_init.sql": UNIQUE_SQL,
    },
    unread: [{ cause: "config_hidden", env_index: 0, config_path: "d1_databases" }],
    template: "d1_migrations_config_hidden",
    action: {
      params: { env_index: 0, config_path: "d1_databases" },
      done_when: "d1_databases is a list of objects, each with a non-empty literal string binding name and none with a spread, a computed value or a __proto__ key",
    },
    gap: true,
  },
  {
    name: "2: a migrations_pattern",
    files: { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "migrations", migrations_pattern: "migrations/*.sql" }] }), "migrations/0001_init.sql": UNIQUE_SQL },
    unread: [{ cause: "pattern", env_index: 0, config_path: "d1_databases[0].migrations_pattern" }],
    template: "d1_migrations_pattern",
    action: {
      params: { env_index: 0, config_path: "d1_databases[0].migrations_pattern" },
      done_when: "the D1 entry at d1_databases[0] sets no migrations_pattern, so FlarePlan reads the migrations from its migrations_dir",
    },
    gap: true,
  },
  {
    name: "decision 21: a migrations_dir of \"\"",
    files: { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "" }] }), "migrations/0001_init.sql": UNIQUE_SQL },
    unread: [{ cause: "path_unread", env_index: 0, config_path: "d1_databases[0].migrations_dir" }],
    template: "d1_migrations_path_unread",
    action: {
      params: { env_index: 0, config_path: "d1_databases[0].migrations_dir" },
      done_when: "d1_databases[0].migrations_dir is a directory path that is not empty and holds no home-directory path",
    },
    gap: true,
  },
  {
    name: "3: environments that use different migrations directories",
    files: {
      "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "migrations" }], env: { staging: { d1_databases: [{ ...DB, migrations_dir: "migrations-staging" }] } } }),
      "migrations/0001_init.sql": UNIQUE_SQL,
      "migrations-staging/0001_init.sql": UNIQUE_SQL,
    },
    unread: [
      { cause: "dirs_differ", env_index: 0, config_path: "d1_databases[0].migrations_dir" },
      { cause: "dirs_differ", env_index: 1, config_path: "environments[1].d1_databases[0].migrations_dir" },
    ],
    template: "d1_migrations_dirs_differ",
    action: {
      params: { config_paths: "d1_databases[0].migrations_dir, environments[1].d1_databases[0].migrations_dir", count: 2 },
      done_when: "d1_databases[0].migrations_dir, environments[1].d1_databases[0].migrations_dir lead to one migrations directory",
    },
    // Every directory was read whole and is in the snapshot's files: a registered test may stand, as anywhere else.
    gap: false,
  },
  {
    name: "4: a configured migrations_dir that is missing",
    files: { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "db/migrations" }] }), "migrations/0001_init.sql": UNIQUE_SQL },
    unread: [{ cause: "dir_missing", env_index: 0, config_path: "d1_databases[0].migrations_dir" }],
    template: "d1_migrations_dir_missing",
    action: { params: { env_index: 0, config_path: "d1_databases[0].migrations_dir" }, done_when: "the directory that d1_databases[0].migrations_dir names exists in the repository" },
    gap: true,
  },
  {
    name: "5: the default directory read in part (a symlink)",
    files: { "wrangler.jsonc": jsonc({ d1_databases: [DB] }), "migrations/0001_init.sql": UNIQUE_SQL },
    links: { "migrations/0002_link.sql": "../src/index.ts" },
    unread: [{ cause: "dir_partial", env_index: 0, config_path: "d1_databases[0]" }],
    template: "d1_migrations_dir_partial",
    action: {
      params: { env_index: 0, config_path: "d1_databases[0]" },
      done_when: PARTIAL_DONE_WHEN("d1_databases[0]"),
    },
    gap: true,
  },
  {
    // The scan cannot key such a name: inside the repository, no link, few small files, and still read in part.
    name: "5: the default directory read in part (a file name with a space)",
    files: { "wrangler.jsonc": jsonc({ d1_databases: [DB] }), "migrations/0001_init.sql": UNIQUE_SQL, "migrations/0002 add index.sql": "CREATE INDEX slots_by ON slots (booked_by);\n" },
    unread: [{ cause: "dir_partial", env_index: 0, config_path: "d1_databases[0]" }],
    template: "d1_migrations_dir_partial",
    action: { params: { env_index: 0, config_path: "d1_databases[0]" }, done_when: PARTIAL_DONE_WHEN("d1_databases[0]") },
    gap: true,
  },
  {
    name: "5: a configured directory read in part (a file over 1 MB)",
    files: {
      "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "migrations" }] }),
      "migrations/0001_init.sql": UNIQUE_SQL,
      "migrations/0002_big.sql": `-- ${"x".repeat(1024 * 1024)}\n`,
    },
    unread: [{ cause: "dir_partial", env_index: 0, config_path: "d1_databases[0].migrations_dir" }],
    template: "d1_migrations_dir_partial",
    action: {
      params: { env_index: 0, config_path: "d1_databases[0].migrations_dir" },
      done_when: PARTIAL_DONE_WHEN("d1_databases[0]"),
    },
    gap: true,
  },
];

async function write(repo: string, files: Record<string, string>, links: Record<string, string> = {}): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), text);
  }
  for (const [rel, target] of Object.entries(links)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await symlink(target, join(repo, rel));
  }
}

async function scan(files: Record<string, string>, links?: Record<string, string>): Promise<CodeSnapshot> {
  const repo = await mkdtemp(join(tmpdir(), "fp-d1-unread-"));
  try {
    await write(repo, files, links);
    return await buildCodeSnapshot(repo, ProjectSettings.parse({ project: "d1-unread" }), NOW);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

const claimFact = (snap: CodeSnapshot) => snap.facts.find((f) => f.kind === "d1.check-then-act" && f.key === KEY) as Extract<CodeFact, { kind: "d1.check-then-act" }>;

/** The model with a requirement that needs a single winner linked to the claim. */
function linkedModel(snap: CodeSnapshot) {
  const m = model({ config: snap.config!, code: snap });
  const input = {
    key: "no-double-booking", title: "example no-double-booking", statement: "example statement", priority: "must" as const,
    capabilities: ["single-winner"], semantics: {}, links: { code: [KEY] },
  };
  const requirements = [{ id: "REQ-no-double-booking-0001", digest: digestText("r"), input, file: ".flareplan/inputs/requirements/no-double-booking.yaml" }] as typeof m.requirements;
  return { ...m, requirements };
}

const claimResult = (results: CheckResult[]) => results.find((r) => r.subject === KEY);
const migrationActions = (r: CheckResult | undefined) => (r?.actions ?? []).filter((a) => a.why.template.startsWith("d1_migrations_"));

describe("decision 35: a trigger can reset the guard of a conditional UPDATE (#27)", () => {
  const reset = "CREATE TRIGGER reset AFTER UPDATE ON slots BEGIN UPDATE slots SET booked_by = NULL WHERE id = NEW.id; END;";
  const checked = (prefix = "", returning = false) => `
    export async function claim(env: Env, slot, user) {
      const row = await env.DB.prepare("${SELECT}").bind(slot).first();
      if (row?.booked_by) return false;
      const result = await env.DB.prepare("${prefix}UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL${returning ? " RETURNING id" : ""}")
        .bind(user, slot).${returning ? "first" : "run"}();
      return ${returning ? "result !== null" : "result.meta.changes === 1"};
    }`;
  const check = (migration: string, source = checked()) => scan({
    "wrangler.jsonc": jsonc({ d1_databases: [DB] }), "src/index.ts": source, "migrations/0001.sql": migration,
  });
  const long = `/* ${"x".repeat(520)} */ `;

  it.each([
    ["changes", UNIQUE_SQL + reset, checked()],
    ["RETURNING", UNIQUE_SQL + reset, checked("", true)],
    ["a clipped statement", UNIQUE_SQL + reset, checked(long)],
    ["a trigger on a column", UNIQUE_SQL + reset.replace("UPDATE ON", "UPDATE OF booked_by ON"), checked()],
    ["a single-quoted trigger without whitespace", UNIQUE_SQL + reset.replace("TRIGGER reset", "TRIGGER'reset'"), checked()],
    ["a trigger with no CREATE TABLE", reset, checked()],
    ["an unparsed trigger", UNIQUE_SQL + "CREATE TRIGGER reset AFTER UPDATE ON slots BEGIN SELECT 1;", checked()],
    ["a renamed table quoted without whitespace", "ALTER TABLE'prior_slots' RENAME TO slots;", checked()],
    ["a table renamed into the migration history", "ALTER TABLE prior_slots RENAME TO slots;", checked()],
  ])("keeps %s unknown even when linked", async (_label, ddl, source) => {
    const snap = await check(ddl, source);
    expect(claimFact(snap)).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(claimResult(d1CheckThenAct.evaluate(linkedModel(snap)))).toMatchObject({
      status: "unknown", provenance: "inferred", message: expect.stringContaining("UPDATE"),
      actions: [{ kind: "run_obligation" }],
    });
  });

  it.each(CASES)("retains the migration question for $name", async (c) => {
    const snap = await scan({ ...c.files, "src/index.ts": checked() }, c.links);
    expect(claimFact(snap)).toMatchObject({ mitigations: [], migrations_unread: c.unread });
    const result = claimResult(d1CheckThenAct.evaluate(linkedModel(snap)));
    expect(result?.status).toBe("unknown");
    expect(migrationActions(result).map((a) => a.why.template)).toContain(c.template);
  });

  it.each([
    ["there is no trigger", UNIQUE_SQL],
    ["the trigger fires on INSERT", UNIQUE_SQL + reset.replace("AFTER UPDATE", "AFTER INSERT")],
    ["the trigger belongs to another table", UNIQUE_SQL + "CREATE TABLE other (id TEXT);" + reset.replace("ON slots", "ON other")],
    ["the trigger was dropped", UNIQUE_SQL + reset + "DROP TRIGGER reset;"],
  ])("keeps the checked update when %s", async (_label, ddl) => {
    const snap = await check(ddl);
    expect(claimFact(snap).mitigations).toEqual(["conditional_where", "checks_changes"]);
    expect(claimResult(d1CheckThenAct.evaluate(linkedModel(snap)))).toBeUndefined();
  });
});

describe("decision 22: d1.check-then-act is unknown, never fail, where the binding's migrations were not read", () => {
  it.each(CASES.flatMap((c) => (["insert", "update"] as const).map((w) => [c.name, w, c] as const)))("%s, %s", async (_name, w, c) => {
    const snap = await scan({ ...c.files, "src/index.ts": code(w) }, c.links);
    const result = claimResult(d1CheckThenAct.evaluate(linkedModel(snap)));
    expect(result?.status).toBe("unknown");
    expect(claimFact(snap)).toMatchObject({ mitigations: [], migrations_unread: c.unread });
    expect(result?.message).toContain("did not read all the migrations of this D1 binding");
    expect(migrationActions(result).map((a) => ({ ...a.why, kind: a.kind, actor: a.actor, done_when: a.done_when }))).toEqual([
      { template: c.template, params: c.action.params, kind: "ask_user", actor: "user", done_when: c.action.done_when },
    ]);
    // No config text in the Action: only FlarePlan's positions.
    expect(JSON.stringify(migrationActions(result))).not.toMatch(/bookings|migrations-staging|db\/migrations|\*\.sql/);
    expect(codeScanGaps(snap).length > 0).toBe(c.gap);
    if (w === "update") return;
    // A passing run of a registered test: no proof where migrations were not read (the scan has a gap there).
    const proved = claimResult(d1CheckThenAct.evaluate(withFakeProof(linkedModel(snap), { kind: "concurrent-claims", subject: KEY })));
    expect(proved?.status).toBe(c.gap ? "unknown" : "pass");
  });

  it("4, with a SELECT of 500 characters or more: unknown with the Action", async () => {
    const long = `${SELECT} /* ${"x".repeat(520)} */`;
    for (const w of ["insert", "update"] as const) {
      const snap = await scan({ ...CASES[4]!.files, "src/index.ts": code(w, long) });
      const result = claimResult(d1CheckThenAct.evaluate(linkedModel(snap)));
      expect(result?.status).toBe("unknown");
      expect(claimFact(snap)).toMatchObject({ mitigations: [], migrations_unread: CASES[4]!.unread });
      expect(migrationActions(result).map((a) => a.why.template)).toEqual(["d1_migrations_dir_missing"]);
    }
  });
});

describe("decision 22, case 1: a D1 list not read whole may declare any binding", () => {
  // Read whole at the top level, with a UNIQUE: only the environment that hides its D1 list leaves the schema unknown.
  const TOP = { "migrations/0001_init.sql": UNIQUE_SQL, "src/index.ts": code("insert") };
  const hidden = (env: number, place: string) => ({
    unread: [{ cause: "config_hidden", env_index: env, config_path: place }],
    params: { env_index: env, config_path: place },
  });

  it.each([
    [
      "an environment whose entry has no literal binding name (the binding is not listed there)",
      {
        "cloudflare.config.ts": [
          `const extra = { binding: "DB", database_name: "other", database_id: "00000000-0000-4000-8000-0000000000d3", migrations_dir: "other" };`,
          "export default {",
          '  name: "booking-api",',
          '  main: "src/index.ts",',
          '  compatibility_date: "2026-11-01",',
          `  d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "${DB.database_id}" }],`,
          "  env: { x: { d1_databases: [{ ...extra }] } },",
          "};",
        ].join("\n"),
      },
      hidden(1, "environments[1].d1_databases"),
    ],
    [
      "an entry with a __proto__ key",
      { "wrangler.jsonc": `{ "name": "booking-api", "main": "src/index.ts", "d1_databases": [{ "binding": "DB", "database_id": "${DB.database_id}", "__proto__": { "migrations_dir": "other" } }] }` },
      hidden(0, "d1_databases"),
    ],
    [
      "an entry whose binding name is an empty string, at the top level of an environment that lists the binding",
      { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, binding: "" }], env: { staging: { d1_databases: [DB] } } }) },
      hidden(0, "d1_databases"),
    ],
    [
      "a D1 list in a shape Wrangler does not read, at the top level of an environment that lists the binding",
      { "wrangler.jsonc": jsonc({ d1_databases: { binding: "DB" }, env: { staging: { d1_databases: [DB] } } }) },
      hidden(0, "d1_databases"),
    ],
  ])("%s", async (_name, files, want) => {
    const snap = await scan({ ...TOP, ...files });
    const result = claimResult(d1CheckThenAct.evaluate(linkedModel(snap)));
    expect(result?.status).toBe("unknown");
    expect(claimFact(snap)).toMatchObject({ mitigations: [], migrations_unread: want.unread });
    expect(migrationActions(result).map((a) => [a.why.template, a.why.params])).toEqual([["d1_migrations_config_hidden", want.params]]);
    expect(codeScanGaps(snap)).not.toEqual([]);
  });
});

describe("decision 22, controls: what was read keeps its meaning", () => {
  it.each([
    ["env: { stage: { ...extra } }", "config_hidden", "environments[1].d1_databases"],
    ["env: { ...extra }", "environments_unread", "env"],
    ["...extra", "environments_unread", "env"],
  ])("keeps another environment's UNIQUE out of the proof when %s", async (part, cause, place) => {
    const config = `export default { ${part}, main: "src/index.ts", d1_databases: [${JSON.stringify(DB)}] };`;
    const snap = await scan({ "cloudflare.config.ts": config, "migrations/0001_init.sql": UNIQUE_SQL, "src/index.ts": code("insert") });
    expect(claimFact(snap).mitigations).toEqual([]);
    expect(claimFact(snap).migrations_unread).toContainEqual(expect.objectContaining({ cause, config_path: place }));
    expect(claimResult(d1CheckThenAct.evaluate(linkedModel(snap)))?.status).toBe("unknown");
    expect(codeScanGaps(snap)).not.toEqual([]);
  });

  it("keeps a UNIQUE when literal env and D1 lists override the spreads", async () => {
    const config = `export default { ...extra, env: { stage: { ...another, d1_databases: [] } }, main: "src/index.ts", d1_databases: [${JSON.stringify(DB)}] };`;
    const snap = await scan({ "cloudflare.config.ts": config, "migrations/0001_init.sql": UNIQUE_SQL, "src/index.ts": code("insert") });
    expect(claimFact(snap).mitigations).toEqual(["unique_constraint"]);
    expect(claimFact(snap).migrations_unread).toBeUndefined();
  });
  it.each([
    ["the default directory is missing", { "wrangler.jsonc": jsonc({ d1_databases: [DB] }) }],
    ["the default directory holds no .sql file", { "wrangler.jsonc": jsonc({ d1_databases: [DB] }), "migrations/README.md": "none yet\n" }],
    ["a configured directory holds no .sql file", { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "db/migrations" }] }), "db/migrations/README.md": "none yet\n" }],
  ])("known empty when %s: no constraint, so a linked claim still fails, with no migrations Action", async (_name, files) => {
    const snap = await scan({ ...files, "src/index.ts": code("insert") });
    const fact = claimFact(snap);
    expect(fact.mitigations).toEqual([]);
    expect(fact.migrations_unread).toBeUndefined();
    const result = claimResult(d1CheckThenAct.evaluate(linkedModel(snap)));
    expect(result?.status).toBe("fail");
    expect(migrationActions(result)).toEqual([]);
    expect(codeScanGaps(snap)).toEqual([]);
  });

  it.each([
    ["the default directory", jsonc({ d1_databases: [DB] })],
    ["a configured directory", jsonc({ d1_databases: [{ ...DB, migrations_dir: "migrations" }] })],
    ["one directory for every environment", jsonc({ d1_databases: [DB], env: { staging: { d1_databases: [{ ...DB, migrations_dir: "migrations" }] } } })],
  ])("a UNIQUE in %s read whole mitigates the claim, and the rule reports nothing for it", async (_name, config) => {
    const snap = await scan({ "wrangler.jsonc": config, "migrations/0001_init.sql": UNIQUE_SQL, "src/index.ts": code("insert") });
    const fact = claimFact(snap);
    expect(fact.mitigations).toEqual(["unique_constraint"]);
    expect(fact.migrations_unread).toBeUndefined();
    expect(claimResult(d1CheckThenAct.evaluate(linkedModel(snap)))).toBeUndefined();
  });
});

const REQ = "REQ-no-double-booking";

/** booking-d1 with the case's config and migrations, and a requirement that needs a single winner linked to the claim. */
async function bookingRepo(c: Case): Promise<Sandbox> {
  const sb = await sandbox(BOOKING_D1);
  await rm(join(sb.repo, "migrations"), { recursive: true, force: true });
  await rm(join(sb.repo, "src/booking.ts"));
  if (c.files["cloudflare.config.ts"] !== undefined) {
    await rm(join(sb.repo, "wrangler.jsonc"));
    await writeFile(join(sb.repo, ".flareplan/flareplan.yaml"), "project: booking-app\nconfig: cloudflare.config.ts\nenvironments:\n  default: { account: main, deployed: true }\naccounts:\n  main: { cf_profile: default }\n");
  }
  const requirement = [
    "key: no-double-booking",
    "title: example",
    "statement: example statement",
    "priority: must",
    "capabilities: [single-winner]",
    "semantics:",
    "  slot_model: fixed",
    "  source_of_truth: d1",
    "  external_writers: []",
    "  max_propagation_seconds: null",
    "links:",
    `  code: ["${KEY}"]`,
    "",
  ].join("\n");
  await write(sb.repo, { ...c.files, "src/index.ts": code("insert"), ".flareplan/inputs/requirements/no-double-booking.yaml": requirement }, c.links);
  return sb;
}

describe("decision 22: check is not complete, and lists the Action for the cause", () => {
  let sb: Sandbox | undefined;
  afterEach(async () => {
    await sb?.cleanup();
    sb = undefined;
  });

  it.each(CASES)("$name", async (c) => {
    sb = await bookingRepo(c);
    const { env } = await sb.run(["check", "--json"]);
    const results = (env?.results ?? []).filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r);
    const result = results.find((r) => r.rule === "d1.check-then-act" && r.subject === KEY);
    expect(result?.status).toBe("unknown");
    expect(migrationActions(result).map((a) => a.why.template)).toEqual([c.template]);
    expect(env?.actions.filter((a) => a.why.template === c.template).map((a) => a.why.params)).toEqual([c.action.params]);
    expect(env?.state).not.toBe("complete");
  });
});

// The pre-merge review of PR #26: C1 to C4, and the coverage U2 asked for.
describe("decision 22, review of PR #26", () => {
  let sb: Sandbox | undefined;
  afterEach(async () => {
    await sb?.cleanup();
    sb = undefined;
  });

  it("C1: the Action blocks the linked requirement, so next --for lists it", async () => {
    sb = await bookingRepo(CASES[1]!);
    const check = await sb.run(["check", "--json"]);
    const own = check.env?.actions.find((a) => a.why.template === "d1_migrations_pattern");
    expect(own?.blocking).toEqual([REQ]);
    // A user Action that blocks a requirement waits on a person.
    expect(check.env?.state).toBe("blocked_on_human");
    const next = await sb.run(["next", "--for", REQ, "--json"]);
    expect(next.env?.actions.map((a) => a.why.template)).toContain("d1_migrations_pattern");
  });

  it("C1: with no requirement linked, the Action blocks nothing", async () => {
    const snap = await scan({ ...CASES[1]!.files, "src/index.ts": code("insert") });
    const result = claimResult(d1CheckThenAct.evaluate(model({ config: snap.config!, code: snap })));
    expect(result?.status).toBe("unknown");
    expect(migrationActions(result).map((a) => a.blocking)).toEqual([[]]);
  });

  it.each([
    [
      "C2: the default directory holds a file the scan reads and one it cannot key that starts with its name",
      { "wrangler.jsonc": jsonc({ d1_databases: [DB] }), "migrations/0001_init.sql": UNIQUE_SQL, "migrations/0001_init.sql#x.sql": UNIQUE_SQL },
      "d1_databases[0]",
    ],
    ["C3: migrations_dir names the Worker's main file", { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "src/index.ts" }] }) }, "d1_databases[0].migrations_dir"],
  ])("%s: a scan gap at the entry, so a passing test never gives pass", async (_name, files, place) => {
    const snap = await scan({ ...files, "src/index.ts": code("insert") });
    expect(claimFact(snap)).toMatchObject({ mitigations: [], migrations_unread: [{ cause: "dir_partial", env_index: 0, config_path: place }] });
    expect(codeScanGaps(snap)).toContain(`wrangler.jsonc#${place}`);
    const proved = claimResult(d1CheckThenAct.evaluate(withFakeProof(linkedModel(snap), { kind: "concurrent-claims", subject: KEY })));
    expect(proved?.status).toBe("unknown");
  });

  it("C4: a key that only ends in d1_databases, holding a spread, is no gap", async () => {
    const snap = await scan({
      "cloudflare.config.ts": [
        "const extra = { note: 1 };",
        "export default {",
        '  name: "booking-api",',
        '  main: "src/index.ts",',
        `  d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "${DB.database_id}" }],`,
        '  "metadata.d1_databases": { ...extra },',
        "};",
      ].join("\n"),
      "migrations/0001_init.sql": UNIQUE_SQL,
      "src/index.ts": code("insert"),
    });
    expect(snap.scope.not_examined).toContainEqual({ item: "cloudflare.config.ts#metadata.d1_databases", reason: "other" });
    expect(codeScanGaps(snap)).toEqual([]);
    expect(claimFact(snap)).toMatchObject({ mitigations: ["unique_constraint"] });
    expect(claimFact(snap).migrations_unread).toBeUndefined();
  });

  it("C4: a hidden D1 list of a named environment is a gap at its position, whatever the environment is called", async () => {
    const snap = await scan({
      "cloudflare.config.ts": [
        'const extra = { binding: "DB", database_name: "other", database_id: "00000000-0000-4000-8000-0000000000d3" };',
        "export default {",
        '  name: "booking-api",',
        '  main: "src/index.ts",',
        `  d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "${DB.database_id}" }],`,
        '  env: { "eu.d1_databases": { d1_databases: [{ ...extra }] } },',
        "};",
      ].join("\n"),
      "migrations/0001_init.sql": UNIQUE_SQL,
      "src/index.ts": code("insert"),
    });
    expect(codeScanGaps(snap)).toEqual(["cloudflare.config.ts#environments[1].d1_databases"]);
  });

  it.each([
    [
      "a missing directory",
      { "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "migrations" }], env: { staging: { d1_databases: [{ ...DB, migrations_dir: "db/migrations" }] } } }), "migrations/0001_init.sql": UNIQUE_SQL },
      {},
      "dir_missing",
    ],
    [
      "a directory read in part",
      {
        "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "migrations" }], env: { staging: { d1_databases: [{ ...DB, migrations_dir: "migrations-staging" }] } } }),
        "migrations/0001_init.sql": UNIQUE_SQL,
        "migrations-staging/0001_init.sql": UNIQUE_SQL,
      },
      { "migrations-staging/0002_link.sql": "../src/index.ts" },
      "dir_partial",
    ],
  ])("U2: environments with different directories, one of them %s, give both Actions", async (_name, files, links, cause) => {
    const snap = await scan({ ...files, "src/index.ts": code("insert") }, links);
    const staging = "environments[1].d1_databases[0].migrations_dir";
    expect(claimFact(snap).migrations_unread).toEqual([
      { cause, env_index: 1, config_path: staging },
      { cause: "dirs_differ", env_index: 0, config_path: "d1_databases[0].migrations_dir" },
      { cause: "dirs_differ", env_index: 1, config_path: staging },
    ]);
    const result = claimResult(d1CheckThenAct.evaluate(linkedModel(snap)));
    expect(result?.status).toBe("unknown");
    expect(migrationActions(result).map((a) => a.why.template)).toEqual([`d1_migrations_${cause}`, "d1_migrations_dirs_differ"]);
  });

  it("U2: a D1 binding no environment declares gets no check-then-act fact, so nothing is marked unread", async () => {
    const claimOf = (b: string) => code("insert").split("\nexport default")[0]!.replaceAll("DB", b).replace("function claim(", `function claim${b}(`);
    const snap = await scan({
      "wrangler.jsonc": jsonc({ d1_databases: [DB] }),
      "migrations/0001_init.sql": UNIQUE_SQL,
      "src/index.ts": [claimOf("DB"), claimOf("ARCHIVE"), 'export default { async fetch(r: Request, env: any) { await claimDB(env, "s", "u"); await claimARCHIVE(env, "s", "u"); return new Response("ok"); } };'].join("\n"),
    });
    const facts = snap.facts.filter((f): f is Extract<CodeFact, { kind: "d1.check-then-act" }> => f.kind === "d1.check-then-act");
    expect(facts.map((f) => [f.binding, f.mitigations, "migrations_unread" in f])).toEqual([["DB", ["unique_constraint"], false]]);
  });
});

// The delta review of 2df5933.
describe("decision 22, delta review of 2df5933", () => {
  let sb: Sandbox | undefined;
  afterEach(async () => {
    await sb?.cleanup();
    sb = undefined;
  });

  it("1: the Action blocks every linked requirement that needs a single winner, so next --for lists it for each", async () => {
    sb = await bookingRepo(CASES[1]!);
    const dir = join(sb.repo, ".flareplan/inputs/requirements");
    const first = await readFile(join(dir, "no-double-booking.yaml"), "utf8");
    await writeFile(join(dir, "no-double-booking-2.yaml"), first.replace("key: no-double-booking", "key: no-double-booking-2"));
    const REQ2 = "REQ-no-double-booking-2";
    const check = await sb.run(["check", "--json"]);
    const own = check.env?.actions.filter((a) => a.why.template === "d1_migrations_pattern") ?? [];
    expect(own.map((a) => [...a.blocking].sort())).toEqual([[REQ, REQ2].sort()]);
    for (const req of [REQ, REQ2]) {
      const next = await sb.run(["next", "--for", req, "--json"]);
      expect(next.env?.actions.map((a) => a.why.template), req).toContain("d1_migrations_pattern");
    }
  });

  it("2: a literal key named d1_databases[0], which the reader reports as an unknown key, is no gap", async () => {
    const snap = await scan({ "wrangler.jsonc": jsonc({ d1_databases: [DB], "d1_databases[0]": {} }), "migrations/0001_init.sql": UNIQUE_SQL, "src/index.ts": code("insert") });
    expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#d1_databases[0]", reason: "unknown_binding_kind" });
    expect(codeScanGaps(snap)).toEqual([]);
  });

  it("3: a configured migrations_dir that is missing, named after a scanned file and #, is a gap at its entry", async () => {
    const snap = await scan({ "wrangler.jsonc": jsonc({ d1_databases: [{ ...DB, migrations_dir: "src/index.ts#missing" }] }), "src/index.ts": code("insert") });
    expect(claimFact(snap)).toMatchObject({ mitigations: [], migrations_unread: [{ cause: "dir_missing", env_index: 0, config_path: "d1_databases[0].migrations_dir" }] });
    expect(codeScanGaps(snap)).toContain("wrangler.jsonc#d1_databases[0].migrations_dir");
    const proved = claimResult(d1CheckThenAct.evaluate(withFakeProof(linkedModel(snap), { kind: "concurrent-claims", subject: KEY })));
    expect(proved?.status).toBe("unknown");
  });
});
