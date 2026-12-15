import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CheckCache, fileCheckCache, loadModel, ruleInputsDigest, runChecks } from "../../src/core/engine.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { result, type Rule } from "../../src/rules/types.ts";

const FIXTURE = fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url));
const NOW = "2026-12-06T12:00:00.000Z";

let base: string;
let root: StateRoot;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-engine-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  await cp(FIXTURE, join(base, "repo"), { recursive: true });
  root = await resolveStateRoot({ repo: join(base, "repo") });
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

let evaluations = 0;
const probe: Rule = {
  id: "test.probe",
  summary: "Counts its own evaluations, so a test can tell a reused result from a new one.",
  version: 1,
  kind: "deterministic",
  maturity: "reviewed",
  products: [],
  sources: [],
  limitations: [],
  reads: ["code"],
  evaluate(m) {
    evaluations++;
    const scope = { examined: [m.code.id], not_examined: [] };
    return [result(probe, { subject: "code", status: "pass", freshness: "current", provenance: "observed", severity: "info", message: "ok", evidence: [], scope, actions: [] })];
  },
};

async function codeErrorOf(p: Promise<unknown>): Promise<FlareplanError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof FlareplanError) return e;
    throw e;
  }
  throw new Error("expected a FlareplanError");
}

describe("ruleInputsDigest", () => {
  it("changes with the parts a rule reads and with its version, not with other parts or the clock", async () => {
    const m = await loadModel(root, { now: NOW });
    const d = ruleInputsDigest(probe, m);
    expect(ruleInputsDigest(probe, { ...m, now: "2030-01-01T00:00:00.000Z", settings: { project: "other" } } as Model)).toBe(d);
    expect(ruleInputsDigest({ ...probe, version: 2 }, m)).not.toBe(d);
    expect(ruleInputsDigest(probe, { ...m, code: { ...m.code, digest: `sha256:${"2".repeat(64)}` } })).not.toBe(d);
  });
});

describe("runChecks", () => {
  it("evaluates once, then answers from the cache and says so", async () => {
    evaluations = 0;
    const m = await loadModel(root, { now: NOW });
    const cache = fileCheckCache(root);
    const first = await runChecks(m, [probe], cache);
    const second = await runChecks(m, [probe], cache);
    expect(evaluations).toBe(1);
    expect(first).toMatchObject([{ rule: "test.probe", reused: false }]);
    expect(second).toEqual(first.map((r) => ({ ...r, reused: true })));
    expect(second[0]?.inputs_digest).toBe(ruleInputsDigest(probe, m));
  });

  it("treats an unreadable or invalid cache entry as a miss", async () => {
    evaluations = 0;
    const m = await loadModel(root, { now: NOW });
    await runChecks(m, [probe], fileCheckCache(root));
    const dir = join(root.privateDir, "checks", "test.probe");
    for (const name of await readdir(dir)) await writeFile(join(dir, name), '[{"rule":"test.probe","status":"pass"}]');
    expect(await runChecks(m, [probe], fileCheckCache(root))).toMatchObject([{ reused: false }]);
    expect(evaluations).toBe(2);
  });

  it("keeps only the newest cache files of a rule, so the cache cannot grow without bound", async () => {
    const cache = fileCheckCache(root);
    const digestOf = (i: number) => `sha256:${String(i).padStart(64, "0")}` as `sha256:${string}`;
    for (let i = 0; i < 40; i++) await cache.put("test.probe", digestOf(i), []);
    const left = await readdir(join(root.privateDir, "checks", "test.probe"));
    expect(left.length).toBeLessThanOrEqual(20);
    expect(left).toContain(`${"0".repeat(62)}39.json`); // the one just written is never pruned
    expect(await cache.get("test.probe", digestOf(39))).toEqual([]);
  });

  it("does not reuse results across different inputs", async () => {
    const seen: string[] = [];
    const cache: CheckCache = { get: async () => null, put: async (_r, d: string) => void seen.push(d) };
    const m = await loadModel(root, { now: NOW });
    await runChecks(m, [probe], cache);
    await runChecks({ ...m, code: { ...m.code, digest: `sha256:${"3".repeat(64)}` } }, [probe], cache);
    expect(new Set(seen).size).toBe(2);
  });

  it("runs cache lookups concurrently while preserving deterministic rule order under staggered latency", async () => {
    const m = await loadModel(root, { now: NOW });
    const makeRule = (id: string): Rule => ({
      ...probe,
      id,
      evaluate(model) {
        const scope = { examined: [model.code.id], not_examined: [] };
        return [result(this, { subject: id, status: "pass", freshness: "current", provenance: "observed", severity: "info", message: id, evidence: [], scope, actions: [] })];
      },
    });
    const ruleA = makeRule("test.a");
    const ruleB = makeRule("test.b");
    const ruleC = makeRule("test.c");
    const cachedB = ruleB.evaluate(m);

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const getDelays: Record<string, number> = { "test.a": 40, "test.b": 5, "test.c": 15 };
    const putDelays: Record<string, number> = { "test.a": 30, "test.c": 5 };
    let inFlight = 0;
    let maxInFlight = 0;
    const cache: CheckCache = {
      async get(rule) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await delay(getDelays[rule] ?? 0);
        inFlight--;
        return rule === "test.b" ? cachedB : null;
      },
      async put(rule) {
        await delay(putDelays[rule] ?? 0);
      },
    };

    const results = await runChecks(m, [ruleA, ruleB, ruleC], cache);
    expect(maxInFlight).toBe(3);
    expect(results.map((r) => ({ rule: r.rule, subject: r.subject, reused: r.reused }))).toEqual([
      { rule: "test.a", subject: "test.a", reused: false },
      { rule: "test.b", subject: "test.b", reused: true },
      { rule: "test.c", subject: "test.c", reused: false },
    ]);
  });

  it("evaluates each shared ModelPart digest at most once per runChecks call", async () => {
    const m = await loadModel(root, { now: NOW });
    let settingsReads = 0;
    const tracked = Object.defineProperty({ ...m }, "settings", {
      enumerable: true,
      get() {
        settingsReads++;
        return m.settings;
      },
    }) as Model;
    const makeRule = (id: string): Rule => ({
      ...probe,
      id,
      reads: ["settings"],
      evaluate() {
        return [result(this, { subject: id, status: "pass", freshness: "current", provenance: "observed", severity: "info", message: id, evidence: [], scope: { examined: [], not_examined: [] }, actions: [] })];
      },
    });
    const rules = [makeRule("test.s1"), makeRule("test.s2"), makeRule("test.s3")];
    const results = await runChecks(tracked, rules, { get: async () => null, put: async () => {} });
    expect(settingsReads).toBe(1);
    expect(results.map((r) => r.inputs_digest)).toEqual(rules.map((r) => ruleInputsDigest(r, m)));
  });

  it("keeps bounded cache retention and no leftover temp files under concurrent puts", async () => {
    const cache = fileCheckCache(root);
    const digestOf = (i: number) => `sha256:${String(i).padStart(64, "0")}` as `sha256:${string}`;
    await Promise.all(Array.from({ length: 30 }, (_, i) => cache.put("test.probe", digestOf(i), [])));
    const left = await readdir(join(root.privateDir, "checks", "test.probe"));
    expect(left.length).toBeLessThanOrEqual(20);
    expect(left.every((n) => n.endsWith(".json"))).toBe(true);
  });
});

describe("loadModel", () => {
  it("loads settings, requirements, the stub code snapshot and the seed facts", async () => {
    const m = await loadModel(root, { now: NOW });
    expect(m.settings.project).toBe("booking-app");
    expect(m.requirements).toMatchObject([{ id: "REQ-no-double-booking", file: "inputs/requirements/no-double-booking.yaml" }]);
    expect(m.requirements[0]?.input.title).toBe("同じ枠の二重予約を防ぐ");
    expect(m.config?.environments[0]?.bindings.map((b) => b.name).sort()).toEqual(["API_TOKEN", "BOOKINGS"]);
    expect(m.facts.get("SF-kv-no-atomic")?.origin).toBe("seed");
    expect(m.catalog.capabilities.map((c) => c.id)).toContain("single-winner");
    expect(m.account).toBeNull();
  });

  it("lets a ledger copy of a fact supersede the seed", async () => {
    const seeded = (await loadModel(root, { now: NOW })).facts.get("SF-kv-no-atomic")!;
    const { revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = seeded;
    await (await openLedger(root)).write("SourceFact", { ...content, freshness: "stale" }, { expectRevision: null, actor: "flareplan", now: NOW });
    expect((await loadModel(root, { now: NOW })).facts.get("SF-kv-no-atomic")?.freshness).toBe("stale");
  });

  it("rejects an unknown capability with the allowed ids and a suggestion", async () => {
    const file = join(root.inputs, "requirements", "no-double-booking.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("single-winner,", "single-winer,"));
    const e = await codeErrorOf(loadModel(root, { now: NOW }));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", got: "single-winer", did_you_mean: ["single-winner"] });
    expect(e.info.path).toMatch(/^\/capabilities\/0 \(inputs\/requirements\/no-double-booking\.yaml:5:\d+\)$/);
  });

  it("rejects a requirement whose key does not match its file name", async () => {
    await writeFile(join(root.inputs, "requirements", "other.yaml"), "key: no-double-booking\ntitle: t\nstatement: s\npriority: must\ncapabilities: []\nsemantics: {}\n");
    const e = await codeErrorOf(loadModel(root, { now: NOW }));
    expect(e.info).toMatchObject({ code: "E_VALIDATION", expected: "other", got: "no-double-booking" });
  });

  it("needs flareplan.yaml", async () => {
    await rm(join(root.root, "flareplan.yaml"));
    expect((await codeErrorOf(loadModel(root, { now: NOW }))).code).toBe("E_NOT_FOUND");
  });
});
