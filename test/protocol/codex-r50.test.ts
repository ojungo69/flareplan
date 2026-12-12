import { cp, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import type { Envelope } from "../../src/core/schema/actions.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { followUp } from "../../src/protocol/attest.ts";
import { doClassDeclaration } from "../../src/rules/do-class-declaration.ts";
import { obligationCurrent, staleCodeDeps } from "../../src/rules/heuristic-support.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";
import { fakeRunner, fixture, NOW, run, sandbox, seedDecision, type Sandbox, writeUserConfig } from "./helpers-15b.ts";

const SUBJECT = "d1.check-then-act:src/booking.ts#claimSlot";
const CITED_FILE = "src/dependency.ts";
const CITED_KEY = `env.use:${CITED_FILE}#API_TOKEN`;
const DEPENDENCY = "interface Env { API_TOKEN: string }\nexport function read(env: Env) { return env.API_TOKEN; }\n";
const BOOKING_CODE = `
  export async function claimSlot(env: { DB: D1Database }, slot: string, user: string) {
    const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(slot).first();
    if (row && row.booked_by !== null) return false;
    await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind(user, slot).run();
    return true;
  }
`;
const passingRunner = fakeRunner({ main: "vitest-pass", control: "vitest-fail" });
const scanAction = {
  kind: "ask_user",
  actor: "user",
  why: expect.objectContaining({ template: "obligation_code_scan_incomplete", params: { gap_count: 1, reason: "code_scan_incomplete" } }),
  do: { argv: ["flareplan", "check"] },
};
const isScanAction = (a: Envelope["actions"][number]) => a.why.template === "obligation_code_scan_incomplete";
const isReviewAction = (a: Envelope["actions"][number]) => a.why.template === "obligation_stale_decision";

describe("Codex round-50 findings", () => {
  let s: Sandbox;

  beforeEach(async () => {
    s = await sandbox("booking-d1");
  });

  afterEach(async () => {
    await s.cleanup();
  });

  async function writeConfig(config: object = {}) {
    await writeFile(join(s.repo, "wrangler.jsonc"), JSON.stringify({ name: "codex-r50", main: "src/index.ts", ...config }));
  }

  async function seedCitedDecision() {
    await writeUserConfig(s);
    await writeFile(join(s.repo, "src/booking.ts"), BOOKING_CODE);
    await writeFile(join(s.repo, CITED_FILE), DEPENDENCY);
    const entry = join(s.repo, "src/index.ts");
    await writeFile(entry, `import "./dependency";\n${await readFile(entry, "utf8")}`);
    const req = join(s.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace("d1.statement:src/booking.ts#claimSlot", SUBJECT));
    const model = await loadModel(await s.root(), { now: NOW });
    expect(model.code.facts.map((f) => f.key)).toEqual(expect.arrayContaining([SUBJECT, CITED_KEY]));
    return seedDecision(s, {
      subject: SUBJECT,
      codeDeps: { [SUBJECT]: digestText(BOOKING_CODE), [CITED_KEY]: digestText(DEPENDENCY) },
    });
  }

  describe("R50-1 restores the scan before asking for review of a cited dependency", () => {
    it.each(["open", "passed"])("unblocks a previously %s obligation after the cited file is readable again", async (status) => {
      const { decision, obligation } = await seedCitedDecision();
      if (status === "passed") expect((await run(s, ["attest", obligation.id], passingRunner)).exit).toBe(0);
      await writeFile(join(s.repo, CITED_FILE), " ".repeat(1024 * 1024 + 1));

      const model = await loadModel(await s.root(), { now: NOW });
      const current = model.decisions.find((d) => d.id === decision.id)!;
      expect(model.code.scope.not_examined).toContainEqual({ item: CITED_FILE, reason: "too_large" });
      expect(staleCodeDeps(model, current)).toEqual({ missing: [], changed: [], unexamined: [CITED_FILE] });
      if (status === "passed") {
        expect(obligationCurrent(model, current, current.obligations[0]!)).toEqual({ current: false, reason: "scan_incomplete", gaps: [CITED_FILE] });
      }
      for (const argv of [["next"], ["explain", decision.id], ["check"], ["attest", obligation.id]]) {
        const { env } = await run(s, argv, passingRunner);
        expect(env.actions).toContainEqual(expect.objectContaining({ ...scanAction, blocking: [decision.id] }));
        expect(env.actions.filter(isReviewAction)).toEqual([]);
        expect(env.actions.every((a) => a.do.argv[1] !== "attest")).toBe(true);
        expect(env.untrusted).toContainEqual(expect.objectContaining({ text: CITED_FILE, provenance: "observed" }));
        if (argv[0] === "check") {
          expect((env.results as CheckResult[]).find((r) => r.subject === SUBJECT)?.actions).toContainEqual(expect.objectContaining(scanAction));
        } else if (argv[0] === "attest") {
          expect(env.results[0]).toMatchObject({ obligation: { status: "open", strength: "none" }, scan_gap_count: 1 });
          expect(env.results[0]).not.toHaveProperty("stale_dep_counts");
        }
      }

      await writeFile(join(s.repo, CITED_FILE), DEPENDENCY);
      const ready = await run(s, ["next"]);
      expect(ready.env.actions.filter(isScanAction)).toEqual([]);
      expect(ready.env.actions.filter(isReviewAction)).toEqual([]);
      expect(ready.env.actions).toContainEqual(expect.objectContaining({ do: { argv: ["flareplan", "attest", obligation.id] } }));
      expect((await run(s, ["attest", obligation.id], passingRunner)).exit).toBe(0);
      const checked = await run(s, ["check"]);
      expect((checked.env.results as CheckResult[]).find((r) => r.subject === SUBJECT)).toMatchObject({ status: "pass", provenance: "tested" });
    });

    it("keeps a deleted cited file in the missing list and asks for review", async () => {
      const { decision, obligation } = await seedCitedDecision();
      await unlink(join(s.repo, CITED_FILE));
      const model = await loadModel(await s.root(), { now: NOW });
      expect(staleCodeDeps(model, decision)).toEqual({ missing: [CITED_FILE], changed: [], unexamined: [] });
      for (const argv of [["next"], ["explain", decision.id], ["check"], ["attest", obligation.id]]) {
        const { env } = await run(s, argv, passingRunner);
        expect(env.actions.filter(isScanAction)).toEqual([]);
        expect(env.actions.filter(isReviewAction)).toContainEqual(expect.objectContaining({
          kind: "resolve_conflict", actor: "agent", do: { argv: ["flareplan", "review", "<proposal.json>"] },
        }));
      }
    });

    it("asks for scan recovery before review when another cited file has changed", async () => {
      const { decision, obligation } = await seedCitedDecision();
      await writeFile(join(s.repo, CITED_FILE), " ".repeat(1024 * 1024 + 1));
      await writeFile(join(s.repo, "src/booking.ts"), `${BOOKING_CODE}\n`);
      const model = await loadModel(await s.root(), { now: NOW });
      expect(staleCodeDeps(model, decision)).toEqual({ missing: [], changed: ["src/booking.ts"], unexamined: [CITED_FILE] });
      for (const argv of [["next"], ["explain", decision.id], ["check"], ["attest", obligation.id]]) {
        const { env } = await run(s, argv, passingRunner);
        expect(env.actions.filter(isScanAction)).toEqual([expect.objectContaining(scanAction)]);
        expect(env.actions.filter(isReviewAction)).toEqual([]);
      }
      await writeFile(join(s.repo, CITED_FILE), DEPENDENCY);
      const { env } = await run(s, ["next"]);
      expect(env.actions.filter(isScanAction)).toEqual([]);
      expect(env.actions.filter(isReviewAction)).toHaveLength(1);
    });

    it("uses unexamined dependencies as follow-up gaps when no scan gap list is supplied", async () => {
      const { decision, obligation } = await seedCitedDecision();
      const staleDeps = { missing: ["src/deleted.ts"], changed: [], unexamined: [CITED_FILE] };
      expect(followUp({ decision, obligation, reason: null, control_reason: null, stale_deps: staleDeps }))
        .toEqual([expect.objectContaining(scanAction)]);
    });
  });

  describe("R50-2 evaluates numeric conversions before deciding the KV cache duration", () => {
    it.each([
      { duration: "parseInt(1e21, 10)", cap: 1, status: "unknown" },
      { duration: "parseInt(readNumber(), 10)", helper: 'const readNumber = () => "3e4";', cap: 3, status: "unknown" },
      { duration: "parseInt(Math.min(1e21, 1e22), 10)", cap: 1, status: "unknown" },
      { duration: 'parseInt("abc", 10)', status: "unknown" },
      { duration: "parseInt(1e21 + Number(env.CACHE_TTL_MS), 10)", status: "unknown" },
      { duration: "parseInt(Number(env.CACHE_TTL_MS), 10)", status: "unknown" },
      { duration: "parseInt(Math.min(env.CACHE_TTL_MS, 30_000), 10)", status: "unknown" },
      { duration: 'parseInt("30000", 10)', cap: 30_000, status: "fail" },
      { duration: "parseInt(env.CACHE_TTL_MS, 10)", variable: "CACHE_TTL_MS", status: "fail" },
      { duration: 'parseInt(env.CACHE_TTL_MS ?? "15000", 10)', variable: "CACHE_TTL_MS", status: "fail" },
      { duration: "Number(Math.min(Number(env.CACHE_TTL_MS), 30_000))", cap: 30_000, variable: "CACHE_TTL_MS", status: "fail" },
      { duration: "1", ttl: "parseInt(1e24 / 1000, 10)", ttlSeconds: 1, cap: 1, status: "unknown" },
      { duration: "1", ttl: "parseInt(1e24, 10) / 1000", ttlSeconds: 0.001, cap: 1, status: "unknown" },
      { duration: "1", ttl: "seconds()", helper: "const seconds = () => parseInt(1e24 / 1000, 10);", ttlSeconds: 1, cap: 1, status: "unknown" },
      { duration: "1", ttl: "60000 / 1000", ttlSeconds: 60, cap: 1, status: "fail" },
      { duration: "1", ttl: "120", ttlSeconds: 120, cap: 1, status: "fail" },
    ])("computes $duration with cacheTtl $ttl", async ({ duration, ttl = "30", helper = "", cap, variable, ttlSeconds = 30, status }) => {
      await writeConfig({
        kv_namespaces: [{ binding: "FLAGS", id: "00000000000000000000000000000001" }],
        vars: { CACHE_TTL_MS: "30000" },
      });
      await writeFile(join(s.repo, "src/index.ts"), `
        ${helper}
        const cache = { expires: 0, value: "off" };
        export default {
          async fetch(_req, env) {
            if (Date.now() < cache.expires) return new Response(cache.value);
            const value = await env.FLAGS.get("kill_switch", { cacheTtl: ${ttl} }) ?? "off";
            cache.value = value;
            cache.expires = Date.now() + ${duration};
            return new Response(value);
          },
        };
      `);
      const { config, code } = await loadModel(await s.root(), { now: NOW });
      const fact = code.facts.find((f) => f.kind === "kv.flag-read")!;
      expect(fact.cache_ttl_seconds).toBe(ttlSeconds);
      expect(fact.cache_ms_max_ms).toBe(cap);
      expect(fact.cache_ms_var).toBe(variable ?? null);
      const base = heuristicModel("flag-short");
      const req = base.requirements[0]!;
      const results = kvFlagPropagation.evaluate({ ...base, code, config, requirements: [{
        ...req,
        input: { ...req.input, semantics: { max_propagation_seconds: 45 }, links: { code: [fact.key] } },
      }] });
      expect(results.map((r) => r.status)).toEqual([status]);
    });
  });

  describe("R50-3 projects checked entrypoints into inspect results", () => {
    it.each(["./src/index.ts", "src/index.ts"])("normalizes top-level main %s and isolates differing config text once", async (main) => {
      const stagingMain = "./unused/../src/worker.ts";
      const homeLikeMain = `./${["Users", "fixture-user", "..", "..", "src", "worker.ts"].join("/")}`;
      await writeConfig({ main, env: { staging: { main: stagingMain }, inherited: {}, homeLike: { main: homeLikeMain } } });
      await writeFile(join(s.repo, "src/worker.ts"), 'export default { fetch() { return new Response("ok"); } };');
      const { env, exit } = await run(s, ["inspect"]);
      expect(exit).toBe(0);
      expect(env.results[0]).toMatchObject({ config: {
        main: "src/index.ts",
        environments: [
          { name: "default", main: "src/index.ts" },
          { name: "staging", main: "src/worker.ts" },
          { name: "inherited", main: "src/index.ts" },
          { name: "homeLike", main: "src/worker.ts" },
        ],
      } });
      expect(JSON.stringify(env.results)).not.toContain("unused");
      expect(JSON.stringify(env.results)).not.toContain(homeLikeMain);
      expect(env.untrusted).toContainEqual({ source: "wrangler.jsonc#environments[1].main", provenance: "observed", text: stagingMain });
      expect(env.untrusted.some(({ text }) => text === homeLikeMain)).toBe(false);
      expect(env.untrusted.filter(({ source }) => source === "wrangler.jsonc#main")).toEqual(main.startsWith("./")
        ? [{ source: "wrangler.jsonc#main", provenance: "observed", text: main }]
        : []);
    });
  });

  describe("R50-4 distinguishes resolved and opaque Durable Object superclasses", () => {
    async function evaluate(source: string, exported = "Counter") {
      await writeConfig({
        durable_objects: { bindings: [{ name: "COUNTER", class_name: exported }] },
        exports: { [exported]: { type: "durable-object", state: "created", storage: "sqlite" } },
        vars: { FEATURE: "on" },
      });
      await writeFile(join(s.repo, "src/index.ts"), source);
      const m = await loadModel(await s.root(), { now: NOW });
      return { code: m.code, results: doClassDeclaration.evaluate(m) };
    }

    it.each([
      'import { DurableObject as Base } from "cloudflare:workers"; export class Counter extends Base { constructor(ctx, env) { super(ctx, env); const e = env; e.FEATURE; } }',
      'export class Counter extends Base { constructor(ctx, { FEATURE }) { super(ctx, { FEATURE }); } } import { DurableObject as Base } from "cloudflare:workers";',
      'import * as cf from "cloudflare:workers"; const Base = cf.DurableObject; class Sub extends Base {} export class Counter extends Sub { constructor(ctx, env) { super(ctx, env); env.FEATURE; } }',
      'import { DurableObject as Base } from "cloudflare:workers"; export const Counter = class extends Base { constructor(ctx, env) { super(ctx, env); env.FEATURE; } };',
    ])("recognizes a DO class and its constructor env in %s", async (source) => {
      const { code, results } = await evaluate(source);
      expect(code.facts).toContainEqual(expect.objectContaining({ kind: "do.class", class_name: "Counter", exported_names: ["Counter"] }));
      expect(code.facts).toContainEqual(expect.objectContaining({ kind: "env.use", binding: "FEATURE", fn: "Counter.constructor" }));
      expect(results).toMatchObject([{ status: "not_applicable" }]);
    });

    it.each([
      ['import { Base } from "./base"; export class Counter extends Base {}', "Counter"],
      ['import { Server } from "partyserver"; export class Counter extends Server {}', "Counter"],
      ["export class Counter extends makeBase() {}", "Counter"],
      ["export default class Counter extends ImportedBase {}", "default"],
      ["export default class extends ImportedBase {}", "default"],
      ["export default class Counter extends ImportedBase {} export { Counter };", "Counter"],
      ["const Counter = class extends ImportedBase {}; const Alias = Counter; export { Alias as Counter };", "Counter"],
      ["let Base: any = DurableObject; Base = Other; export class Counter extends Base { constructor(ctx, env) { super(ctx, env); env.FEATURE; } }", "Counter"],
      ["let Base: any = DurableObject; export class Counter extends Base { constructor(ctx, env) { super(ctx, env); env.FEATURE; } } Base = Other;", "Counter"],
      ['import { type DurableObject as Base } from "cloudflare:workers"; export class Counter extends Base {}', "Counter"],
      ['import * as cf from "other-package"; export class Counter extends cf.DurableObject {}', "Counter"],
    ])("asks to confirm the export for %s", async (source, exported) => {
      await writeFile(join(s.repo, "src/base.ts"), "export class Base {}\n");
      const { code, results } = await evaluate(source, exported);
      expect(code.scope.not_examined).toContainEqual({ item: "src/index.ts: durable_objects.bindings[0] (opaque export)", reason: "other" });
      expect(code.facts.some((f) => f.kind === "do.class" || (f.kind === "env.use" && f.binding === "FEATURE"))).toBe(false);
      expect(results).toMatchObject([{ status: "unknown", actions: [{ why: { template: "do_class_export_unconfirmed" } }] }]);
      expect(results[0]?.message).not.toContain("does not export a Durable Object class with that name");
    });

    it.each([
      "export class Counter {}",
      "class PlainBase {} export class Counter extends PlainBase {}",
      "class PlainBase {} const Counter = class extends PlainBase {}; export { Counter };",
    ])("recognizes a statically non-DO export in %s", async (source) => {
      const { code, results } = await evaluate(source);
      expect(code.scope.not_examined).toEqual([]);
      expect(results).toMatchObject([{ status: "unknown", actions: [{ why: { template: "do_class_undeclared" } }] }]);
    });

    it("keeps the legacy Durable Chat migration outcome and flags the environment handed to PartyKit", async () => {
      const repo = join(s.home, "durable-chat");
      await mkdir(s.home, { recursive: true });
      await cp(fixture("clean-corpus/templates/durable-chat-template"), repo, { recursive: true });
      const target = ["--repo", repo];
      expect((await run(s, ["init", ...target])).exit).toBe(0);
      const inspected = await run(s, ["inspect", ...target]);
      expect(inspected.env.results[0]).toMatchObject({ scope: { not_examined: expect.arrayContaining([
        { item: "src/server/index.ts: durable_objects.bindings[0] (opaque export)", reason: "other" },
      ]) } });
      const { env } = await run(s, ["check", ...target]);
      const results = env.results as CheckResult[];
      expect(results.filter((r) => r.rule === "do.class-declaration")).toMatchObject([{ status: "not_applicable" }]);
      expect(results).toContainEqual(expect.objectContaining({
        rule: "binding.declared-vs-used", subject: "binding reads", status: "unknown",
        actions: [expect.objectContaining({ why: expect.objectContaining({ template: "code_binding_read_unresolved" }) })],
      }));
      expect(results.map((r) => r.status).sort()).toEqual(["not_applicable", "pass", "unknown", "unknown", "unknown"]);
      expect(results.some((r) => r.severity === "critical" && r.status === "unknown")).toBe(false);
    });
  });
});
