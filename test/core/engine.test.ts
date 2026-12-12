import { cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inheritanceTableDigest, loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { digest, type Digest } from "../../src/core/canonical.ts";
import { type CheckCache, fileCheckCache, loadModel, ruleInputsDigest, runChecks } from "../../src/core/engine.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { ALL_RULES } from "../../src/rules/index.ts";
import { type ModelPart, result, type Rule } from "../../src/rules/types.ts";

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
  it("caches the bundled inheritance table digest and falls back for custom tables", async () => {
    const m = await loadModel(root, { now: NOW });
    const bundled = loadInheritanceTable();
    expect(m.inheritance).toBe(bundled);
    const bundledDigest = digest(bundled);
    expect(inheritanceTableDigest(bundled)).toBe(bundledDigest);
    expect(inheritanceTableDigest(bundled)).toBe(bundledDigest);

    const custom = { ...bundled, wrangler_version: `${bundled.wrangler_version}-custom` };
    expect(inheritanceTableDigest(custom)).toBe(digest(custom));
    expect(inheritanceTableDigest(custom)).not.toBe(bundledDigest);

    const inhRule: Rule = { ...probe, id: "test.inheritance", reads: ["inheritance"] };
    expect(ruleInputsDigest(inhRule, { ...m, inheritance: custom })).not.toBe(ruleInputsDigest(inhRule, m));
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

  it("produces bit-for-bit identical digests to ruleInputsDigest across all rules", async () => {
    const m = await loadModel(root, { now: NOW });
    const seen = new Map<string, Digest>();
    const cache: CheckCache = {
      get: async (rule, d) => {
        seen.set(rule, d);
        return null;
      },
      put: async () => {},
    };
    const results = await runChecks(m, ALL_RULES, cache);
    const expectedByRule = new Map(ALL_RULES.map((r) => [r.id, ruleInputsDigest(r, m)]));
    for (const rule of ALL_RULES) {
      expect(seen.get(rule.id)).toBe(expectedByRule.get(rule.id));
    }
    for (const r of results) {
      expect(r.inputs_digest).toBe(expectedByRule.get(r.rule));
    }
  });

  it("computes each referenced ModelPart digest at most once per runChecks call", async () => {
    const m = await loadModel(root, { now: NOW });
    const allParts: ModelPart[] = ["settings", "config", "code", "account", "requirements", "decisions", "obligation_tests", "facts", "catalog", "inheritance"];
    const propByPart: Record<ModelPart, keyof Model> = {
      settings: "settings",
      config: "config",
      code: "code",
      account: "account",
      requirements: "requirements",
      decisions: "decisions",
      obligation_tests: "obligationTests",
      facts: "facts",
      catalog: "catalog",
      inheritance: "inheritance",
    };
    const track = () => {
      const reads = Object.fromEntries(allParts.map((p) => [p, 0])) as Record<ModelPart, number>;
      const tracked = { ...m } as Model;
      for (const part of allParts) {
        const prop = propByPart[part];
        const value = m[prop];
        Object.defineProperty(tracked, prop, {
          enumerable: true,
          get() {
            reads[part]++;
            return value;
          },
        });
      }
      return { tracked, reads };
    };
    const rules: Rule[] = [1, 2, 3].map((i) => ({ ...probe, id: `test.memo.${i}`, reads: allParts }));
    const single = track();
    ruleInputsDigest(rules[0]!, single.tracked);

    const multi = track();
    const hitCache: CheckCache = { get: async () => [], put: async () => {} };
    await runChecks(multi.tracked, rules, hitCache);
    expect(multi.reads).toEqual(single.reads);
  });

  it("still throws TypeError on duplicate entries in rule.reads", async () => {
    const m = await loadModel(root, { now: NOW });
    const dupRule: Rule = { ...probe, id: "test.dup", reads: ["code", "code"] };
    const cache: CheckCache = { get: async () => [], put: async () => {} };
    await expect(runChecks(m, [dupRule], cache)).rejects.toThrow(TypeError);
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
