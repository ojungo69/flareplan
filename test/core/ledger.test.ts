import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digest } from "../../src/core/canonical.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { GENERATED, openLedger, type RecordContent } from "../../src/core/ledger.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { buildEnvelope, printEnvelope } from "../../src/core/output.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { LedgerEvent, SourceFact } from "../../src/core/schema/records.ts";

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/SourceFact.json", import.meta.url)), "utf8"));
const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = fixture;
const fact = (extra: Partial<RecordContent<"SourceFact">> = {}): RecordContent<"SourceFact"> => ({ ...content, ...extra });
const NOW = "2026-12-06T06:00:00.000Z";
const LATER = "2026-12-06T06:01:00.000Z";

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (e) {
    return e instanceof FlareplanError ? e.code : `not a FlareplanError: ${String(e)}`;
  }
  return undefined;
}

let base: string;
let root: StateRoot;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-ledger-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  await mkdir(join(base, "repo"));
  root = await resolveStateRoot({ repo: join(base, "repo") });
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

describe("ledger write and read", () => {
  it("round-trips a record and fills the envelope", async () => {
    const ledger = await openLedger(root);
    const written = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    expect(written).toMatchObject({ kind: "SourceFact", schema_version: 1, parent_revision: null, updated_at: NOW, updated_by: "flareplan" });
    const { revision, ...rest } = written;
    expect(revision).toBe(digest(rest));
    expect(await ledger.read("SourceFact", "SF-kv-no-atomic")).toEqual(written);
    expect(SourceFact.safeParse(written).success).toBe(true);
  });

  it("hashes what it stores when content carries keys the schema does not know", async () => {
    const ledger = await openLedger(root);
    // e.g. a research fact spread in with its `notes`; zod strips the key, so the revision must not cover it.
    const extra = { ...fact(), notes: "not part of SourceFact" } as RecordContent<"SourceFact">;
    const written = await ledger.write("SourceFact", extra, { expectRevision: null, actor: "flareplan", now: NOW });
    expect(written).not.toHaveProperty("notes");
    const { revision, ...rest } = written;
    expect(revision).toBe(digest(rest));
    expect(await ledger.read("SourceFact", "SF-kv-no-atomic")).toEqual(written);
    expect(await ledger.verify()).toEqual([]);
  });

  it("writes the GENERATED marker on line 1 and keeps it out of the record", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const text = await readFile(join(root.ledger, "facts", "SF-kv-no-atomic.json"), "utf8");
    expect(text.split("\n")[0]).toContain(`"_generated": ${JSON.stringify(GENERATED)}`);
    expect(JSON.parse(text)._generated).toBe(GENERATED);
    expect(await ledger.read("SourceFact", "SF-kv-no-atomic")).not.toHaveProperty("_generated");
  });

  it("returns null for a missing record and rejects a malformed ID", async () => {
    const ledger = await openLedger(root);
    expect(await ledger.read("Decision", "DEC-none-0000")).toBeNull();
    expect(await codeOf(ledger.read("Decision", "DEC-../x"))).toBe("E_BAD_ID");
    expect(await codeOf(ledger.read("Decision", "SF-kv-no-atomic"))).toBe("E_BAD_ID");
  });

  it("chains revisions and ignores envelope fields passed in content", async () => {
    const ledger = await openLedger(root);
    const first = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    // Spreading a stored record back in is the natural update pattern; its old revision must not leak into the hash.
    const second = await ledger.write("SourceFact", { ...first, needs_review: true }, { expectRevision: first.revision, actor: "agent", now: LATER });
    expect(second.parent_revision).toBe(first.revision);
    expect(second.updated_by).toBe("agent");
    expect(await ledger.verify()).toEqual([]);
  });

  it("lists records sorted by ID", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact({ id: "SF-z-fact" }), { expectRevision: null, actor: "flareplan", now: NOW });
    await ledger.write("SourceFact", fact({ id: "SF-a-fact" }), { expectRevision: null, actor: "flareplan", now: NOW });
    expect((await ledger.list("SourceFact")).map((r) => r.id)).toEqual(["SF-a-fact", "SF-z-fact"]);
    expect(await ledger.list("Decision")).toEqual([]);
  });

  it("rejects a mismatched record by ID without treating its file as available for a new write", async () => {
    const ledger = await openLedger(root);
    const written = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const file = join(root.ledger, "facts", `${written.id}.json`);
    await writeFile(file, JSON.stringify({ ...written, id: "SF-edited-id" }));
    await expect(ledger.list("SourceFact")).rejects.toMatchObject({ info: { got: "bad_id" } });
    await expect(ledger.read("SourceFact", written.id)).rejects.toMatchObject({ info: { got: "bad_id" } });
    await expect(ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW })).rejects.toMatchObject({ info: { got: "bad_id" } });
    expect(JSON.parse(await readFile(file, "utf8")).id).toBe("SF-edited-id");
    expect(await ledger.verify()).toEqual([{ id: written.id, file: `ledger/facts/${written.id}.json`, problem: "bad_id" }]);
  });
});

describe("revision conflicts", () => {
  it("rejects a stale expectRevision and reports the current revision", async () => {
    const ledger = await openLedger(root);
    const first = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const second = await ledger.write("SourceFact", fact({ needs_review: true }), { expectRevision: first.revision, actor: "flareplan", now: LATER });
    const err = await ledger.write("SourceFact", fact(), { expectRevision: first.revision, actor: "agent", now: LATER }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlareplanError);
    expect((err as FlareplanError).info).toMatchObject({ code: "E_REVISION_CONFLICT", got: second.revision, expected: first.revision });
  });

  it("rejects creating over an existing record and updating a missing one", async () => {
    const ledger = await openLedger(root);
    const first = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    expect(await codeOf(ledger.write("SourceFact", fact(), { expectRevision: null, actor: "agent", now: LATER }))).toBe("E_REVISION_CONFLICT");
    expect(await codeOf(ledger.write("SourceFact", fact({ id: "SF-other" }), { expectRevision: first.revision, actor: "agent", now: LATER }))).toBe(
      "E_REVISION_CONFLICT",
    );
  });

  it("concurrent writes: one conflict", async () => {
    const ledger = await openLedger(root);
    const base = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const results = await Promise.allSettled([
      ledger.write("SourceFact", fact({ claim: "first writer" }), { expectRevision: base.revision, actor: "agent", now: LATER }),
      ledger.write("SourceFact", fact({ claim: "second writer" }), { expectRevision: base.revision, actor: "agent", now: LATER }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0]!.reason as FlareplanError).code).toBe("E_REVISION_CONFLICT");
    expect(await readdir(root.ledger)).not.toContain(".lock");
  });

  it("refuses a write that rejects its schema", async () => {
    const ledger = await openLedger(root);
    expect(await codeOf(ledger.write("SourceFact", fact({ quote: "x".repeat(601) }), { expectRevision: null, actor: "agent", now: NOW }))).toBe("E_VALIDATION");
    expect(await ledger.read("SourceFact", "SF-kv-no-atomic")).toBeNull();
  });
});

describe("lock", () => {
  it("stale lock takeover", async () => {
    await mkdir(root.ledger, { recursive: true });
    await writeFile(join(root.ledger, ".lock"), JSON.stringify({ pid: 999999, at: "2026-01-01T00:00:00.000Z" }));
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    expect(await readdir(root.ledger)).not.toContain(".lock");
  });

  it("takes over a lock whose process is dead even if recent", async () => {
    await mkdir(root.ledger, { recursive: true });
    await writeFile(join(root.ledger, ".lock"), JSON.stringify({ pid: 999999, at: new Date().toISOString() }));
    const ledger = await openLedger(root, { lockWaitMs: 200 });
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
  });

  it("never takes a lock over by age while its owner is alive", async () => {
    await mkdir(root.ledger, { recursive: true });
    const held = JSON.stringify({ pid: process.pid, at: "2026-01-01T00:00:00.000Z" });
    await writeFile(join(root.ledger, ".lock"), held);
    const ledger = await openLedger(root, { lockWaitMs: 200 });
    expect(await codeOf(ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW }))).toBe("E_LOCKED");
    expect(await readFile(join(root.ledger, ".lock"), "utf8")).toBe(held);
  });

  it("takes over a lock with no pid once it is older than 60 s", async () => {
    await mkdir(root.ledger, { recursive: true });
    await writeFile(join(root.ledger, ".lock"), JSON.stringify({ at: "2026-01-01T00:00:00.000Z" }));
    const ledger = await openLedger(root, { lockWaitMs: 200 });
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
  });

  it("gives up with E_LOCKED while a live process holds a fresh lock", async () => {
    await mkdir(root.ledger, { recursive: true });
    const held = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
    await writeFile(join(root.ledger, ".lock"), held);
    const ledger = await openLedger(root, { lockWaitMs: 200 });
    expect(await codeOf(ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW }))).toBe("E_LOCKED");
    expect(await readFile(join(root.ledger, ".lock"), "utf8")).toBe(held);
  });

  it.each([
    ["default ledger", false, "ledger/.lock", "ledger/.lock", "ledger/.lock", "state root"],
    ["ledger under the home", true, "custom-state-directory/ledger/.lock", "ledger/.lock", "ledger/.lock", "state root"],
    ["private requirement lock", true, "state/example/requirements/.edit.lock", "requirements/.edit.lock", "state/example/requirements/.edit.lock", "FLAREPLAN_HOME"],
  ])("gives a conditional recovery action for the %s", async (_name, inHome, file, label, rel, scope) => {
    const lock = join(inHome ? root.home : root.root, file);
    await mkdir(dirname(lock), { recursive: true });
    const held = JSON.stringify({ pid: process.pid, at: NOW, extra: "field-that-should-not-be-printed" });
    await writeFile(lock, held);
    const err = await acquireLock(lock, 0, label).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlareplanError);
    const { info } = err as FlareplanError;
    expect(info).toMatchObject({ code: "E_LOCKED", path: rel, fix: { kind: "resolve_conflict", actor: "user", why: { params: { pid: process.pid, since: NOW } } } });
    const { envelope, exitCode } = buildEnvelope("review", { results: [], actions: [], errors: [info], summary: "E_LOCKED" });
    expect(exitCode).toBe(3);
    for (const format of ["text", "json"] as const) {
      const out = printEnvelope(envelope, format);
      expect(out.includes(base)).toBe(false);
      expect(out.includes("custom-state-directory")).toBe(false);
      expect(out.includes("field-that-should-not-be-printed")).toBe(false);
      expect(out).toContain(rel);
      expect(out).toContain(scope);
      expect(out).toContain(String(process.pid));
      expect(out).toContain(NOW);
      expect(out).toMatch(/if no FlarePlan process .*delete/i);
    }
    expect(await readFile(lock, "utf8")).toBe(held);
  });
});

describe("events", () => {
  it("rejects an oversized event before publishing its record", async () => {
    const ledger = await openLedger(root);
    const now = `2026-12-06T06:00:00.${"0".repeat(64 * 1024)}Z`;
    expect(LedgerEvent.shape.at.safeParse(now).success).toBe(true);
    const rejection = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now }).then(() => null, (e: unknown) => e);
    expect(rejection).toMatchObject({
      code: "E_VALIDATION",
      info: { path: "ledger/events.jsonl", got: "too_large" },
    });
    expect(await ledger.read("SourceFact", "SF-kv-no-atomic")).toBeNull();
    expect(await ledger.events()).toEqual([]);
  });

  it("appends one line per write", async () => {
    const ledger = await openLedger(root);
    const first = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const second = await ledger.write("SourceFact", fact({ needs_review: true }), { expectRevision: first.revision, actor: "agent", now: LATER });
    const lines = (await readFile(join(root.ledger, "events.jsonl"), "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    const events = await ledger.events();
    expect(events.map((e) => LedgerEvent.parse(e))).toEqual([
      { at: NOW, actor: "flareplan", kind: "SourceFact", id: "SF-kv-no-atomic", from: null, to: first.revision },
      { at: LATER, actor: "agent", kind: "SourceFact", id: "SF-kv-no-atomic", from: first.revision, to: second.revision },
    ]);
  });
});

describe("verify", () => {
  it("reports an unsafe record as bad_schema and keeps checking other records", async () => {
    const ledger = await openLedger(root);
    const facts = join(root.ledger, "facts");
    await mkdir(facts, { recursive: true });
    await symlink("SF-z-broken.json", join(facts, "SF-a-link.json"));
    await writeFile(join(facts, "SF-z-broken.json"), "{ not json");
    expect(await ledger.verify()).toEqual([
      { id: "SF-a-link", file: "ledger/facts/SF-a-link.json", problem: "bad_schema" },
      { id: "SF-z-broken", file: "ledger/facts/SF-z-broken.json", problem: "bad_schema" },
    ]);
  });

  it("R3-21 does not verify a ledger it cannot lock", async () => {
    const ledger = await openLedger(root);
    const written = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    if (process.getuid?.() === 0) return; // Root can still create the lock.
    await chmod(root.ledger, 0o555);
    try {
      await expect(ledger.verify()).rejects.toMatchObject({ code: "E_NOT_WRITABLE", info: { fix: { done_when: expect.stringContaining("can create the lock") } } });
      expect(await readdir(root.ledger)).not.toContain(".lock");
    } finally {
      await chmod(root.ledger, 0o755);
    }
    expect(await ledger.verify()).toEqual([]);
    await writeFile(join(root.ledger, "events.jsonl"), "");
    expect(await ledger.verify()).toEqual([{ id: written.id, file: `ledger/facts/${written.id}.json`, problem: "missing_event" }]);
  });

  it("waits for the writer between publishing a record and appending its event", async () => {
    const ledger = await openLedger(root);
    const written = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const log = join(root.ledger, "events.jsonl");
    const events = await readFile(log, "utf8");
    const release = await acquireLock(join(root.ledger, ".lock"), 100, "ledger/.lock");
    await writeFile(log, "");
    try {
      const verifying = ledger.verify();
      const early = await Promise.race([verifying, new Promise((done) => setTimeout(() => done("waiting"), 100))]);
      expect(early).toBe("waiting");
      await writeFile(log, events);
      await release();
      expect(await verifying).toEqual([]);
    } finally {
      await release();
    }
    expect(await ledger.read("SourceFact", written.id)).toEqual(written);
  });

  it("verifies a matching event beyond 64 MiB of JSONL", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const path = join(root.ledger, "events.jsonl");
    const event = await readFile(path, "utf8");
    const old = JSON.stringify({ ...JSON.parse(event), id: "SF-older", to: digest("old revision") }) + "\n";
    const batch = old.repeat(Math.ceil((1024 * 1024) / Buffer.byteLength(old)));
    await writeFile(path, "");
    for (let i = 0; i < 64; i++) await appendFile(path, batch);
    await appendFile(path, event);
    expect(await ledger.verify()).toEqual([]);
  });

  it("reports a record whose event was never appended as missing_event", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const first = await ledger.read("SourceFact", "SF-kv-no-atomic");
    await ledger.write("SourceFact", fact({ needs_review: true }), { expectRevision: first!.revision, actor: "agent", now: LATER });
    expect(await ledger.verify()).toEqual([]);
    // A write stopped after the record was renamed into place and before its event was appended (a crash): drop the event.
    const events = join(root.ledger, "events.jsonl");
    const lines = (await readFile(events, "utf8")).trimEnd().split("\n");
    await writeFile(events, `${lines.slice(0, -1).join("\n")}\n`);
    expect(await ledger.verify()).toEqual([{ id: "SF-kv-no-atomic", file: "ledger/facts/SF-kv-no-atomic.json", problem: "missing_event" }]);
  });

  it("leaves the record as it was when the events file cannot take the event", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const first = await ledger.read("SourceFact", "SF-kv-no-atomic");
    await chmod(join(root.ledger, "events.jsonl"), 0o444);
    // The events file is opened and checked before the record changes, so the refused write changes nothing.
    await expect(ledger.write("SourceFact", fact({ needs_review: true }), { expectRevision: first!.revision, actor: "agent", now: LATER })).rejects.toThrow();
    await chmod(join(root.ledger, "events.jsonl"), 0o644);
    expect(await ledger.read("SourceFact", "SF-kv-no-atomic")).toEqual(first);
    expect(await ledger.verify()).toEqual([]);
  });

  it("reports a hand-edited record as out_of_band_edit", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const file = join(root.ledger, "facts", "SF-kv-no-atomic.json");
    await writeFile(file, (await readFile(file, "utf8")).replace("all plans", "paid plans only"));
    expect(await ledger.verify()).toEqual([{ id: "SF-kv-no-atomic", file: "ledger/facts/SF-kv-no-atomic.json", problem: "out_of_band_edit" }]);
  });

  it("reports a value the revision hash cannot take as out_of_band_edit, and refuses to write on it, never crashing", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const first = await ledger.read("SourceFact", "SF-kv-no-atomic");
    const file = join(root.ledger, "facts", "SF-kv-no-atomic.json");
    // 1e400 parses as Infinity, which the canonical hash refuses: an added key, so the schema check passes.
    await writeFile(file, (await readFile(file, "utf8")).replace(/^\{/, '{"extra": 1e400,'));
    expect(await ledger.verify()).toEqual([{ id: "SF-kv-no-atomic", file: "ledger/facts/SF-kv-no-atomic.json", problem: "out_of_band_edit" }]);
    await expect(ledger.write("SourceFact", fact({ needs_review: true }), { expectRevision: first!.revision, actor: "agent", now: LATER })).rejects.toMatchObject({
      code: "E_VALIDATION",
      info: { got: "out_of_band_edit" },
    });
  });

  it("reports an added key as out_of_band_edit", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const file = join(root.ledger, "facts", "SF-kv-no-atomic.json");
    const rec = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...rec, note: "added by hand" }));
    expect((await ledger.verify()).map((p) => p.problem)).toEqual(["out_of_band_edit"]);
  });

  it("reports bad schemas and bad IDs, and skips temp files", async () => {
    const ledger = await openLedger(root);
    const written = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const facts = join(root.ledger, "facts");
    await writeFile(join(facts, "SF-broken.json"), "{ not json");
    await writeFile(join(facts, "SF-renamed.json"), JSON.stringify(written));
    await writeFile(join(facts, "notes.txt"), "x");
    await writeFile(join(facts, ".SF-kv-no-atomic.json.123.abcd.tmp"), "partial");
    expect(await ledger.verify()).toEqual([
      { id: "SF-broken", file: "ledger/facts/SF-broken.json", problem: "bad_schema" },
      { id: "SF-renamed", file: "ledger/facts/SF-renamed.json", problem: "bad_id" },
      { id: "notes.txt", file: "ledger/facts/notes.txt", problem: "bad_id" },
    ]);
  });
});

describe("verifyAndLoad", () => {
  const decisionFixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"));
  const { kind: _dk, schema_version: _ds, revision: _dr, parent_revision: _dp, updated_at: _du, updated_by: _db, ...decisionContent } = decisionFixture;
  const impactFixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/ChangeImpact.json", import.meta.url)), "utf8"));
  const { kind: _ik, schema_version: _is, revision: _ir, parent_revision: _ip, updated_at: _iu, updated_by: _ib, ...impactContent } = impactFixture;

  it("returns empty problems and empty records on an uninitialized ledger", async () => {
    const ledger = await openLedger(root);
    expect(await ledger.verifyAndLoad()).toEqual({
      problems: [],
      records: { SourceFact: [], Decision: [], ChangeImpact: [] },
    });
  });

  it("returns identical problems and sorted records as verify() + list() across >16 records and all kinds", async () => {
    const ledger = await openLedger(root);
    // Write 24 facts in reverse order to exercise bounded concurrency (cap 16) and deterministic sorting.
    for (let i = 23; i >= 0; i--) {
      const id = `SF-batch-${String(i).padStart(2, "0")}`;
      await ledger.write("SourceFact", fact({ id }), { expectRevision: null, actor: "flareplan", now: NOW });
    }
    await ledger.write("Decision", { ...decisionContent, id: "DEC-z-second" }, { expectRevision: null, actor: "flareplan", now: NOW });
    await ledger.write("Decision", { ...decisionContent, id: "DEC-a-first" }, { expectRevision: null, actor: "flareplan", now: NOW });
    await ledger.write("ChangeImpact", { ...impactContent, id: "IMP-b-second" }, { expectRevision: null, actor: "flareplan", now: NOW });
    await ledger.write("ChangeImpact", { ...impactContent, id: "IMP-a-first" }, { expectRevision: null, actor: "flareplan", now: NOW });

    const loaded = await ledger.verifyAndLoad();
    expect(loaded.problems).toEqual(await ledger.verify());
    expect(loaded.problems).toEqual([]);
    expect(loaded.records.SourceFact).toEqual(await ledger.list("SourceFact"));
    expect(loaded.records.Decision).toEqual(await ledger.list("Decision"));
    expect(loaded.records.ChangeImpact).toEqual(await ledger.list("ChangeImpact"));
    expect(loaded.records.SourceFact.map((f) => f.id)).toEqual(
      Array.from({ length: 24 }, (_, i) => `SF-batch-${String(i).padStart(2, "0")}`),
    );
    expect(loaded.records.Decision.map((d) => d.id)).toEqual(["DEC-a-first", "DEC-z-second"]);
    expect(loaded.records.ChangeImpact.map((c) => c.id)).toEqual(["IMP-a-first", "IMP-b-second"]);
  });

  it("retains schema-valid out_of_band_edit records while reporting the problem", async () => {
    const ledger = await openLedger(root);
    await ledger.write("SourceFact", fact({ id: "SF-a-edited" }), { expectRevision: null, actor: "flareplan", now: NOW });
    await ledger.write("SourceFact", fact({ id: "SF-b-extra-key" }), { expectRevision: null, actor: "flareplan", now: NOW });
    const editedFile = join(root.ledger, "facts", "SF-a-edited.json");
    await writeFile(editedFile, (await readFile(editedFile, "utf8")).replace("all plans", "paid plans only"));
    const extraFile = join(root.ledger, "facts", "SF-b-extra-key.json");
    await writeFile(extraFile, JSON.stringify({ ...JSON.parse(await readFile(extraFile, "utf8")), extra: "hand-added" }));

    const loaded = await ledger.verifyAndLoad();
    expect(loaded.problems).toEqual(await ledger.verify());
    expect(loaded.problems).toEqual([
      { id: "SF-a-edited", file: "ledger/facts/SF-a-edited.json", problem: "out_of_band_edit" },
      { id: "SF-b-extra-key", file: "ledger/facts/SF-b-extra-key.json", problem: "out_of_band_edit" },
    ]);
    expect(loaded.records.SourceFact).toEqual(await ledger.list("SourceFact"));
  });

  it("reports bad_schema, bad_id, symlink, and missing_event identically to verify() and excludes invalid files from records", async () => {
    const ledger = await openLedger(root);
    const intact = await ledger.write("SourceFact", fact({ id: "SF-a-intact" }), { expectRevision: null, actor: "flareplan", now: NOW });
    const missingEvt = await ledger.write("SourceFact", fact({ id: "SF-m-missing-evt" }), { expectRevision: null, actor: "flareplan", now: NOW });
    // Drop the last event line so SF-m-missing-evt has missing_event.
    const eventsPath = join(root.ledger, "events.jsonl");
    const lines = (await readFile(eventsPath, "utf8")).trimEnd().split("\n");
    await writeFile(eventsPath, `${lines.slice(0, -1).join("\n")}\n`);

    const factsDir = join(root.ledger, "facts");
    await writeFile(join(factsDir, "SF-b-broken.json"), "{ not json");
    await writeFile(join(factsDir, "SF-c-renamed.json"), JSON.stringify(intact));
    await symlink("SF-a-intact.json", join(factsDir, "SF-d-link.json"));
    await writeFile(join(factsDir, "notes.txt"), "stray");

    const loaded = await ledger.verifyAndLoad();
    expect(loaded.problems).toEqual(await ledger.verify());
    expect(loaded.problems).toEqual([
      { id: "SF-b-broken", file: "ledger/facts/SF-b-broken.json", problem: "bad_schema" },
      { id: "SF-c-renamed", file: "ledger/facts/SF-c-renamed.json", problem: "bad_id" },
      { id: "SF-d-link", file: "ledger/facts/SF-d-link.json", problem: "bad_schema" },
      { id: "notes.txt", file: "ledger/facts/notes.txt", problem: "bad_id" },
      { id: "SF-m-missing-evt", file: "ledger/facts/SF-m-missing-evt.json", problem: "missing_event" },
    ]);
    expect(loaded.records.SourceFact).toEqual([intact, missingEvt]);
  });
});

describe("confinement", () => {
  it("refuses to write through a symlinked ledger directory", async () => {
    const outside = join(base, "outside");
    await mkdir(outside);
    await mkdir(root.ledger, { recursive: true });
    await symlink(outside, join(root.ledger, "facts"));
    const ledger = await openLedger(root);
    expect(await codeOf(ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW }))).toBe("E_SYMLINK");
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("corrupt records", () => {
  it("names the file when a stored record fails its schema", async () => {
    const ledger = await openLedger(root);
    await mkdir(join(root.ledger, "facts"), { recursive: true });
    await writeFile(join(root.ledger, "facts", "SF-kv-no-atomic.json"), JSON.stringify({ kind: "SourceFact" }));
    const err = await ledger.read("SourceFact", "SF-kv-no-atomic").catch((e: unknown) => e);
    expect((err as FlareplanError).info).toMatchObject({ code: "E_VALIDATION", path: "ledger/facts/SF-kv-no-atomic.json", got: "bad_schema" });
  });
});

describe("separate processes", () => {
  it("two processes writing from the same base: exactly one wins", async () => {
    const ledger = await openLedger(root);
    const first = await ledger.write("SourceFact", fact(), { expectRevision: null, actor: "flareplan", now: NOW });
    const ledgerUrl = new URL("../../src/core/ledger.ts", import.meta.url).href;
    const pathsUrl = new URL("../../src/core/paths.ts", import.meta.url).href;
    const script = `
      const { openLedger } = await import(${JSON.stringify(ledgerUrl)});
      const { resolveStateRoot } = await import(${JSON.stringify(pathsUrl)});
      const [repo, base, claim] = process.argv.slice(1);
      const ledger = await openLedger(await resolveStateRoot({ repo }));
      const content = JSON.parse(process.env.FACT);
      try {
        await ledger.write("SourceFact", { ...content, claim }, { expectRevision: base, actor: "agent", now: "${LATER}" });
        console.log("ok");
      } catch (e) { console.log(e.code ?? "crash"); }`;
    const run = (claim: string) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, root.repo, first.revision, claim], {
          env: { ...process.env, FACT: JSON.stringify(fact()) },
        });
        let out = "";
        child.stdout.on("data", (d: Buffer) => (out += d.toString()));
        child.on("error", reject);
        child.on("close", () => resolve(out.trim()));
      });
    const outcomes = await Promise.all([run("process one"), run("process two")]);
    expect(outcomes.sort()).toEqual(["E_REVISION_CONFLICT", "ok"]);
    expect(await ledger.verify()).toEqual([]);
    expect((await ledger.events()).length).toBe(2);
  });
});
