// Decision 21, review round 2 (docs/superpowers/specs/2026-12-11-home-path-decisions.md): what a review of the first
// implementation found that config.coverage does not close, one test per finding (C1, C4, C12, C13, C17, C19, C20).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildCodeSnapshot, codeSnapshotUntrusted } from "../../src/collect/code/snapshot.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { HOME_PATH_REASON, normalizeConfig } from "../../src/collect/config/normalize.ts";
import { readJsonc, type RawConfigRead } from "../../src/collect/config/read.ts";
import { digestText } from "../../src/core/canonical.ts";
import type { CodeSnapshot } from "../../src/core/schema/code.ts";
import type { ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { confirmAccountLabel } from "../../src/collect/account/identity.ts";
import { remoteRefusal } from "../../src/protocol/attest.ts";
import { bindingDeclaredVsUsed } from "../../src/rules/binding-declared-vs-used.ts";
import { bindingRemoteToProd } from "../../src/rules/binding-remote-to-prod.ts";
import { doClassDeclaration, doClassUntrusted } from "../../src/rules/do-class-declaration.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { configCoverage } from "../../src/rules/config-coverage.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { codeUsing, model, settings } from "../rules/deterministic-model.ts";
import { codeScanGaps } from "../../src/rules/heuristic-support.ts";

// The scanner runs in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

const HOME = { reason: HOME_PATH_REASON };
const HOME_DONE_WHEN = /holds? no home-directory path/;
const ID = "0000000000000000000000000000000a";
const OBL = "OBL-single-winner-0001";
const table = loadInheritanceTable();
const config = (cfg: object): ProjectConfig => normalizeConfig(readJsonc(JSON.stringify(cfg)), "wrangler.jsonc", "wrangler-jsonc", table, digestText("x"));
const templates = (results: CheckResult[]) => results.map((r) => [r.subject, r.actions.map((a) => a.why.template).join("+")]);
const dlq = (cfg: object) => queuesConsumerDlq.evaluate(model({ config: config({ name: "w", ...cfg }) }));

describe("C1: a consumer whose dead letter queue holds a home path is read, its dead letter queue as not stated", () => {
  it("the reader keeps the consumer", () => {
    const c = config({ name: "w", queues: { consumers: [{ queue: "q", dead_letter_queue: "/Users/x/dlq" }] } });
    expect(c.environments[0]!.queue_consumers).toEqual([{ queue: "q", max_retries: null, dead_letter_queue: "" }]);
    expect(c.environments[0]!.unresolved).toEqual([{ key: "queues.consumers", ...HOME }]);
  });

  it("queues.consumer-dlq asks for a dead letter queue without a home path", () => {
    const results = dlq({ queues: { consumers: [{ queue: "q", dead_letter_queue: "/Users/x/dlq" }] } });
    expect(templates(results)).toEqual([["queues.consumers[0]", "dlq_unresolved"]]);
    expect(results[0]!.status).toBe("unknown");
    expect(results[0]!.actions[0]!.done_when).toMatch(HOME_DONE_WHEN);
    expect(JSON.stringify(results)).not.toContain("/Users/x");
  });

  it("the consumer of a dead letter queue still counts when its own dead letter queue holds a home path", () => {
    const results = dlq({ queues: { consumers: [{ queue: "jobs", dead_letter_queue: "retries" }, { queue: "retries", dead_letter_queue: "/Users/x/y" }] } });
    expect(templates(results)).toEqual([["queues.consumers[1]", "dlq_unresolved"]]);
  });

  it("a queue and a dead letter queue that both hold home paths never match", () => {
    // X's queue and Y's dead letter queue both read as "": they are not known to be the same queue.
    const results = dlq({ queues: { consumers: [{ queue: "/Users/a/dlq" }, { queue: "q", dead_letter_queue: "/Users/a/dlq" }] } });
    expect(templates(results)).toEqual([["queues.consumers[0]", "consumer_without_dlq"], ["queues.consumers[1]", "dlq_unresolved"]]);
  });

  it("a dead letter queue without a consumer says that a consumer whose queue holds a home path may be it", () => {
    const results = dlq({ queues: { consumers: [{ queue: "jobs", dead_letter_queue: "retries" }, { queue: "/Users/x/retries", dead_letter_queue: "dlq2" }, { queue: "dlq2" }] } });
    const found = results.find((r) => r.actions[0]?.why.template === "dlq_without_consumer");
    expect(found?.message).toContain("home-directory path");
  });
});

describe("C13: an environment the reader does not read may hold a producer in any account", () => {
  it("a dead letter queue's consumer in another account is not exempt", () => {
    const results = dlq({
      account_id: "00000000000000000000000000000001",
      env: {
        prod: { account_id: "00000000000000000000000000000002", queues: { consumers: [{ queue: "jobs", dead_letter_queue: "dlq" }, { queue: "dlq" }] } },
        "/Users/x/other": {},
      },
    });
    const found = results.find((r) => r.subject === "environments[1].queues.consumers[1]");
    expect(found?.actions[0]?.why.template).toBe("dlq_producers_unresolved");
    expect(found?.actions[0]?.done_when).toMatch(HOME_DONE_WHEN);
  });
});

describe("C19: a producer whose queue holds a home path is a read binding with an unread destination", () => {
  const cfg = { name: "w", queues: { producers: [{ binding: "Q", queue: "/Users/x/q" }], consumers: [{ queue: "jobs", dead_letter_queue: "dlq" }, { queue: "dlq" }] } };

  it("the reader lists the field, not the binding key", () => {
    expect(config(cfg).environments[0]!.unresolved).toEqual([{ key: "queues.queue", ...HOME }]);
  });

  it("attest does not refuse a local run for it: the binding is read and sends to a local queue", () => {
    expect(remoteRefusal(model({ config: config({ name: "w", main: "src/index.ts", queues: { producers: [{ binding: "Q", queue: "/Users/x/q" }] } }) }), [], new Set(), OBL)).toBeNull();
  });

  it("queues.consumer-dlq still counts it as a producer that may send to a dead letter queue", () => {
    const results = dlq(cfg);
    const found = results.find((r) => r.subject === "queues.consumers[1]");
    expect(found?.actions[0]?.why.template).toBe("dlq_producers_unresolved");
    expect(found?.actions[0]?.done_when).toMatch(HOME_DONE_WHEN);
  });
});

describe("C20: attest names a key that holds a home path with fixed wording", () => {
  it("asks for key names without a home path, never for a key called unknown_keys", () => {
    const refusal = remoteRefusal(model({ config: config({ name: "w", "/Users/x": [{ binding: "B", remote: true }] }) }), [], new Set(), OBL);
    const doneWhen = refusal?.infos[0]?.fix?.done_when ?? "";
    expect(doneWhen).toMatch(HOME_DONE_WHEN);
    expect(doneWhen).toContain("key name");
    expect(doneWhen).not.toContain("unknown_keys");
  });
});

describe("C12: a home path in a part that declares no binding does not make an undeclared binding a config question", () => {
  it.each([
    ["a KV id", { kv_namespaces: [{ binding: "KV", id: "/Users/x/ns" }] }],
    ["a tsconfig that climbs into a home", { tsconfig: "../../../home/a/t.json" }],
  ])("%s", (_, extra) => {
    const results = bindingDeclaredVsUsed.evaluate(model({ config: config({ name: "w", main: "src/index.ts", ...extra }), code: codeUsing(["FOO"]) }));
    const foo = results.find((r) => r.subject === "default.FOO");
    expect(foo?.status).toBe("unknown");
    expect(foo?.actions[0]?.why.template).toMatch(/^binding_(undeclared|secret_candidate)$/);
  });

  it("one in a binding name still does", () => {
    const results = bindingDeclaredVsUsed.evaluate(model({ config: config({ name: "w", main: "src/index.ts", kv_namespaces: [{ binding: "/Users/x/KV", id: ID }] }), code: codeUsing(["FOO"]) }));
    expect(results.find((r) => r.subject === "default.FOO")?.actions[0]?.why.template).toBe("config_unresolved");
  });
});

describe("C17: do.class-declaration mentions a home path only for the field that holds it", () => {
  it("a home class_name on one binding does not colour another binding's script_name question", () => {
    const c = config({ name: "w", main: "src/index.ts", durable_objects: { bindings: [{ name: "A", class_name: "/Users/x/C" }, { name: "B", class_name: "B", script_name: 1 }] } });
    const results = doClassDeclaration.evaluate(model({ config: c, code: codeUsing([]) }));
    const script = results.flatMap((r) => r.actions).find((a) => a.why.template === "do_script_unresolved");
    expect(script?.done_when).toBeDefined();
    expect(script?.done_when).not.toMatch(/home-directory/);
    const klass = results.flatMap((r) => r.actions).find((a) => a.why.template === "do_class_unresolved");
    expect(klass?.done_when).toMatch(HOME_DONE_WHEN);
  });
});

async function scan(files: Record<string, string>): Promise<CodeSnapshot> {
  const repo = await mkdtemp(join(tmpdir(), "fp-home-c4-"));
  try {
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(repo, rel)), { recursive: true });
      await writeFile(join(repo, rel), text);
    }
    return await buildCodeSnapshot(repo, ProjectSettings.parse({ project: "home-paths" }), "2026-12-11T09:00:00.000Z");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

describe("C4: a migrations path that holds a home path hides only its own binding's migrations", () => {
  it.each([["migrations_dir", "../Users/alice/migrations"], ["migrations_pattern", "../Users/alice/*.sql"]])("a sibling's %s", async (field, value) => {
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({
        name: "w",
        main: "src/index.ts",
        d1_databases: [{ binding: "ARCHIVE", database_id: "00000000-0000-4000-8000-0000000000d2", [field]: value }, { binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
      }),
      "migrations/0001_init.sql": "CREATE TABLE slots (id TEXT NOT NULL, booked_by TEXT, UNIQUE (id));",
      "src/index.ts": [
        "export async function claim(env: { DB: D1Database }, slot: string, user: string) {",
        '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
        "  if (row) return false;",
        '  await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();',
        "  return true;",
        "}",
        "export default { async fetch(r: Request, env: { DB: D1Database }) { await claim(env, 's', 'u'); return new Response('ok'); } };",
      ].join("\n"),
    });
    expect(JSON.stringify(snap)).not.toContain("Users/alice");
    expect(snap.facts.find((f) => f.kind === "d1.check-then-act")).toMatchObject({ mitigations: ["unique_constraint"] });
  });
});

// Review round 3 (its own numbering): what a delta review of round 2 found.

const D1_CODE = [
  "async function claimDb(env: { DB: D1Database }, slot: string, user: string) {",
  '  const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row) return false;",
  '  await env.DB.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();',
  "  return true;",
  "}",
  "async function claimArchive(env: { ARCHIVE: D1Database }, slot: string, user: string) {",
  '  const row = await env.ARCHIVE.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();',
  "  if (row) return false;",
  '  await env.ARCHIVE.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user).run();',
  "  return true;",
  "}",
  "export default { async fetch(r: Request, env: any) { await claimDb(env, 's', 'u'); await claimArchive(env, 's', 'u'); return new Response('ok'); } };",
].join("\n");
const UNIQUE_SQL = "CREATE TABLE slots (id TEXT NOT NULL, booked_by TEXT, UNIQUE (id));";
const d1Files = (archive: object, code = D1_CODE) => ({
  "wrangler.jsonc": JSON.stringify({
    name: "w",
    main: "src/index.ts",
    d1_databases: [{ binding: "ARCHIVE", database_id: "00000000-0000-4000-8000-0000000000d2", ...archive }, { binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
  }),
  "migrations/0001_init.sql": UNIQUE_SQL,
  "src/index.ts": code,
});
const factOf = (snap: CodeSnapshot, fn: string) => snap.facts.find((f) => f.kind === "d1.check-then-act" && f.key.endsWith(`#${fn}`));

/** d1.check-then-act's status for `key` when a single-winner requirement links it. */
function linkedStatus(snap: CodeSnapshot, key: string) {
  const m = model({ config: snap.config!, code: snap });
  const input = {
    key: "no-double-booking", title: "example no-double-booking", statement: "example statement", priority: "must" as const,
    capabilities: ["single-winner"], semantics: {}, links: { code: [key] },
  };
  const requirements = [{ id: "REQ-no-double-booking-0001", digest: digestText("r"), input, file: ".flareplan/inputs/requirements/no-double-booking.yaml" }] as typeof m.requirements;
  return d1CheckThenAct.evaluate({ ...m, requirements }).find((r) => r.subject === key)?.status;
}

describe("round 3, C1: a D1 binding whose migrations path holds a home path is unknown, never fail", () => {
  it.each([["migrations_dir", "../Users/alice/migrations"], ["migrations_pattern", "../Users/alice/*.sql"]])("its %s", async (field, value) => {
    const snap = await scan(d1Files({ [field]: value }));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(factOf(snap, "claimDb")).toMatchObject({ mitigations: ["unique_constraint"] });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
  });
});

describe("round 4, C3: a literal empty migrations path is not known, so its schema is unknown", () => {
  // What Wrangler reads for "" is not known (its schema wants a set migrations_pattern to start with migrations_dir),
  // so neither the default directory nor the config's own is read: reversed from round 3, which read the default.
  it.each(["migrations_dir", "migrations_pattern"])("%s", async (field) => {
    const read = config({ name: "w", d1_databases: [{ binding: "DB", database_id: ID, [field]: "" }] });
    expect(read.environments[0]!.bindings[0]).toMatchObject({ [field]: "" });
    expect(read.environments[0]!.unresolved).toEqual([]);
    const snap = await scan(d1Files({ [field]: "" }));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
    // Not a home path: config.coverage says nothing.
    expect(configCoverage.evaluate(model({ config: snap.config! }))).toEqual([]);
  });
});

describe("round 4: an unread migrations directory leaves a linked INSERT unknown", () => {
  it("C1: also when a statement is too long to keep (500 characters or more)", async () => {
    const long = `SELECT booked_by FROM slots WHERE id = ? /* ${"x".repeat(520)} */`;
    const code = D1_CODE.replace('env.ARCHIVE.prepare("SELECT booked_by FROM slots WHERE id = ?")', `env.ARCHIVE.prepare("${long}")`);
    const snap = await scan(d1Files({ migrations_dir: "../Users/alice/migrations" }, code));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
  });

  it("C2: also a conditional INSERT, which a trigger in the unread directory may undo", async () => {
    const code = D1_CODE.replace(
      'env.ARCHIVE.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user)',
      'env.ARCHIVE.prepare("INSERT INTO slots (id, booked_by) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM slots WHERE id = ?)").bind(slot, user, slot)',
    );
    const snap = await scan(d1Files({ migrations_dir: "../Users/alice/migrations" }, code));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
  });

  // Both at once: a too-long statement must not keep the conditional INSERT's mitigation the short one loses.
  it("a conditional INSERT checked by a too-long SELECT", async () => {
    const long = `SELECT booked_by FROM slots WHERE id = ? /* ${"x".repeat(520)} */`;
    const code = D1_CODE.replace('env.ARCHIVE.prepare("SELECT booked_by FROM slots WHERE id = ?")', `env.ARCHIVE.prepare("${long}")`).replace(
      'env.ARCHIVE.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user)',
      'env.ARCHIVE.prepare("INSERT INTO slots (id, booked_by) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM slots WHERE id = ?)").bind(slot, user, slot)',
    );
    const snap = await scan(d1Files({ migrations_dir: "../Users/alice/migrations" }, code));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
  });

  // A literal "" is not read, as a home path is not: the scan says so, so a passing test cannot stand in for it.
  it("a literal empty migrations_dir is listed as not examined", async () => {
    const snap = await scan(d1Files({ migrations_dir: "" }));
    expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#d1_databases[0].migrations_dir", reason: "other" });
    expect(codeScanGaps(snap)).toContain("wrangler.jsonc#d1_databases[0].migrations_dir");
  });
});

describe("round 4, C4: an inherited key that holds a home path is the top level's", () => {
  it("config.coverage names the top-level key, with top-level wording", () => {
    const c = config({ name: "w", main: "src/index.ts", triggers: { crons: ["/Users/x/c"] }, env: { staging: {} } });
    expect(c.environments[0]!.unresolved).toEqual([{ key: "triggers", ...HOME }]);
    expect(c.environments[1]!.unresolved).toEqual([{ key: "triggers", ...HOME, inherited: true }]);
    const staging = configCoverage.evaluate(model({ config: c })).find((r) => r.subject === "environments[1]")!;
    expect(staging.scope.not_examined).toEqual([{ item: "wrangler.jsonc#triggers", reason: "outside_root" }]);
    expect(staging.actions[0]!.done_when).toBe("the top-level triggers this environment inherits holds no home-directory path");
  });
});

describe("round 3, C9: attest names no key for a key name that holds a home path", () => {
  it("its error points at the config file, and its params carry a fixed flag, not unknown_keys", () => {
    const refusal = remoteRefusal(model({ config: config({ name: "w", "/Users/x": [{ binding: "B", remote: true }] }) }), [], new Set(), OBL);
    expect(refusal?.infos[0]?.path).toBe("wrangler.jsonc");
    expect(refusal?.infos[0]?.fix?.why.params).toEqual({ keys: "", home_key_name: true });
  });
});

// Review of PR #19 (its own numbering): what the pre-merge review found.

describe("PR #19, CR2: a binding name the code reads that holds a home path", () => {
  const HOME_NAME_DONE_WHEN = "the code reads no env binding by a name that holds a home-directory path";

  it("the scanner records the read as a gap of its own, outside_root, with no fact and no path", async () => {
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }),
      "src/index.ts": 'export default { fetch(r: Request, env: any) { return new Response(String(env["/Users/x/K"])); } };\n',
    });
    expect(JSON.stringify(snap)).not.toContain("/Users/x");
    expect(snap.facts.filter((f) => f.kind === "env.use")).toEqual([]);
    expect(snap.scope.not_examined).toContainEqual({ item: "src/index.ts:1: home-path binding name omitted", reason: "outside_root" });
    // As any code not read, it keeps a test's proof from standing for the code (the rules that check one).
    expect(codeScanGaps(snap)).toContain("src/index.ts:1");
  });

  it("with no Wrangler config read, binding.declared-vs-used still says the code uses a binding (no config to compare)", () => {
    const code = codeUsing([]);
    const gap = { item: "src/index.ts:3: home-path binding name omitted", reason: "outside_root" as const };
    const results = bindingDeclaredVsUsed.evaluate(model({ config: null, code: { ...code, scope: { ...code.scope, not_examined: [gap] } } }));
    expect(results.map((r) => r.status)).toEqual(["unknown"]);
  });

  it("binding.declared-vs-used gives one unknown per environment, with an Action that can become true", () => {
    const code = codeUsing([]);
    const gap = { item: "src/index.ts:3: home-path binding name omitted", reason: "outside_root" as const };
    const snap = { ...code, scope: { ...code.scope, not_examined: [...code.scope.not_examined, gap] } };
    const c = config({ name: "w", main: "src/index.ts", env: { staging: {} } });
    const results = bindingDeclaredVsUsed.evaluate(model({ config: c, code: snap })).filter((r) => r.actions.some((a) => a.why.template === "code_home_binding_name"));
    expect(results.map((r) => [r.subject, r.status])).toEqual([["environments[0]", "unknown"], ["environments[1]", "unknown"]]);
    expect(results.map((r) => r.actions[0]!.why.params)).toEqual([{ env_index: 0 }, { env_index: 1 }]);
    expect(results[0]!.actions[0]).toMatchObject({ kind: "ask_user", actor: "user", done_when: HOME_NAME_DONE_WHEN });
    // Without such a gap, nothing is asked.
    expect(bindingDeclaredVsUsed.evaluate(model({ config: c, code })).filter((r) => r.actions.some((a) => a.why.template === "code_home_binding_name"))).toEqual([]);
  });
});

describe("PR #19, C1: binding.remote-to-prod knows production only by every name marked so", () => {
  const ID2 = "00000000000000000000000000000002";
  const staging = { kv_namespaces: [{ binding: "KV", id: ID2, remote: true }] };
  const env = (e: Record<string, { production: boolean }>) =>
    ProjectSettings.parse({ ...settings, environments: Object.fromEntries(Object.entries(e).map(([n, v]) => [n, { account: "main", deployed: true, ...v }])) });
  const stagingKv = (cfg: object, s: ProjectSettings) => bindingRemoteToProd.evaluate(model({ config: config({ name: "w", main: "src/index.ts", ...cfg }), settings: s })).filter((r) => r.subject === "staging.KV");

  it("(a) a production environment absent from the config is unknown, though env.default makes the counts agree", () => {
    const results = stagingKv({ env: { default: {}, staging } }, env({ default: { production: true }, production: { production: true }, staging: { production: false } }));
    expect(results.map((r) => r.status)).toEqual(["unknown"]);
  });

  it("(b) a production environment whose name holds a home path, sharing staging's KV, never passes", () => {
    const results = stagingKv(
      { env: { default: {}, staging, "/Users/x/prod": { kv_namespaces: [{ binding: "KV", id: ID2 }] } } },
      env({ default: { production: true }, "/Users/x/prod": { production: true }, staging: { production: false } }),
    );
    expect(results.map((r) => r.status)).toEqual(["unknown"]);
    expect(JSON.stringify(results)).not.toContain("/Users/x");
    // That environment is in the file, under a name that is not read: the Action asks for one without a home path.
    expect(results[0]!.actions.map((a) => a.done_when)).toEqual([expect.stringMatching(HOME_DONE_WHEN)]);
  });
});

describe("PR #19: a computed part under a home-path key", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));

  it("C2: directly in an environment, it leaves the environment's literal account_id compared with the label's", () => {
    const A = "00000000000000000000000000000001";
    const B = "0000000000000000000000000000a002";
    const c = ts({ name: "w", env: { prod: { account_id: A, "/Users/x/k": {} } } }, [{ path: 'env.prod["/Users/x/k"]', line: 3, kept: [] }]);
    const s = ProjectSettings.parse({ project: "p", environments: { prod: { account: "main", deployed: true } }, accounts: { main: { cf_profile: "default" } } });
    const answer = confirmAccountLabel(s, c, "main", { authenticated: true, accounts: [{ id: B }] }, { version: 1, projects: [], accounts: [] });
    expect(answer).toMatchObject({ why: { template: "account_mapping_conflict" } });
  });

  it("C16: in a known section that declares no binding, attest does not refuse", () => {
    const c = ts({ name: "w", main: "src/index.ts", observability: { enabled: true, "/Users/alice/key": null } }, [{ path: 'observability["/Users/alice/key"]', line: 2 }]);
    expect(remoteRefusal(model({ config: c }), [], new Set(), OBL)).toBeNull();
  });
});

describe("PR #19, C17: attest names a key an environment inherits at the top level, once", () => {
  it("an inherited assets binding that holds a home path gives one info, at the top-level key", () => {
    const c = config({ name: "w", main: "src/index.ts", assets: { binding: "/Users/alice/x", directory: "./public" }, env: { staging: {} } });
    const refusal = remoteRefusal(model({ config: c }), [], new Set(), OBL);
    expect(refusal?.infos.map((i) => i.path)).toEqual(["wrangler.jsonc#assets"]);
    expect(refusal?.infos[0]?.fix).toBeDefined();
  });
});

describe("PR #19: do.class-declaration", () => {
  const evaluate = (cfg: object) => doClassDeclaration.evaluate(model({ config: config({ name: "w", main: "src/index.ts", ...cfg }), code: codeUsing([]) }));

  it("C10: an export whose state holds a home path still declares its class, so exports and migrations are both read", () => {
    const results = evaluate({ exports: { A: { type: "durable-object", state: "/Users/x/s" } }, migrations: [{ tag: "v1", new_classes: ["B"] }] });
    expect(results.map((r) => r.status)).toEqual(["fail"]);
  });

  it("C18: an environment that inherits exports holding a home path is pointed at the top-level exports", () => {
    const c = config({ name: "w", main: "src/index.ts", exports: { "/Users/x/C": { type: "durable-object" } }, env: { staging: { migrations: [{ tag: "v1", new_classes: ["A"] }] } } });
    const m = model({ config: c, code: codeUsing([]) });
    const r = doClassDeclaration.evaluate(m).find((x) => x.actions.some((a) => a.why.template === "do_exports_unresolved"))!;
    expect(r.evidence.map((e) => (e.type === "config" ? e.path : ""))).toEqual(["environments[1].migrations", "exports"]);
    expect(r.actions[0]!.why.params).toMatchObject({ env_index: 1, config_path: "exports" });
    const untrusted = doClassUntrusted(m, r.actions);
    expect(untrusted.map((u) => u.text)).toEqual(["exports"]);
  });

  it("C19: a class not found while a declaration list holds a home path asks for one that holds none", () => {
    const [r] = evaluate({ durable_objects: { bindings: [{ name: "D", class_name: "D" }] }, migrations: [{ tag: "v1", new_classes: ["/Users/x"] }] });
    expect(r).toMatchObject({ status: "unknown" });
    expect(r!.message).toContain("or holds a home-directory path");
    expect(r!.actions[0]!.done_when).toMatch(HOME_DONE_WHEN);
    expect(JSON.stringify(r)).not.toContain("/Users/x");
  });
});

describe("PR #19, C22: queues.consumer-dlq labels a producer left unread for a home path outside_root", () => {
  it("the gap for such a producer is outside_root", () => {
    const consumers = [{ queue: "main", dead_letter_queue: "dlq" }, { queue: "dlq" }];
    const results = dlq({ queues: { producers: [{ binding: "/Users/x/P", queue: "q" }], consumers } });
    const gaps = results.flatMap((r) => r.scope.not_examined).filter((g) => g.item.startsWith("queues"));
    expect(gaps).toEqual([{ item: `queues: ${HOME_PATH_REASON}`, reason: "outside_root" }]);
  });
});

describe("PR #19, C15: a statement too long to keep is classed by its full text", () => {
  it("a conditional UPDATE after a long comment needs the schema to rule out UPDATE triggers", async () => {
    const update = `/* ${"x".repeat(520)} */ UPDATE slots SET booked_by = ? WHERE id = ? AND booked_by IS NULL`;
    const code = D1_CODE.replace('env.ARCHIVE.prepare("INSERT INTO slots (id, booked_by) VALUES (?, ?)").bind(slot, user)', `env.ARCHIVE.prepare("${update}").bind(user, slot)`);
    const snap = await scan(d1Files({ migrations_dir: "../Users/alice/migrations" }, code));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
    const read = factOf(await scan(d1Files({}, code)), "claimArchive");
    expect(read).toMatchObject({ mitigations: expect.arrayContaining(["conditional_where"]) });
    expect(read).not.toHaveProperty("conflict_trigger_unknown");
  });
});

describe("PR #19, C23: a tsconfig target that spells a home path inside the repository is not read", () => {
  it("through extends: the file is not read, and extends is outside_root", async () => {
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }),
      "tsconfig.json": JSON.stringify({ extends: "./ab:/Users/alice/t.json" }),
      "ab:/Users/alice/t.json": JSON.stringify({ compilerOptions: {} }),
      // A type-only import makes the scanner read tsconfig.
      "src/index.ts": 'import { type Foo } from "./foo";\nexport default { fetch() { const f: Foo = "x"; return new Response(f); } };\n',
      "src/foo.ts": "export type Foo = string;\nexport const bar = 1;\n",
    });
    expect(snap.files.map((f) => f.path)).not.toContain("ab:/Users/alice/t.json");
    expect(snap.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends", reason: "outside_root" });
    expect(JSON.stringify(snap)).not.toContain("Users/alice");
  });

  it("through the Wrangler tsconfig, with backslashes read as part of a name (C5 closes this route)", async () => {
    const tsconfig = "ab:/x/../Users/alice\\..\\..\\t.json";
    expect(config({ name: "w", tsconfig }).environments[0]!.unresolved).toContainEqual({ key: "tsconfig", ...HOME });
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts", tsconfig }),
      "ab:/Users/alice\\..\\..\\t.json": JSON.stringify({ compilerOptions: {} }),
      "src/index.ts": 'import { type Foo } from "./foo";\nexport default { fetch() { const f: Foo = "x"; return new Response(f); } };\n',
      "src/foo.ts": "export type Foo = string;\nexport const bar = 1;\n",
    });
    expect(snap.files.map((f) => f.path).filter((p) => p.startsWith("ab:"))).toEqual([]);
    expect(snap.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#tsconfig", reason: "outside_root" });
    expect(JSON.stringify(snap)).not.toContain("Users/alice");
  });
});

describe("PR #19, C5: a migrations path whose backslash, read as part of a name, climbs into a home directory", () => {
  it("is not read: a linked INSERT is unknown, and nothing in the scan spells the path", async () => {
    const snap = await scan(d1Files({ migrations_dir: "x\\y/../../Users/alice/m" }));
    const archive = factOf(snap, "claimArchive")!;
    expect(archive).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });
    expect(linkedStatus(snap, archive.key)).toBe("unknown");
    expect(JSON.stringify(snap.scope.not_examined)).not.toMatch(/\.\.\/Users\/|Users\/alice/);
  });
});

describe("delta review of PR #19", () => {
  const ts = (value: object, dynamic: RawConfigRead["dynamic"]) =>
    normalizeConfig({ value, lineOf: () => 1, errors: [], dynamic }, "cloudflare.config.ts", "cloudflare-config-ts", table, digestText("x"));
  const TYPED = {
    "src/index.ts": 'import { type Foo } from "./foo";\nexport default { fetch() { const f: Foo = "x"; return new Response(f); } };\n',
    "src/foo.ts": "export type Foo = string;\nexport const bar = 1;\n",
  };
  const extendsScan = (spec: string, files: Record<string, string>) =>
    scan({ "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }), "tsconfig.json": JSON.stringify({ extends: spec }), ...TYPED, ...files });

  it("C6: an extends target that holds a home path before `..` erases it is not read", async () => {
    const snap = await extendsScan("./fixtures,/home/alice/../../../base.json", { "base.json": JSON.stringify({ compilerOptions: {} }) });
    expect(snap.files.map((f) => f.path)).not.toContain("base.json");
    expect(snap.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends", reason: "outside_root" });
    // A path that only climbs through a repository directory named Users is still read.
    const plain = await extendsScan("./Users/alice/../../base.json", { "base.json": JSON.stringify({ compilerOptions: {} }) });
    expect(plain.files.map((f) => f.path)).toContain("base.json");
  });

  it("C7: an extends candidate that spells a home path is not read; apps/home/tsconfig.json still is", async () => {
    const snap = await extendsScan("./fixtures,/home", { "fixtures,/home/tsconfig.json": JSON.stringify({ compilerOptions: {} }) });
    expect(snap.files.map((f) => f.path)).not.toContain("fixtures,/home/tsconfig.json");
    expect(snap.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends", reason: "outside_root" });
    const apps = await extendsScan("./apps/home", { "apps/home/tsconfig.json": JSON.stringify({ compilerOptions: {} }) });
    expect(apps.files.map((f) => f.path)).toContain("apps/home/tsconfig.json");
  });

  it("C11: attest names a named environment called default by its own path, not the top level's", () => {
    const c = config({ name: "w", main: "src/index.ts", kv_namespaces: [{ binding: "/Users/x/A", id: ID }], env: { default: { kv_namespaces: [{ binding: "/Users/x/B", id: ID }] } } });
    const refusal = remoteRefusal(model({ config: c }), [], new Set(), OBL);
    expect(refusal?.infos.map((i) => i.path)).toEqual(["wrangler.jsonc#kv_namespaces", "wrangler.jsonc#env.default.kv_namespaces"]);
  });

  it("C12, U2: each path is cut to 300 characters, after paths are deduplicated in full", () => {
    const file = `${"d/".repeat(149)}w.jsonc`.slice(0, 299);
    const top = (unresolved: { key: string; reason: string }[]) => ({ ...config({ name: "w" }), file, environments: [{ ...config({ name: "w" }).environments[0]!, unresolved }] });
    // A key name that holds a home path points at the config as a whole: cut too (C12).
    const home = remoteRefusal(model({ config: { ...top([{ key: "unknown_keys", reason: HOME_PATH_REASON }]), file: `${file}xyz` } }), [], new Set(), OBL);
    expect(home?.infos.map((i) => i.path?.length)).toEqual([300]);
    // Two places whose paths share their first 300 characters stay two (U2).
    const long = remoteRefusal(model({ config: top([{ key: "kv_namespaces", reason: HOME_PATH_REASON }, { key: "r2_buckets", reason: HOME_PATH_REASON }]) }), [], new Set(), OBL);
    expect(long?.infos.map((i) => i.path?.length)).toEqual([300, 300]);
  });

  it("C13, C15: a producer under a part that is not literal asks for queues without a home path, in config.coverage and the DLQ rule", () => {
    const c = ts({ name: "w", queues: { producers: [{ binding: "/Users/alice/Q" }], consumers: [{ queue: "main", dead_letter_queue: "dlq" }, { queue: "dlq" }] } }, [{ path: "queues.producers[0]", line: 2, kept: [] }]);
    const [coverage] = configCoverage.evaluate(model({ config: c }));
    expect(coverage!.actions[0]!.done_when).toBe("the names and values in queues of this environment's Wrangler config hold no home-directory path");
    const dlqResult = queuesConsumerDlq.evaluate(model({ config: c })).find((r) => r.actions.some((a) => a.why.template === "dlq_producers_unresolved"))!;
    expect(dlqResult.message).toContain("or holds a home-directory path");
    expect(dlqResult.actions[0]!.done_when).toContain("literal queues.producers config that holds no home-directory path");
  });
});

describe("second delta review of PR #19", () => {
  it("C1: an extends that spells a home path after a leading `..` is neither read nor listed in untrusted[]", async () => {
    const snap = await scan({
      "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }),
      "tsconfig.json": JSON.stringify({ extends: "../Users/alice/base.json" }),
      "src/index.ts": 'import { type Foo } from "./foo";\nexport default { fetch() { const f: Foo = "x"; return new Response(f); } };\n',
      "src/foo.ts": "export type Foo = string;\nexport const bar = 1;\n",
    });
    expect(snap.scope.not_examined).toContainEqual({ item: "tsconfig.json#extends", reason: "outside_root" });
    expect(JSON.stringify(codeSnapshotUntrusted(snap))).not.toContain("Users/alice");
  });
});

describe("CodeRabbit on PR #19, second pass (1): a plain assignment is a write, not a read", () => {
  const gaps = (snap: CodeSnapshot) => snap.scope.not_examined.filter((n) => n.item.endsWith(": home-path binding name omitted"));
  const code = (statement: string) => `export default { fetch(r: Request, env: any) { ${statement} return new Response("ok"); } };\n`;
  it("env[<home name>] = v records no gap; += reads it, so it does", async () => {
    const write = await scan({ "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }), "src/index.ts": code('env["/Users/x/K"] = 1;') });
    expect(gaps(write)).toEqual([]);
    const compound = await scan({ "wrangler.jsonc": JSON.stringify({ name: "w", main: "src/index.ts" }), "src/index.ts": code('env["/Users/x/K"] += 1;') });
    expect(gaps(compound)).toHaveLength(1);
  });
});
