import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPLANATIONS } from "../../src/commands/explain-code.ts";
import { COMMANDS } from "../../src/commands/index.ts";
import { digestText } from "../../src/core/canonical.ts";
import type { ExecFn } from "../../src/core/io.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { redactOutput } from "../../src/core/redact.ts";
import type { Obligation } from "../../src/core/schema/records.ts";
import { type ExecCall, fakeRunner, NOW, RUNNERS, run, type Sandbox, sandbox, seedDecision, withTty, writeUserConfig } from "../protocol/helpers-15b.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { normalizeConfig } from "../../src/collect/config/normalize.ts";
import { readJsonc } from "../../src/collect/config/read.ts";
import { holdsHomePath, setHome } from "../../src/core/home-path.ts";
import { shownErrorPath, shownText } from "../../src/core/output.ts";
import { remoteRefusal } from "../../src/protocol/attest.ts";
import { model } from "../rules/deterministic-model.ts";

vi.setConfig({ testTimeout: 60_000 });

// Decision 20 (docs/superpowers/specs/2026-12-10-trust-decisions.md, issue #15): the Action that asks the user for
// --allow-remote put binding names from the Wrangler config into `why.params` and `do.argv`, and a name that is not
// identifier-shaped became `<binding>`, so following the Action could never pass. The Action now passes a token
// FlarePlan computes over everything the run can reach, and the token stops matching when the config changes.

const TOKEN = /^sha256:[0-9a-f]{64}$/;
const passing = (calls?: ExecCall[]) => fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
const KV_A = '{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000a" }';
const remote = (t: string) => t.replace(KV_A, KV_A.replace(" }", ', "remote": true }'));
const named = (name: string) => (t: string) => t.replace('"binding": "BOOKINGS"', `"binding": "${name}"`);
const beforeVars = (entry: string) => (t: string) => t.replace('"vars": {', `${entry}\n  "vars": {`);

describe("audit: attest --allow-remote takes a token FlarePlan computed, never a name from the config", () => {
  let s: Sandbox;
  let calls: ExecCall[];
  let original: string;
  beforeEach(async () => {
    s = await sandbox();
    calls = [];
    await writeUserConfig(s);
    original = await readFile(join(s.repo, "wrangler.jsonc"), "utf8");
  });
  afterEach(() => s.cleanup());

  const config = (...edits: ((t: string) => string)[]) => writeFile(join(s.repo, "wrangler.jsonc"), edits.reduce((t, edit) => edit(t), original));

  /** Runs attest, expects the remote refusal, and returns the envelope and its Action's argv without "flareplan". */
  async function refused(id: string, allow?: string) {
    const { exit, env } = await run(s, ["attest", id, ...(allow === undefined ? [] : ["--allow-remote", allow])], passing(calls));
    expect(exit).toBe(2);
    expect(calls).toHaveLength(0);
    const fix = env.errors[0]!.fix!;
    return { env, fix, argv: fix.do.argv.slice(1) };
  }

  /** What a command prints in text mode (no --json). */
  async function text(argv: string[]): Promise<string> {
    const [name, ...rest] = argv;
    let out = "";
    await COMMANDS[name!]!(rest, { cwd: s.repo, now: NOW, exec: passing(), fetcher: async () => { throw new Error("this test never fetches"); }, stdout: (t) => (out += t) });
    return out;
  }

  it.each([
    ["a remote KV binding named my-db", [remote, named("my-db")]],
    ["a key the vendored schema does not know, not identifier-shaped", [beforeVars('"example-future-bindings": [{ "binding": "FUTURE", "remote": true }],')]],
  ])("running exactly the refusal's Action gets past the refusal: %s", async (_, edits) => {
    await config(...edits);
    const { obligation } = await seedDecision(s);
    const { argv } = await refused(obligation.id);
    const { exit, env } = await run(s, argv, passing(calls));
    expect(env.errors).toEqual([]);
    expect(exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  describe("consent binds to what was shown", () => {
    const KV_C = '{ "binding": "ARCHIVE", "id": "0000000000000000000000000000000c", "remote": true }';
    const kvAfter = (t: string) => t.replace(/(\{ "binding": "BOOKINGS"[^}]*\},)/, `$1\n    ${KV_C},`);
    const kvBefore = (t: string) => t.replace(/(\{ "binding": "BOOKINGS"[^}]*\},)/, `${KV_C},\n    $1`);
    const vectorize = (index: string) => beforeVars(`"vectorize": [{ "binding": "VEC", "index_name": "${index}", "remote": true }],`);
    const service = (environment: string) => beforeVars(`"services": [{ "binding": "AUTH", "service": "example-auth", "environment": "${environment}" }],`);
    const r2 = (jurisdiction: string) => beforeVars(`"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "example-archive"${jurisdiction}, "remote": true }],`);
    const retries = (n: string) => (t: string) => t.replace('"vars": {', `"vars": {\n    "RETRIES": "${n}",`);
    it.each([
      ["the same binding name points at another resource", [remote], [remote, (t: string) => t.replace('"0000000000000000000000000000000a", "remote": true', '"0000000000000000000000000000000b", "remote": true')]],
      ["a second remote binding is added", [remote], [remote, r2("")]],
      ["the same name appears in another environment", [remote], [remote, beforeVars('"env": { "production": { "kv_namespaces": [{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000a", "remote": true }] } },')]],
      // What FlarePlan's reading of the config does not keep, or keeps but does not show: the file's digest covers it.
      ["a Vectorize index name changes", [vectorize("example-index-a")], [vectorize("example-index-b")]],
      ["a service binding's environment changes", [service("staging")], [service("production")]],
      ["an R2 jurisdiction changes", [r2("")], [r2(', "jurisdiction": "eu"')]],
      // Any edit after the user's OK asks again, even one that changes nothing the test can reach.
      ["an unrelated edit changes a var's value", [remote, retries("3")], [remote, retries("4")]],
      ["two bindings are only reordered", [remote, kvAfter], [remote, kvBefore]],
    ])("the old Action refuses with token_changed when %s", async (_, shown, edited) => {
      await config(...shown);
      const { obligation } = await seedDecision(s);
      const old = await refused(obligation.id);
      await config(...edited);
      const { exit, env } = await run(s, old.argv, passing(calls));
      expect(env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "token_changed" });
      expect(exit).toBe(2);
      expect(calls).toHaveLength(0);
      // A new Action with a new token, which is no dead end either.
      const next = env.errors[0]!.fix!.do.argv;
      expect(next).toEqual(["flareplan", "attest", obligation.id, "--allow-remote", expect.stringMatching(TOKEN)]);
      expect(next.at(-1)).not.toBe(old.argv.at(-1));
      expect((await run(s, next.slice(1), passing())).exit).toBe(0);
    });

    it("control: with the config unchanged, the old Action passes", async () => {
      await config(remote, kvAfter);
      const { obligation } = await seedDecision(s);
      const old = await refused(obligation.id);
      expect((await run(s, old.argv, passing(calls))).exit).toBe(0);
      expect((await run(s, old.argv, passing(calls))).exit).toBe(0);
      expect(calls).toHaveLength(4);
    });

    // The user's OK is for this test: another test registered under the same obligation asks again.
    const REWRITTEN = 'import { it } from "vitest";\nit("one winner, rewritten", () => {});\n';
    it.each([
      ["its test file is rewritten", async (o: Obligation) => {
        await writeFile(join(s.repo, o.test.file), REWRITTEN);
        return { ...o, test: { ...o.test, file_digest: digestText(REWRITTEN) } };
      }],
      ["its negative control changes", async (o: Obligation) => ({ ...o, negative_control: { env: { BOOKING_IMPL: "memory" }, expect: "fail" as const } })],
      ["its test arguments change", async (o: Obligation) => ({ ...o, test: { ...o.test, args: ["--reporter=verbose"] } })],
    ])("the old Action refuses with token_changed when the obligation is registered again and %s", async (_, change) => {
      await config(remote);
      const { decision, obligation } = await seedDecision(s);
      const old = await refused(obligation.id);
      // As review records it: the same obligation ID, a new revision of the decision.
      const ledger = await openLedger(await s.root());
      const d = (await ledger.read("Decision", decision.id))!;
      const o = await change(d.obligations[0]!);
      const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
      const deps = { ...content.deps, code: { ...content.deps.code, [o.test.file]: o.test.file_digest } };
      await ledger.write("Decision", { ...content, obligations: [o], deps }, { expectRevision: revision, actor: "agent", now: NOW });
      const { exit, env } = await run(s, old.argv, passing(calls));
      expect(env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "token_changed" });
      // Nothing changed in the config: the error sends the person to the registered test too, in one shown line.
      expect(env.errors[0]!.expected).toContain("read what changed in the config and in the registered test");
      expect(env.errors[0]!.expected!.length).toBeLessThanOrEqual(300);
      expect(exit).toBe(2);
      expect(calls).toHaveLength(0);
      expect((await run(s, env.errors[0]!.fix!.do.argv.slice(1), passing())).exit).toBe(0);
    });

    it("the old Action refuses with token_changed when config.json gives the runner another command", async () => {
      await config(remote);
      const { obligation } = await seedDecision(s);
      const old = await refused(obligation.id);
      // The same alias, another command: the person allowed the run that the old command makes.
      await writeUserConfig(s, { ...RUNNERS, vitest: ["npx", "vitest", "run"] });
      const { exit, env } = await run(s, old.argv, passing(calls));
      expect(env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "token_changed" });
      expect(exit).toBe(2);
      expect(calls).toHaveLength(0);
      expect((await run(s, env.errors[0]!.fix!.do.argv.slice(1), passing())).exit).toBe(0);
    });

    it("a stale token next to the current one does not refuse: the current one allows the run", async () => {
      await config(remote);
      const { obligation } = await seedDecision(s);
      const stale = (await refused(obligation.id)).argv.at(-1)!;
      await config(remote, named("ARCHIVE"));
      const current = (await refused(obligation.id)).argv.at(-1)!;
      const { exit, env } = await run(s, ["attest", obligation.id, "--allow-remote", `${stale},${current}`], passing(calls));
      expect(env.errors).toEqual([]);
      expect(exit).toBe(0);
      expect(calls).toHaveLength(2);
    });
  });

  it("the R2 line shows the bucket's jurisdiction, which picks another bucket of the same name", async () => {
    await config(beforeVars('"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "example-archive", "jurisdiction": "eu", "remote": true }],'));
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toEqual(["r2 ARCHIVE (default): example-archive (jurisdiction eu)"]);
  });

  it("an entry untrusted[] cannot show in full gets its own error item, and the token still allows the run", async () => {
    // 290 characters: the line `kv <name> (default): <id>` is clipped at 300 characters, before the namespace ID.
    await config(remote, named(`B${"x".repeat(289)}`));
    const { obligation } = await seedDecision(s);
    const { env, argv } = await refused(obligation.id);
    expect(env.errors).toContainEqual(expect.objectContaining({ code: "E_REMOTE_BINDING", path: "wrangler.jsonc#kv_namespaces", got: "not_shown_in_full" }));
    expect((await run(s, argv, passing(calls))).exit).toBe(0);
  });

  it("an entry that shows in full, a KV namespace ID included, gets no such item", async () => {
    await config(remote);
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.errors.map((e) => e.got)).toEqual(["BOOKINGS"]);
  });

  // The model keeps no resource of an `other` kind and only the path of a key it does not know; a value the config does
  // not state literally, or leaves out, is not shown either. Their line never shows the whole target.
  it.each([
    ["a Vectorize binding with an index", beforeVars('"vectorize": [{ "binding": "VEC", "index_name": "example-index", "remote": true }],'), "wrangler.jsonc#vectorize"],
    ["a key the vendored schema does not know", beforeVars('"example_future_bindings": [{ "binding": "FUTURE", "remote": true }],'), "wrangler.jsonc#example_future_bindings"],
    ["a D1 binding whose preview database is not a literal", beforeVars('"d1_databases": [{ "binding": "DB", "database_id": "00000000-0000-4000-8000-0000000000d1", "preview_database_id": 42, "remote": true }],'), "wrangler.jsonc#d1_databases"],
    ["a service binding whose entrypoint is not a literal", beforeVars('"services": [{ "binding": "ADMIN", "service": "example-api", "entrypoint": 42 }],'), "wrangler.jsonc#services"],
    ["a KV binding with no id", (t: string) => t.replace(KV_A, '{ "binding": "BOOKINGS", "remote": true }'), "wrangler.jsonc#kv_namespaces"],
    ["a D1 binding with neither a database ID nor a name", beforeVars('"d1_databases": [{ "binding": "DB", "remote": true }],'), "wrangler.jsonc#d1_databases"],
    ["an R2 binding with no bucket name", beforeVars('"r2_buckets": [{ "binding": "ARCHIVE", "remote": true }],'), "wrangler.jsonc#r2_buckets"],
    ["an R2 binding whose jurisdiction is not a string", beforeVars('"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "example-archive", "jurisdiction": 7, "remote": true }],'), "wrangler.jsonc#r2_buckets"],
  ])("%s always gets a not_shown_in_full item, and the token still allows the run", async (_, edit, path) => {
    await config(edit);
    const { obligation } = await seedDecision(s);
    const { env, argv } = await refused(obligation.id);
    expect(env.errors).toContainEqual(expect.objectContaining({ code: "E_REMOTE_BINDING", path, got: "not_shown_in_full" }));
    expect((await run(s, argv, passing(calls))).exit).toBe(0);
  });

  // Wrangler's dev paths, the Vitest pool's remote bindings among them, use the preview resource when the config gives
  // one; a service's environment picks another Worker. The line shows what the run uses.
  it.each([
    [
      "a KV binding with a preview_id shows the preview namespace, the run's target",
      (t: string) => t.replace(KV_A, '{ "binding": "CACHE", "id": "0000000000000000000000000000000c", "preview_id": "0000000000000000000000000000000d", "remote": true }'),
      "kv CACHE (default): 0000000000000000000000000000000d (preview; id 0000000000000000000000000000000c)",
    ],
    [
      "a service binding with an environment shows it",
      beforeVars('"services": [{ "binding": "AUTH", "service": "example-auth", "environment": "production" }],'),
      "service AUTH (default): example-auth (environment production)",
    ],
    [
      "a service binding with an entrypoint shows it",
      beforeVars('"services": [{ "binding": "ADMIN", "service": "example-api", "entrypoint": "AdminApi" }],'),
      "service ADMIN (default): example-api (entrypoint AdminApi)",
    ],
  ])("%s, in full", async (_, edit, line) => {
    await config(edit);
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toContain(line);
    expect(env.errors.map((e) => e.got)).not.toContain("not_shown_in_full");
  });

  // Decision 21: a config string that holds a home path is not read. A field of a read binding (decision 20's fields and
  // the R2 jurisdiction its line shows among them) is not read: the line says "not read", and it is listed as unresolved, so
  // attest refuses as for any binding the run reaches: the line shows no value there, and the entry is flagged. Without
  // the home path, the line shows the value in full.
  const homeRows: [what: string, edit: (home: boolean) => (t: string) => string, path: string, line: (home: boolean) => string, args?: string[]][] = [
    [
      "a KV preview_id",
      (home) => (t) => t.replace(KV_A, `{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000a", "preview_id": "${home ? "/Users/alice/ns" : "0000000000000000000000000000000d"}", "remote": true }`),
      "wrangler.jsonc#kv_namespaces",
      (home) => `kv BOOKINGS (default): ${home ? "not read" : "0000000000000000000000000000000d"} (preview; id 0000000000000000000000000000000a)`,
    ],
    [
      "a D1 preview_database_id",
      (home) => beforeVars(`"d1_databases": [{ "binding": "DB", "database_id": "00000000-0000-4000-8000-0000000000d1", "preview_database_id": "${home ? "/Users/alice/db" : "00000000-0000-4000-8000-0000000000d2"}", "remote": true }],`),
      "wrangler.jsonc#d1_databases",
      (home) => `d1 DB (default): ${home ? "not read" : "00000000-0000-4000-8000-0000000000d2"} (preview; database 00000000-0000-4000-8000-0000000000d1)`,
    ],
    [
      "an R2 preview_bucket_name",
      (home) => beforeVars(`"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "example-archive", "preview_bucket_name": "${home ? "/Users/alice/b" : "example-preview"}", "remote": true }],`),
      "wrangler.jsonc#r2_buckets",
      (home) => `r2 ARCHIVE (default): ${home ? "not read" : "example-preview"} (preview; bucket example-archive)`,
    ],
    [
      "an R2 jurisdiction",
      (home) => beforeVars(`"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "example-archive", "jurisdiction": "${home ? "/Users/alice/eu" : "eu"}", "remote": true }],`),
      "wrangler.jsonc#r2_buckets",
      (home) => `r2 ARCHIVE (default): example-archive (jurisdiction ${home ? "unknown" : "eu"})`,
    ],
    [
      // A Durable Object binding has no remote flag: only --remote makes the run reach it.
      "a Durable Object's environment",
      (home) => beforeVars(`"durable_objects": { "bindings": [{ "name": "COUNTER", "class_name": "Counter", "script_name": "example-counter", "environment": "${home ? "/Users/alice/e" : "production"}" }] },`),
      "wrangler.jsonc#durable_objects.bindings",
      (home) => `durable_object COUNTER (default): example-counter.Counter (environment ${home ? "not read" : "production"})`,
      ["--remote"],
    ],
    [
      "a service binding's environment",
      (home) => beforeVars(`"services": [{ "binding": "AUTH", "service": "example-auth", "environment": "${home ? "/Users/alice/e" : "production"}" }],`),
      "wrangler.jsonc#services",
      (home) => `service AUTH (default): example-auth (environment ${home ? "not read" : "production"})`,
    ],
    [
      "a service binding's entrypoint",
      (home) => beforeVars(`"services": [{ "binding": "ADMIN", "service": "example-api", "entrypoint": "${home ? "/Users/alice/E" : "AdminApi"}" }],`),
      "wrangler.jsonc#services",
      (home) => `service ADMIN (default): example-api (entrypoint ${home ? "not read" : "AdminApi"})`,
    ],
  ];

  it.each(homeRows)("%s that holds a home path is not read: nothing prints it, the entry is flagged, and the run stays incomplete", async (_, edit, path, line, args) => {
    await config(edit(true));
    const { obligation } = await seedDecision(s, { args });
    const { env, argv } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toContain(line(true));
    expect(env.errors).toContainEqual(expect.objectContaining({ code: "E_REMOTE_BINDING", path, got: "not_shown_in_full" }));
    expect(JSON.stringify(env)).not.toContain("/Users/alice");
    expect(await text(["attest", obligation.id])).not.toContain("/Users/alice");
    expect((await run(s, ["inspect"])).raw).not.toContain("/Users/alice");
    // The token gets past the refusal and the test runs, but the part not read leaves the scan incomplete (decision 21).
    const ran = await run(s, argv, passing(calls));
    expect(ran.env.errors).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(ran.env.actions.map((a) => a.why.template)).toContain("obligation_code_scan_incomplete");
    expect(ran.exit).toBe(4);
    expect(ran.raw).not.toContain("/Users/alice");
  });

  it.each(homeRows)("%s without a home path is read: the line shows it in full, and the run completes", async (_, edit, path, line, args) => {
    await config(edit(false));
    const { obligation } = await seedDecision(s, { args });
    const { env, argv } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toContain(line(false));
    expect(env.errors).not.toContainEqual(expect.objectContaining({ path, got: "not_shown_in_full" }));
    expect((await run(s, argv, passing(calls))).exit).toBe(0);
  });

  // Decision 20 keeps no refusal of its own for an unread target: the binding is read, the line says its target is not
  // read and is flagged, and the user's token is for exactly that line.
  it("a reached binding whose preview target is not read needs the token, which covers the line that says so", async () => {
    const withPreview = (id: string) => (t: string) => t.replace(KV_A, `{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000a", "preview_id": "${id}", "remote": true }`);
    await config(withPreview("/Users/alice/ns"));
    const { obligation } = await seedDecision(s);
    // Without --allow-remote: refused before anything runs, the line says "not read", and the entry is flagged.
    const { env, argv } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toEqual(["kv BOOKINGS (default): not read (preview; id 0000000000000000000000000000000a)"]);
    expect(env.errors.map((e) => e.got)).toEqual(["BOOKINGS", "not_shown_in_full"]);
    expect(argv).toEqual(["attest", obligation.id, "--allow-remote", expect.stringMatching(TOKEN)]);
    // The token is for that line: once the config gives a literal preview ID, the line changes and attest asks again.
    await config(withPreview("0000000000000000000000000000000d"));
    const stale = await run(s, argv, passing(calls));
    expect(stale.env.errors.map((e) => e.got)).toContain("token_changed");
    expect(calls).toHaveLength(0);
    // On the config the user saw, the token lets the test run; the target not read leaves the code scan incomplete.
    await config(withPreview("/Users/alice/ns"));
    const ran = await run(s, argv, passing(calls));
    expect(ran.env.errors).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(ran.env.actions.map((a) => a.why.template)).toContain("obligation_code_scan_incomplete");
    expect(ran.raw).not.toContain("/Users/alice");
  });

  it("a field that holds a home path on a binding the run does not reach: attest does not refuse, and records no strong proof", async () => {
    // A local KV binding: the run reaches nothing remote, but the unread field leaves the code scan incomplete.
    await config((t) => t.replace(KV_A, '{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000a", "preview_id": "/Users/alice/ns" }'));
    const { obligation } = await seedDecision(s);
    const ran = await run(s, ["attest", obligation.id], passing(calls));
    expect(ran.env.errors).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(ran.env.actions.map((a) => a.why.template)).toContain("obligation_code_scan_incomplete");
    expect(ran.exit).toBe(4);
    expect(ran.raw).not.toContain("/Users/alice");
  });

  it("a D1 migrations_dir that spells a home path only on its way into the repository is read: the line, which shows no path, is listed in full", async () => {
    await config(beforeVars('"d1_databases": [{ "binding": "DB", "database_id": "00000000-0000-4000-8000-0000000000d1", "migrations_dir": "./Users/alice/../../migrations", "remote": true }],'));
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toContain("d1 DB (default): 00000000-0000-4000-8000-0000000000d1");
    expect(env.errors).not.toContainEqual(expect.objectContaining({ path: "wrangler.jsonc#d1_databases", got: "not_shown_in_full" }));
    expect(JSON.stringify(env)).not.toContain("/Users/alice");
  });

  // An environment whose name holds a home path is not read (decision 21): attest refuses as for a computed `env`,
  // before it lists any entry, and asks for names without a home path.
  it.each([
    ["/Users/example/staging", '"/Users/example/staging"'],
    ["/root", '"/root"'],
  ])("an environment named %s is not read: attest refuses for env, and nothing prints the name", async (name, key) => {
    await config(beforeVars(`"env": { ${key}: { "kv_namespaces": [{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000b", "remote": true }], "example_future_bindings": [{ "binding": "FUTURE" }] } },`));
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.errors).toEqual([
      expect.objectContaining({
        code: "E_REMOTE_BINDING",
        path: "wrangler.jsonc#env",
        got: "config_unresolved",
        fix: expect.objectContaining({ why: { template: "attest_config_dynamic", params: { keys: "env" } }, done_when: expect.stringMatching(/hold no home-directory path/) }),
      }),
    ]);
    expect(env.untrusted).toEqual([]);
    expect(JSON.stringify(env)).not.toContain(name);
    expect(await text(["attest", obligation.id])).not.toContain(name);
  });

  it("a KV id with a home path split by a hidden character is not read: its line shows no id, and its entry is flagged", async () => {
    // A zero-width space splits the path in the config; output removes it, which would join the path again.
    await config((t) => t.replace(KV_A, '{ "binding": "BOOKINGS", "id": "/U\\u200bsers/alice/ns", "remote": true }'));
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.untrusted.map((u) => u.text)).toEqual(["kv BOOKINGS (default): unknown id"]);
    expect(env.errors).toContainEqual(expect.objectContaining({ path: "wrangler.jsonc#kv_namespaces", got: "not_shown_in_full" }));
    expect(JSON.stringify(env)).not.toContain("/Users/alice");
  });

  it("a binding under a named environment called default gets its env.default. path", async () => {
    await config(beforeVars('"env": { "default": { "kv_namespaces": [{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000b", "remote": true }] } },'));
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id);
    expect(env.errors).toContainEqual(expect.objectContaining({ code: "E_REMOTE_BINDING", got: "BOOKINGS", path: "wrangler.jsonc#env.default.kv_namespaces" }));
  });

  it("text output prints each untrusted[] line as it is: a pattern never reads across two lines", async () => {
    // The normalizer puts R2 before services: the bucket line ends in "bearer" and the service line follows it.
    await config(beforeVars('"r2_buckets": [{ "binding": "ARCHIVE", "bucket_name": "example-bearer", "remote": true }],\n  "services": [{ "binding": "AUTH", "service": "example-auth" }],'));
    const { obligation } = await seedDecision(s);
    const out = await text(["attest", obligation.id]);
    expect(out).toContain("\nuntrusted [config wrangler.jsonc] r2 ARCHIVE (default): example-bearer\nuntrusted [config wrangler.jsonc] service AUTH (default): example-auth\n");
  });

  it("explain-code says a binding named like a token can be allowed only with the Action's token", () => {
    expect(EXPLANATIONS.E_REMOTE_BINDING.en.fix).toContain("A binding whose name has the token's form (sha256: and 64 hex digits) can be allowed only with the Action's token.");
    expect(EXPLANATIONS.E_REMOTE_BINDING.ja.fix).toContain("sha256:");
  });

  it("the refusal's Action carries no binding name in why or do: counts and a token only", async () => {
    await config(remote, named("ZQ41BOOKINGS"), beforeVars('"services": [{ "binding": "ZQ41AUTH", "service": "zq41-auth" }],'));
    const { obligation } = await seedDecision(s, { obligation: { level: 2 } });
    const { fix, argv } = await refused(obligation.id);
    expect(JSON.stringify({ why: fix.why, do: fix.do })).not.toMatch(/ZQ41/i);
    // Every entry the token covers (the level-2 obligation included), how many of them may be remote, and the level.
    expect(fix.why).toEqual({ template: "attest_remote_binding", params: { count: 3, remote_unknown: 1, level: 2 } });
    expect(argv).toEqual(["attest", obligation.id, "--allow-remote", expect.stringMatching(TOKEN)]);
  });

  it.each([
    ["one remote binding", [remote], { template: "attest_remote_binding", params: { count: 1 } }],
    ["one binding that may be remote", [beforeVars('"services": [{ "binding": "AUTH", "service": "example-auth" }],')], { template: "attest_remote_unknown", params: { count: 1, remote_unknown: 1 } }],
  ])("the Action's why gives counts only: %s", async (_, edits, why) => {
    await config(...edits);
    const { obligation } = await seedDecision(s);
    expect((await refused(obligation.id)).fix.why).toEqual(why);
  });

  it("attest_code_changed carries the refusal's token, not the names a person allowed", async () => {
    await config(remote, named("ZQ41BOOKINGS"));
    const { obligation } = await seedDecision(s);
    const { argv } = await refused(obligation.id);
    // The scanned code changes while the test runs, so attest asks for a run on code that holds still.
    const editing: ExecFn = async (file, args, opts) => {
      await appendFile(join(s.repo, "src/index.ts"), "\n// edited while the test ran\n");
      return passing()(file, args, opts);
    };
    const { exit, env } = await run(s, ["attest", obligation.id, "--allow-remote", "ZQ41BOOKINGS"], editing);
    expect(exit).toBe(3);
    const again = env.errors[0]!.fix!;
    expect(again.why.template).toBe("attest_code_changed");
    expect(JSON.stringify({ why: again.why, do: again.do })).not.toMatch(/ZQ41/i);
    expect(again.do.argv).toEqual(["flareplan", ...argv]);
  });

  it("untrusted[] lists every entry the token covers, also one a name already allowed", async () => {
    await config(remote, beforeVars('"ai": { "binding": "AI" },'));
    const { obligation } = await seedDecision(s);
    const { env } = await refused(obligation.id, "BOOKINGS");
    // AI is an `other` kind, whose resource the model does not keep: its line never shows the whole target.
    expect(env.errors.map((e) => e.got)).toEqual(["AI", "not_shown_in_full"]);
    expect(env.untrusted.map((u) => u.text).sort()).toEqual(["kv BOOKINGS (default): 0000000000000000000000000000000a", "other AI (default): ai"]);
  });

  it("names a person types still pass; an item of the token's form is never read as a name", async () => {
    await config(remote);
    const { obligation } = await seedDecision(s);
    expect((await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], passing())).exit).toBe(0);

    // A binding whose name has the token's form: passing that name is a token that does not match.
    const shaped = `sha256:${"0123456789abcdef".repeat(4)}`;
    await config(remote, named(shaped));
    const { env } = await refused(obligation.id, shaped);
    expect(env.errors[0]).toMatchObject({ code: "E_REMOTE_BINDING", got: "token_changed" });
  });

  it("a token that does not match refuses, even next to names that cover the run", async () => {
    await config(remote);
    const { obligation } = await seedDecision(s);
    const { argv } = await refused(obligation.id);
    await config(remote, named("ARCHIVE"));
    const stale = argv.at(-1)!;
    const { env } = await refused(obligation.id, `ARCHIVE,${stale}`);
    expect(env.errors.map((e) => e.got)).toEqual(["token_changed"]);
  });

  it("a token for a run that reaches nothing it needs refuses with token_changed; names there allow nothing and refuse nothing", async () => {
    // No binding is remote and the obligation is level 1: the token was for something else, so attest says so (review of
    // PR #24, CR2), and its Action runs the test without --allow-remote.
    const { obligation } = await seedDecision(s);
    const { exit, env } = await run(s, ["attest", obligation.id, "--allow-remote", `sha256:${"0".repeat(64)}`], passing(calls));
    expect(exit).toBe(2);
    expect(calls).toHaveLength(0);
    expect(env.errors.map((e) => [e.got, e.fix?.do.argv])).toEqual([["token_changed", ["flareplan", "attest", obligation.id]]]);
    // Names track no change: given with nothing to allow, they are not asked about.
    expect((await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], passing(calls))).exit).toBe(0);
    expect(calls).toHaveLength(2);
  });

  it("the binding names a run record shows are listed in untrusted[], in attest's summary and in explain", async () => {
    await config(remote, named("ZQ41BOOKINGS"));
    const { decision, obligation } = await seedDecision(s);
    const { argv } = await refused(obligation.id);
    const ran = await run(s, argv, passing());
    expect(ran.exit).toBe(0);
    expect(ran.env.summary).toContain("allowed by --allow-remote (reached: ZQ41BOOKINGS)");
    expect(ran.env.untrusted).toContainEqual(expect.objectContaining({ provenance: "observed", text: "ZQ41BOOKINGS" }));
    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.results[0]).toMatchObject({ obligations: [{ last_run: { remote_allowed: ["ZQ41BOOKINGS"] } }] });
    expect(explained.env.untrusted).toContainEqual(expect.objectContaining({ provenance: "observed", text: "ZQ41BOOKINGS" }));
  });

  it("obligation waive lists the binding names the obligation's run record shows in untrusted[]", async () => {
    await config(remote, named("ZQ41BOOKINGS"));
    const { obligation } = await seedDecision(s);
    const { argv } = await refused(obligation.id);
    expect((await run(s, argv, passing())).exit).toBe(0);
    const waived = await withTty(true, () => run(s, ["obligation", "waive", obligation.id, "--reason", "covered by the staging soak test"]));
    expect(waived.exit).toBe(0);
    expect(waived.env.results[0]).toMatchObject({ obligation: { status: "waived", last_run: { remote_allowed: ["ZQ41BOOKINGS"] } } });
    expect(waived.env.untrusted).toContainEqual(expect.objectContaining({ provenance: "observed", text: "ZQ41BOOKINGS" }));
  });

  it("a run record name that holds a home path shows as <binding> in explain and obligation waive, never listed", async () => {
    await config(remote);
    const { decision, obligation } = await seedDecision(s);
    expect((await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], passing())).exit).toBe(0);
    // A record written through the ledger, as a person's edit with a matching revision would be.
    const ledger = await openLedger(await s.root());
    const d = (await ledger.read("Decision", decision.id))!;
    const o = d.obligations[0]!;
    const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
    const edited = { ...o, last_run: { ...o.last_run!, remote_allowed: ["/Users/alice/x"] } };
    await ledger.write("Decision", { ...content, obligations: [edited] }, { expectRevision: revision, actor: "agent", now: NOW });
    const explained = await run(s, ["explain", decision.id]);
    expect(explained.env.results[0]).toMatchObject({ obligations: [{ last_run: { remote_allowed: ["<binding>"] } }] });
    expect(explained.raw).not.toContain("/Users/alice");
    const waived = await withTty(true, () => run(s, ["obligation", "waive", obligation.id, "--reason", "covered by the staging soak test"]));
    expect(waived.exit).toBe(0);
    expect(waived.env.results[0]).toMatchObject({ obligation: { last_run: { remote_allowed: ["<binding>"] } } });
    expect(waived.raw).not.toContain("/Users/alice");
    // The stored record keeps the name.
    expect((await ledger.read("Decision", decision.id))!.obligations[0]!.last_run!.remote_allowed).toEqual(["/Users/alice/x"]);
  });

  it("a long name in a run record is redacted before it is clipped, so no part of a secret shows", async () => {
    await config(remote);
    const { decision, obligation } = await seedDecision(s);
    expect((await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], passing())).exit).toBe(0);
    // A hand-edited record: a 40-character token straddles the 300 characters an untrusted[] entry shows. It is built at
    // run time from a digest, so no literal in the tree looks like a secret, and FlarePlan's redaction treats it as one.
    const secret = createHash("sha256").update("flareplan allow-remote redaction test").digest("base64url").slice(0, 40);
    expect(secret).toHaveLength(40);
    expect(redactOutput(`x ${secret}`, { accountIds: [] })).toBe("x <redacted>");
    const ledger = await openLedger(await s.root());
    const d = (await ledger.read("Decision", decision.id))!;
    const o = d.obligations[0]!;
    const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
    const edited = { ...o, last_run: { ...o.last_run!, remote_allowed: [`${"x".repeat(280)} ${secret}`] } };
    await ledger.write("Decision", { ...content, obligations: [edited] }, { expectRevision: revision, actor: "agent", now: NOW });
    const { raw } = await run(s, ["explain", decision.id]);
    expect(raw).not.toContain(secret.slice(0, 19));
  });

  // The pre-merge review of PR #24.
  describe("review of PR #24", () => {
    it("C2: a not_shown_in_full item gives its instruction first, in one shown line", async () => {
      await config(beforeVars('"vectorize": [{ "binding": "VEC", "index_name": "example-index", "remote": true }],'));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      const item = env.errors.find((e) => e.got === "not_shown_in_full")!;
      expect(item.expected).toMatch(/^read this entry in the config before the user says yes/);
      expect(item.expected!.length).toBeLessThanOrEqual(300);
    });

    it("C5: an error's path is redacted before it is cut, so no part of a secret-shaped key shows", async () => {
      // Built at run time from a digest: 40 characters of mixed case, as a token is, after 290 that output keeps.
      const key = createHash("sha256").update("flareplan attest path redaction").digest("base64url").slice(0, 40);
      expect(redactOutput(`x ${key}`, { accountIds: [] })).toBe("x <redacted>");
      await config(beforeVars(`"env": { "${"e".repeat(270)}": { "${key}": true } },`));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      expect(env.errors.map((e) => e.path)).toContainEqual(expect.stringContaining("e".repeat(270)));
      expect(JSON.stringify(env)).not.toContain(key.slice(0, 8));
      expect(await text(["attest", obligation.id])).not.toContain(key.slice(0, 8));
    });

    it("C6: a line output cannot show in full lists the names its errors show on their own", async () => {
      const envName = `staging-${"s".repeat(228)}-tail-of-the-name`;
      const binding = `B${"X".repeat(59)}`;
      await config(beforeVars(`"env": { "${envName}": { "kv_namespaces": [{ "binding": "${binding}", "id": "0000000000000000000000000000000b", "remote": true }] } },`));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      // Control: the line is longer than an entry shows, and an error's path shows the whole environment name.
      expect(`kv ${binding} (${envName}): 0000000000000000000000000000000b`.length).toBeGreaterThan(300);
      expect(env.errors.map((e) => e.path)).toContainEqual(expect.stringContaining(envName));
      // Each listed whole, as the errors show it: the binding's name (in got) and the key path (in path).
      expect(env.untrusted.map((u) => u.text)).toEqual(expect.arrayContaining([binding, `env.${envName}.kv_namespaces`]));
    });

    it("C7: a named environment called default is labeled apart from the top level", async () => {
      await config(remote, beforeVars('"env": { "default": { "kv_namespaces": [{ "binding": "BOOKINGS", "id": "0000000000000000000000000000000b", "remote": true }] } },'));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      expect(env.untrusted.map((u) => u.text)).toEqual(
        expect.arrayContaining(["kv BOOKINGS (default): 0000000000000000000000000000000a", "kv BOOKINGS (env default): 0000000000000000000000000000000b"]),
      );
    });

    it("C9: explain lists a binding name two obligations' run records share once", async () => {
      await config(remote);
      const { decision, obligation } = await seedDecision(s);
      expect((await run(s, ["attest", obligation.id, "--allow-remote", "BOOKINGS"], passing())).exit).toBe(0);
      // A second obligation whose run record allowed the same name (a hand-edited record).
      const ledger = await openLedger(await s.root());
      const d = (await ledger.read("Decision", decision.id))!;
      const o = d.obligations[0]!;
      const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
      const twin = { ...o, id: `${o.id.slice(0, -1)}${o.id.endsWith("0") ? "1" : "0"}` };
      await ledger.write("Decision", { ...content, obligations: [o, twin] }, { expectRevision: revision, actor: "agent", now: NOW });
      const { env } = await run(s, ["explain", decision.id]);
      expect(env.untrusted.filter((u) => u.text === "BOOKINGS")).toHaveLength(1);
    });

    it("C10, U2: explain-code says what each E_REMOTE_BINDING refusal needs", () => {
      const { en, ja } = EXPLANATIONS.E_REMOTE_BINDING;
      expect(en.fix).toContain("got config_unresolved: resolve the config first");
      expect(en.fix).toContain("got --remote: no token is issued, because the config names no binding it would reach; remove --remote as above.");
      expect(en.fix).toContain("a refusal that lists bindings, a key that FlarePlan's copy of Wrangler's config schema does not know, or a level-2 or level-3 obligation");
      // A local run removes --remote; an intended remote run changes nothing, since the token covers the arguments.
      expect(en.fix).toContain("To run the test locally, remove --remote (or --remote=...) from whichever source supplies it: the registered test's arguments or the configured runner command.");
      // reachOfRun reads every environment. reachOf lists REMOTE_BY_DEFAULT bindings and service bindings (whose flag
      // the normalizer does not keep) whatever they set, unknown keys while the config has them, and the level entry.
      expect(en.fix).toContain("in every environment of the config, not only the test's");
      expect(en.fix).toContain("These stay listed while the config has them: a Workers AI, Media Transformations or K2 binding, which Wrangler always runs remotely; a service binding, since FlarePlan cannot tell whether Wrangler makes it remote; and a key that FlarePlan's copy of Wrangler's config schema does not know (correct or remove it if it is misspelled or not needed). A run with any of them needs the user's OK, and so does every run of a level-2 or level-3 obligation.");
      // got --remote lists no level entry, so "always listed" would be untrue there.
      expect(en.fix).not.toContain("is always listed");
      expect(en.fix).toContain("name each listed binding, each listed key by its full path, and, for a level-2 or level-3 obligation, its OBL ID");
      expect(en.fix).toContain("binding name or key path");
      expect(en.meaning).toContain("mistyped");
      expect(en.meaning).toContain("local imports");
      // reachToken digests the obligation, its level, the argv, the config and the registered test.
      expect(en.meaning).toContain("the Wrangler config, the registered test or its arguments, the runner command, the obligation's level, or what the test can reach");
      // The obligation is digested too, so another obligation's token gives token_changed.
      expect(en.meaning).toContain("because it was made for another obligation or because what it covers changed after the user allowed it");
      expect(en.fix).not.toContain("expected says why");
      expect(en.fix).not.toContain("for the test's environment");
      expect(en.fix).toContain("change nothing and run the refusal's Action as it is");
      expect(en.fix).toContain("a change to the test's arguments or the runner command changes the token");
      expect(en.fix).not.toContain("Whatever got shows");
      expect(en.fix).toContain("split on commas and trimmed");
      expect(en.fix).toContain("names do not check the config again");
      expect(ja.fix).toContain("config_unresolved");
      expect(ja.fix).toContain("got が --remote のときは、その実行が触れるバインディングを設定が名指していないので、印は出ません。上のとおり --remote を外してください。");
      expect(ja.fix).toContain("FlarePlan が持つ Wrangler の設定スキーマの写しが知らない鍵");
      expect(ja.fix).toContain("テストを手元で動かすなら、--remote（--remote=… も）を、与えている方（登録したテストの引数か、設定した実行器のコマンド）から外してください。");
      expect(ja.fix).toContain("テストの環境だけでなく、設定のすべての環境で直してください");
      expect(ja.fix).toContain("次のものは、設定にある限り並び続けます。Workers AI、Media Transformations、K2 のバインディング（Wrangler はいつも本物を使います）、サービスバインディング（本物を使うかどうかを FlarePlan は見分けられません）、FlarePlan が持つ Wrangler の設定スキーマの写しが知らない鍵（つづりの誤りや要らない鍵なら、直すか外してください）。これらが並ぶ実行と、レベル 2・3 の証明義務のどの実行にも、ユーザーの了承が要ります。");
      expect(ja.fix).toContain("人は代わりに、並んだバインディングの名前、並んだ鍵ならそのパス全体、レベル 2・3 の証明義務ではその OBL の ID を書いて渡せます。");
      expect(ja.meaning).toContain("入力間違い");
      expect(ja.meaning).toContain("Wrangler の設定、登録したテストとその引数、実行器のコマンド、証明義務のレベル、テストが触れうるもの");
      expect(ja.meaning).toContain("--allow-remote の印がこの実行に合いません。別の証明義務の印であるか、ユーザーが了承した後に");
      expect(ja.fix).not.toContain("expected にあり");
      expect(ja.fix).toContain("その --allow-remote の印は、untrusted[] に並ぶものすべてを許し、レベル 2 か 3 の証明義務ではその義務も許します。");
      expect(ja.fix).toContain("何も変えずに、断ったときの Action をそのまま実行してください");
      expect(ja.fix).toContain("テストの引数か実行器のコマンドを変えると、印も変わります");
      expect(ja.fix).not.toContain("got が何であっても");
      expect(ja.fix).toContain("コンマ");
    });

    it("C13, C14: the summaries count error items and print no name-based --allow-remote command", async () => {
      await config(remote);
      const { obligation } = await seedDecision(s);
      const { env, argv } = await refused(obligation.id);
      expect(env.summary).toMatch(new RegExp(`: not run; ${env.errors.length} error item\\(s\\)$`));
      const ran = await run(s, argv, passing(calls));
      expect(ran.exit).toBe(0);
      expect(ran.env.summary).toContain("allowed by --allow-remote (reached: BOOKINGS)");
      expect(ran.env.summary).not.toMatch(/--allow-remote [A-Z]/);
    });

    it("CR2: a token for a run that now reaches nothing needing the OK refuses, and its Action runs without --allow-remote", async () => {
      await config(remote);
      const { obligation } = await seedDecision(s);
      const { argv } = await refused(obligation.id);
      // The only remote binding is made local after the user's OK.
      await config();
      const { exit, env } = await run(s, argv, passing(calls));
      expect(exit).toBe(2);
      expect(calls).toHaveLength(0);
      expect(env.errors).toEqual([
        expect.objectContaining({ code: "E_REMOTE_BINDING", path: "argv", got: "token_changed", expected: expect.stringContaining("without --allow-remote") }),
      ]);
      expect(env.errors[0]!.expected).toContain("attest finds nothing in the Wrangler config that this run reaches and that needs the user's OK");
      expect(env.errors[0]!.expected).toContain("a level-1 test that reaches a real resource without a binding");
      const fix = env.errors[0]!.fix!;
      expect(fix.done_when).toBe("attest ran the test without --allow-remote");
      expect(fix).toMatchObject({ actor: "agent", why: { template: "attest_remote_not_needed" }, do: { argv: ["flareplan", "attest", obligation.id] } });
      expect(env.errors[0]!.expected!.length).toBeLessThanOrEqual(300);
      // Its done_when becomes true: the run without --allow-remote passes the guard.
      expect((await run(s, fix.do.argv.slice(1), passing(calls))).exit).toBe(0);
      expect(calls).toHaveLength(2);
    });
  });

  // The review of bf667f8, the fixes for the review above.
  describe("delta review of PR #24", () => {
    it("C1: an error's path is cleaned as output cleans it before it is cut, so a secret a hidden character splits shows nowhere", async () => {
      // Built at run time from a digest, then split by U+200B, which output strips: joined again, a pattern redacts it.
      const key = createHash("sha256").update("flareplan attest hidden-character redaction").digest("base64url").slice(0, 40);
      const split = `${key.slice(0, 15)}\u200B${key.slice(15)}`;
      expect(redactOutput(`x ${key}`, { accountIds: [] })).toBe("x <redacted>");
      expect(redactOutput(`x ${split}`, { accountIds: [] })).toBe(`x ${split}`);
      // The key starts at character 290 of its path, so the cut at 300 falls inside it.
      await config(beforeVars(`"env": { "${"e".repeat(270)}": { "${split}": true } },`));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      expect(env.errors.map((e) => e.path)).toContainEqual(expect.stringContaining("e".repeat(270)));
      expect(JSON.stringify(env)).not.toContain(key.slice(0, 8));
      expect(await text(["attest", obligation.id])).not.toContain(key.slice(0, 8));
      // What attest's error paths use: a path longer than 300 characters is redacted whole, as JSON output redacts it, then cut.
      expect(shownErrorPath(`${"p".repeat(290)}/${split}`)).toBe(`${"p".repeat(290)}/<redacted>`.slice(0, 300));
    });

    it("C2: an unknown key shaped like a JWT shows its signature nowhere", async () => {
      // Built at run time: two JSON parts and a digest, joined by dots. The key's last dot-separated part is the signature.
      const part = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const signature = createHash("sha512").update("flareplan attest jwt-shaped key").digest("base64url");
      const jwt = `${part({ alg: "HS512" })}.${part({ sub: "1" })}.${signature}`;
      expect(redactOutput(`x ${jwt}`, { accountIds: [] })).toBe("x <redacted>");
      expect(redactOutput(`x ${signature}`, { accountIds: [] })).toBe(`x ${signature}`);
      await config(beforeVars(`"${jwt}": true,`));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      // Control: attest found the key and refused for it.
      expect(env.errors.map((e) => e.got)).toEqual(expect.arrayContaining(["<binding>", "not_shown_in_full"]));
      const raw = JSON.stringify(env);
      for (const piece of [signature.slice(0, 16), signature.slice(35, 51), signature.slice(-16)]) expect(raw).not.toContain(piece);
      expect(await text(["attest", obligation.id])).not.toContain(signature.slice(0, 16));
    });

    it("C2: an unknown key's path is listed whole, also when it is the key's own last part", () => {
      // No dot, so the key is its own last part; not identifier-shaped, so got shows <binding>, while path shows the key.
      const key = `${"k".repeat(300)} future`;
      const c = normalizeConfig(readJsonc(JSON.stringify({ name: "w", [key]: true })), "wrangler.jsonc", "wrangler-jsonc", loadInheritanceTable(), digestText("x"));
      const refusal = remoteRefusal(model({ config: c }), [], new Set(), "OBL-single-winner-0001");
      expect(refusal?.infos.map((i) => i.got)).toEqual(["<binding>", "not_shown_in_full"]);
      expect(refusal?.untrusted.map((u) => u.text)).toContain(key);
    });

    it("C3: a name whose shown form holds a home path is not listed", async () => {
      // No home path whole; cut to the 300 characters output shows, it ends in "/root", one.
      const key = `${"a".repeat(294)} /rooted`;
      expect(holdsHomePath(key)).toBe(false);
      expect(holdsHomePath(key.slice(0, 300))).toBe(true);
      await config(beforeVars(`"${key}": true,`));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      // Control: attest found the key and refused for it.
      expect(env.errors.map((e) => e.got)).toEqual(expect.arrayContaining(["<binding>", "not_shown_in_full"]));
      expect(env.untrusted.filter((u) => holdsHomePath(u.text))).toEqual([]);
    });

    it("C7: an allowed run's summary is redacted before it is cut", async () => {
      // Built at run time: 40 characters of mixed case, identifier-shaped, so the run record keeps them as they are.
      const tokenName = (seed: string) => `T${createHash("sha512").update(seed).digest("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, 39)}`;
      const names = ["a", "b", "c", "d", "e"].map((x) => tokenName(`flareplan summary ${x}`));
      for (const n of names) expect(redactOutput(`x ${n}`, { accountIds: [] })).toBe("x <redacted>");
      const kv = (n: string, i: number) => `{ "binding": "${n}", "id": "${String(i + 1).padStart(32, "0")}", "remote": true }`;
      await config((t) => t.replace(KV_A, names.map(kv).join(", ")));
      const { obligation } = await seedDecision(s);
      const { argv } = await refused(obligation.id);
      const ran = await run(s, argv, passing(calls));
      expect(ran.exit).toBe(0);
      // Control: in the whole summary, a name crosses character 300 with at least 8 of its characters before it.
      const at = ran.env.summary.indexOf("(reached: ") + "(reached: ".length;
      const full = `${ran.env.summary.slice(0, at)}${names.join(",")})`;
      const crossing = names.find((n) => full.indexOf(n) < 300 && full.indexOf(n) + n.length > 300);
      expect(crossing).toBeDefined();
      expect(300 - full.indexOf(crossing!)).toBeGreaterThanOrEqual(8);
      for (const n of names) expect(ran.env.summary).not.toContain(n.slice(0, 8));
    });
  });

  // Codex's review of bf667f8..4231abf.
  describe("Codex review of the delta fixes", () => {
    const SPLITS = [
      ["a tab", "\t", "staging"],
      ["a line break", "\n", "staging"],
      ["a tab, across character 300", "\t", "e".repeat(270)],
      ["a line break, across character 300", "\n", "e".repeat(270)],
    ] as const;

    /** Refuses a key a separator splits a secret in, in environment `envName`; returns both outputs and the secret. */
    async function splitSecret(separator: string, envName: string) {
      // Built at run time from a digest: 40 characters of mixed case. Split, no pattern matches either part; the JSON
      // printer drops control characters, joining it again.
      const key = createHash("sha256").update("flareplan attest control-character redaction").digest("base64url").slice(0, 40);
      const split = `${key.slice(0, 20)}${separator}${key.slice(20)}`;
      expect(redactOutput(`x ${key}`, { accountIds: [] })).toBe("x <redacted>");
      expect(redactOutput(`x ${split}`, { accountIds: [] })).toBe(`x ${split}`);
      await config(beforeVars(`"env": { ${JSON.stringify(envName)}: { ${JSON.stringify(split)}: true } },`));
      const { obligation } = await seedDecision(s);
      const { env } = await refused(obligation.id);
      return { env, printed: await text(["attest", obligation.id]), pieces: [key.slice(0, 8), key.slice(-8)] };
    }

    it.each(SPLITS)("P2: a secret split by %s, in a key an error's path shows, shows in no error", async (_, separator, envName) => {
      const { env, pieces } = await splitSecret(separator, envName);
      // Control: the key reaches an error's path, which is under 300 characters or crosses them inside the key.
      expect(env.errors.map((e) => e.path)).toContainEqual(expect.stringContaining(`env.${envName}.`));
      for (const piece of pieces) expect(JSON.stringify(env.errors)).not.toContain(piece);
    });

    it.each(SPLITS)("P2: a secret split by %s shows in no untrusted[] entry (#28)", async (_, separator, envName) => {
      const { env, pieces } = await splitSecret(separator, envName);
      for (const piece of pieces) expect(JSON.stringify(env.untrusted)).not.toContain(piece);
    });
    it.each(SPLITS)("P2: a secret split by %s shows nowhere in text output (#28)", async (_, separator, envName) => {
      const { printed, pieces } = await splitSecret(separator, envName);
      for (const piece of pieces) expect(printed).not.toContain(piece);
    });

    it.each([
      // "wrangler.jsonc#" and 279 characters and " /rooted": cut to 300 characters, the path ends in "/root".
      ["an unknown key", { [`${"a".repeat(279)} /rooted`]: true }],
      // "wrangler.jsonc#env." and 275 characters and " /rooted", then the binding key: the cut ends in "/root" again.
      ["a binding in a named environment", { env: { [`${"a".repeat(275)} /rooted`]: { kv_namespaces: [{ binding: "KV", id: "0000000000000000000000000000000a", remote: true }] } } }],
    ])("P2: %s whose path output cuts to end in a home path is located by the config file alone", (_, entries) => {
      const c = normalizeConfig(readJsonc(JSON.stringify({ name: "w", ...entries })), "wrangler.jsonc", "wrangler-jsonc", loadInheritanceTable(), digestText("x"));
      const refusal = remoteRefusal(model({ config: c }), [], new Set(), "OBL-single-winner-0001");
      // Control: the whole path holds no home path; the form output shows of it does.
      const whole = `wrangler.jsonc#${c.unknown_keys[0]?.path ?? `env.${Object.keys((entries as { env: object }).env)[0]}.kv_namespaces`}`;
      expect(holdsHomePath(whole)).toBe(false);
      expect(holdsHomePath(shownErrorPath(whole))).toBe(true);
      expect(refusal?.infos.map((i) => i.path)).toEqual(["wrangler.jsonc", "wrangler.jsonc"]);
    });
  });
});

// Decision 21 reads each config string alone. attest joins strings into a line and a key into a path, and checks what
// it joined: with a home directory that holds a dot, two strings read apart can spell it once joined.
describe("audit: attest checks the text it joins for a home path", () => {
  const HOME_DIR = "/srv/a.b";
  const table = loadInheritanceTable();
  const config = (cfg: object) => normalizeConfig(readJsonc(JSON.stringify(cfg)), "wrangler.jsonc", "wrangler-jsonc", table, digestText("x"));
  afterEach(() => setHome(null));

  it("a line whose script and class join into the home directory is left out of untrusted[], and its entry flagged", () => {
    setHome(HOME_DIR);
    const c = config({ name: "w", env: { staging: { durable_objects: { bindings: [{ name: "COUNTER", class_name: "b", script_name: "/srv/a" }] } } } });
    expect(c.environments[1]!.bindings).toEqual([{ type: "durable_object", name: "COUNTER", class_name: "b", script_name: "/srv/a" }]);
    const refusal = remoteRefusal(model({ config: c }), ["--remote"], new Set(), "OBL-single-winner-0001");
    const path = "wrangler.jsonc#env.staging.durable_objects.bindings";
    expect(refusal?.infos.map((i) => [i.path, i.got])).toEqual([[path, "COUNTER"], [path, "not_shown_in_full"]]);
    // What its errors still show, the binding's name and the key path, is listed on its own (decision 16), each whole.
    expect(refusal?.untrusted.map((u) => u.text)).toEqual(["COUNTER", "env.staging.durable_objects.bindings"]);
    expect(JSON.stringify({ infos: refusal?.infos, untrusted: refusal?.untrusted })).not.toContain(HOME_DIR);
  });

  it("a key whose dot-joined path spells the home directory is located by the file alone", () => {
    setHome(HOME_DIR);
    const c = config({ name: "w", env: { "/srv/a": { b: true } } });
    expect(c.unknown_keys.map((k) => k.path)).toEqual([`env.${HOME_DIR}`]);
    const refusal = remoteRefusal(model({ config: c }), [], new Set(), "OBL-single-winner-0001");
    expect(refusal?.infos.map((i) => [i.path, i.got])).toEqual([["wrangler.jsonc", "<binding>"], ["wrangler.jsonc", "not_shown_in_full"]]);
    // Do not expose a suffix of the withheld name. A fresh Action still authorizes the complete set.
    expect(refusal?.untrusted).toEqual([]);
    const token = refusal!.infos[0]!.fix!.do.argv.at(-1)!;
    expect(remoteRefusal(model({ config: c }), [], new Set([token]), "OBL-single-winner-0001")).toBeNull();
    expect(JSON.stringify({ infos: refusal?.infos, untrusted: refusal?.untrusted })).not.toContain(HOME_DIR);
  });

  it("a line whose shown form ends in a home path is not listed whole; what its errors show is (CodeRabbit on PR #24)", () => {
    // "unknown key ", 282 characters and " /rooted": no home path whole; cut to the 300 characters an entry shows, it ends
    // in "/root", one.
    const key = `${"a".repeat(282)} /rooted`;
    const line = `unknown key ${key}`;
    expect(holdsHomePath(line)).toBe(false);
    expect(holdsHomePath(shownText(line))).toBe(true);
    const refusal = remoteRefusal(model({ config: config({ name: "w", [key]: true }) }), [], new Set(), "OBL-single-winner-0001");
    // The key's path, which its error's path shows, is listed whole (290 characters: output shows it all).
    expect(refusal?.untrusted.map((u) => u.text)).toEqual([key]);
  });

  // Review of PR #24, C4: a binding's path joins an environment's name and the binding key, as an unknown key's does.
  describe("with a home directory that ends in .kv_namespaces", () => {
    const HOME_KV = "/srv/a.kv_namespaces";

    it("a reached binding's path that spells it is located by the file alone", () => {
      setHome(HOME_KV);
      const c = config({ name: "w", env: { "/srv/a": { kv_namespaces: [{ binding: "KV", id: "0000000000000000000000000000000a", remote: true }] } } });
      expect(c.environments[1]!.name).toBe("/srv/a");
      const refusal = remoteRefusal(model({ config: c }), [], new Set(), "OBL-single-winner-0001");
      expect(refusal?.infos.map((i) => [i.path, i.got])).toEqual([["wrangler.jsonc", "KV"]]);
      expect(JSON.stringify({ infos: refusal?.infos, untrusted: refusal?.untrusted })).not.toContain(HOME_KV);
    });

    it("a hidden key's path that spells it is located by the file alone", () => {
      setHome(HOME_KV);
      // A binding named the home directory is not read, so kv_namespaces hides a binding in that environment.
      const c = config({ name: "w", env: { "/srv/a": { kv_namespaces: [{ binding: HOME_KV, id: "0000000000000000000000000000000a", remote: true }] } } });
      const refusal = remoteRefusal(model({ config: c }), [], new Set(), "OBL-single-winner-0001");
      expect(refusal?.infos.map((i) => [i.path, i.got])).toEqual([["wrangler.jsonc", "config_unresolved"]]);
      expect(JSON.stringify({ infos: refusal?.infos, untrusted: refusal?.untrusted })).not.toContain(HOME_KV);
    });
  });
});
