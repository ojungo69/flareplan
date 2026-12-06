import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { evaluatePredicate, factDigest } from "../../src/changes/predicates.ts";
import { addSuppression, isSuppressed, readSuppressions } from "../../src/changes/suppress.ts";
import { change } from "../../src/commands/change.ts";
import { changes } from "../../src/commands/changes.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { suppress } from "../../src/commands/suppress.ts";
import { digestText } from "../../src/core/canonical.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { Decision, DecisionDeps, SourceFact } from "../../src/core/schema/records.ts";

const NOW = "2026-12-06T12:00:00.000Z";
const d = (s: string) => digestText(s);
const FACT = "SF-kv-no-atomic";
const fact = (context: string): SourceFact =>
  ({ id: FACT, quote_digest: d("q"), context_digest: d(context), context, freshness: "current" }) as unknown as SourceFact;

const deps = (over: Partial<DecisionDeps> = {}): DecisionDeps => ({ requirements: {}, facts: {}, code: {}, snapshot: null, rules: {}, ...over });
const decision = (over: Partial<Decision> = {}): Decision =>
  ({
    id: "DEC-booking-1234",
    key: "booking",
    status: "accepted",
    title: "t",
    context: "chosen because D1 is atomic",
    obligations: [],
    deps: deps({ facts: { [FACT]: factDigest(fact("old")) } }),
    not_selected: [{ candidate: "status-quo", state: "rejected", reason: "単一の勝者を保証できない。", reconsider_when: [{ fact_changed: FACT }] }],
    ...over,
  }) as unknown as Decision;

const model = (over: Partial<Model> = {}, f = fact("new")): Model =>
  ({
    now: NOW,
    catalog: { products: [{ id: "kv", status: { value: "beta", fact_ids: [] } }, { id: "mystery", status: { value: "unknown", fact_ids: [] } }], capabilities: [] },
    requirements: [],
    facts: new Map([[FACT, f]]),
    code: { files: [], facts: [] },
    account: null,
    decisions: [decision()],
    ...over,
  }) as unknown as Model;

describe("evaluatePredicate", () => {
  const m = model();
  const prev = deps({ facts: { [FACT]: d("a") }, requirements: { "REQ-x": d("r") }, code: { "src/a.ts": d("1"), "kv.read:src/b.ts#f": d("2") } });
  it("fact and requirement changes", () => {
    expect(evaluatePredicate({ fact_changed: FACT }, prev, deps({ facts: { [FACT]: d("a") } }), m)).toBe("not_fired");
    expect(evaluatePredicate({ fact_changed: FACT }, prev, deps({ facts: { [FACT]: d("b") } }), m)).toBe("fired");
    // a fact that vanished is a change, never "unchanged"
    expect(evaluatePredicate({ fact_changed: FACT }, prev, deps(), m)).toBe("fired");
    // no baseline recorded: cannot be judged
    expect(evaluatePredicate({ fact_changed: "SF-other" }, prev, deps(), m)).toBe("not_evaluated");
    expect(evaluatePredicate({ requirement_changed: "REQ-x" }, prev, deps({ requirements: { "REQ-x": d("r2") } }), m)).toBe("fired");
  });
  it("code globs match recorded files only", () => {
    const same = deps({ code: { ...prev.code } });
    expect(evaluatePredicate({ code_changed: "src/**" }, prev, same, m)).toBe("not_fired");
    expect(evaluatePredicate({ code_changed: "src/b.ts" }, prev, deps({ code: { "src/a.ts": d("1"), "kv.read:src/b.ts#f": d("9") } }), m)).toBe("fired");
    expect(evaluatePredicate({ code_changed: "lib/**" }, prev, same, m)).toBe("not_evaluated");
  });
  it("after, product_status", () => {
    expect(evaluatePredicate({ after: "2026-12-05" }, prev, prev, m)).toBe("fired");
    expect(evaluatePredicate({ after: "2026-12-06" }, prev, prev, m)).toBe("not_fired");
    expect(evaluatePredicate({ product_status: { product: "kv", is: "generally-available" } }, prev, prev, m)).toBe("not_fired");
    expect(evaluatePredicate({ product_status: { product: "kv", is: "beta" } }, prev, prev, m)).toBe("fired");
  });
  it("missing inputs and unsupported forms are not_evaluated, never not_fired", () => {
    expect(evaluatePredicate({ product_status: { product: "nope", is: "beta" } }, prev, prev, m)).toBe("not_evaluated");
    expect(evaluatePredicate({ product_status: { product: "mystery", is: "beta" } }, prev, prev, m)).toBe("not_evaluated");
    expect(evaluatePredicate({ product_status: { product: "kv", is: "deprecated" } }, prev, prev, m)).toBe("not_evaluated");
    expect(evaluatePredicate({ usage_over: { metric: "reads", per: "day", value: 1 } }, prev, prev, m)).toBe("not_evaluated");
    expect(evaluatePredicate({ plan_is: "free" }, prev, prev, m)).toBe("not_evaluated");
    expect(evaluatePredicate({ manual: "look again" }, prev, prev, m)).toBe("not_evaluated");
  });
});

let base: string;
let root: StateRoot;
const savedHome = process.env.FLAREPLAN_HOME;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "flareplan-changes-"));
  process.env.FLAREPLAN_HOME = join(base, "home");
  await cp(fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url)), join(base, "repo"), { recursive: true });
  root = await resolveStateRoot({ repo: join(base, "repo") });
});
afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

describe("computeImpacts", () => {
  it("writes an impact with the previous reason when a watched fact changed, once", async () => {
    const [imp] = await computeImpacts(root, model(), NOW);
    expect(imp).toMatchObject({ decision: "DEC-booking-1234", trigger: { fact_changed: FACT }, previous_reason: "単一の勝者を保証できない。", notify: true, triage: "open" });
    expect(imp?.before).not.toBe(imp?.after);
    expect(imp?.verify_with.join("\n")).toContain(`facts show ${FACT}`);
    expect(await computeImpacts(root, model(), NOW)).toEqual([]);
    expect(await (await openLedger(root)).list("ChangeImpact")).toHaveLength(1);
  });
  it("lists the other rejected candidates and open obligations as remaining concerns", async () => {
    const dec = decision({
      not_selected: [
        { candidate: "status-quo", state: "rejected", reason: "r1", reconsider_when: [{ fact_changed: FACT }] },
        { candidate: "do-coordinator", state: "deferred", reason: "r2", reconsider_when: [{ manual: "x" }] },
      ],
      obligations: [{ id: "OBL-t-0001", status: "open" } as never],
    });
    const [imp] = await computeImpacts(root, model({ decisions: [dec] }), NOW);
    expect(imp?.remaining_concerns).toEqual(["do-coordinator: r2", "OBL-t-0001: open"]);
  });
  it("records a changed input no predicate watches without notifying", async () => {
    const dec = decision({ not_selected: [] });
    const [imp] = await computeImpacts(root, model({ decisions: [dec] }), NOW);
    expect(imp).toMatchObject({ trigger: { fact_changed: FACT }, notify: false, previous_reason: "chosen because D1 is atomic" });
  });
  it("writes nothing when nothing changed and no predicate fired", async () => {
    expect(await computeImpacts(root, model({}, fact("old")), NOW)).toEqual([]);
  });
  it("re-checks a predicate even though the inputs did not change", async () => {
    const dec = decision({ deps: deps(), not_selected: [{ candidate: "x", state: "deferred", reason: "wait for GA", reconsider_when: [{ product_status: { product: "kv", is: "beta" } }] }] });
    const [imp] = await computeImpacts(root, model({ decisions: [dec] }), NOW);
    expect(imp).toMatchObject({ trigger: { product_status: { product: "kv", is: "beta" } }, notify: true, previous_reason: "wait for GA" });
  });
  it("skips superseded decisions", async () => {
    expect(await computeImpacts(root, model({ decisions: [decision({ status: "superseded" })] }), NOW)).toEqual([]);
  });
  it("a suppression mutes the notification but the record is still written", async () => {
    await addSuppression(root, { decision: "DEC-booking-1234", reason: "known churn", until: "2026-12-20" }, model(), NOW);
    const [imp] = await computeImpacts(root, model(), NOW);
    expect(imp?.notify).toBe(false);
  });
});

describe("suppressions", () => {
  const m = model();
  it("requires a reason and an end, and caps the end at 90 days", async () => {
    const ok = { decision: "DEC-booking-1234", reason: "r", until: "2026-12-20" };
    await expect(addSuppression(root, { ...ok, reason: " " }, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(addSuppression(root, { decision: ok.decision, reason: "r" }, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(addSuppression(root, { ...ok, until: "2027-03-07" }, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(addSuppression(root, { ...ok, until: "2026-12-06" }, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(addSuppression(root, { reason: "r", until: "2026-12-20" }, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(addSuppression(root, { ...ok, decision: "DEC-nope-0000" }, m, NOW)).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    expect(await readSuppressions(root)).toEqual([]);
    expect((await addSuppression(root, { ...ok, until: "2027-03-06" }, m, NOW)).expires_at).toBe("2027-03-06");
  });
  it("a condition alone still ends within 90 days and needs a fact", async () => {
    await expect(addSuppression(root, { decision: "DEC-booking-1234", reason: "r", untilFactChanges: true }, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    const s = await addSuppression(root, { fact: FACT, reason: "r", untilFactChanges: true }, m, NOW);
    expect(s.expires_at).toBe("2027-03-06");
    const trigger = { fact_changed: FACT };
    expect(isSuppressed([s], "DEC-booking-1234", trigger, m, NOW)).toBe(true);
    // the fact changed again
    expect(isSuppressed([s], "DEC-booking-1234", trigger, model({}, fact("newer")), NOW)).toBe(false);
    // expired
    expect(isSuppressed([s], "DEC-booking-1234", trigger, m, "2027-03-07T00:00:00.000Z")).toBe(false);
  });
  it("is stored once", async () => {
    const input = { decision: "DEC-booking-1234", reason: "r", until: "2026-12-20" };
    await addSuppression(root, input, m, NOW);
    await addSuppression(root, input, m, NOW);
    expect(await readSuppressions(root)).toHaveLength(1);
  });
});

function ctx(over: Partial<CommandContext> = {}): { c: CommandContext; out: () => string } {
  let out = "";
  const c: CommandContext = {
    cwd: join(base, "repo"),
    now: NOW,
    exec: async () => ({ stdout: "", stderr: "", code: 1, signal: null }),
    fetcher: async (u) => ({ status: 404, contentType: "text/plain", body: "", finalUrl: u.href }),
    stdout: (s) => (out += s),
    ...over,
  };
  return { c, out: () => out };
}

describe("commands", () => {
  it("suppress add refuses without a terminal", async () => {
    const { c, out } = ctx();
    const exit = await suppress(["add", "--decision", "DEC-x-0000", "--reason", "r", "--until", "2026-12-20", "--json"], c);
    expect(exit).not.toBe(0);
    expect(JSON.parse(out()).errors[0].code).toBe("E_NEEDS_TTY");
  });
  it("change triage updates an impact, rejects a bad verdict and an unknown ID", async () => {
    const [imp] = await computeImpacts(root, model(), NOW);
    const run = async (args: string[]) => {
      const { c, out } = ctx();
      const exit = await change([...args, "--json"], c);
      return { exit, env: JSON.parse(out()) };
    };
    const bad = await run(["triage", imp!.id, "--verdict", "still-vlaid"]);
    expect(bad.env.errors[0]).toMatchObject({ code: "E_VALIDATION", did_you_mean: ["still-valid"] });
    expect((await run(["triage", "IMP-nope-0000", "--verdict", "dismissed"])).env.errors[0].code).toBe("E_NOT_FOUND");
    const ok = await run(["triage", imp!.id, "--verdict", "needs-redecision"]);
    expect(ok.exit).toBe(0);
    expect(ok.env.results[0]).toMatchObject({ id: imp!.id, triage: "needs-redecision" });
    expect((await (await openLedger(root)).read("ChangeImpact", imp!.id))?.triage).toBe("needs-redecision");
  });
  it("changes reports an unreachable Directory as unavailable with an action, not as no new products", async () => {
    const { c, out } = ctx();
    const exit = await changes(["--repo", join(base, "repo"), "--json"], c);
    const env = JSON.parse(out());
    expect([0, 4]).toContain(exit);
    expect(env.results.at(-1).directory).toEqual({ status: "unavailable", reason: "http_status" });
    expect(env.actions.some((a: { kind: string }) => a.kind === "fetch_source")).toBe(true);
  });
  it("changes lists new Directory products with names only in untrusted[]", async () => {
    const body = await readFile(fileURLToPath(new URL("../../fixtures/docs/directory.md", import.meta.url)), "utf8");
    const { c, out } = ctx({ fetcher: async (u) => ({ status: 200, contentType: "text/markdown", body, finalUrl: u.href }) });
    await changes(["--repo", join(base, "repo"), "--json"], c);
    const env = JSON.parse(out());
    const res = env.results.at(-1);
    expect(res.directory).toEqual({ status: "ok" });
    expect(res.unclassified_products.length).toBeGreaterThan(0);
    expect(env.untrusted.map((u: { text: string }) => u.text).sort()).toEqual(res.unclassified_products.map((p: { name: string }) => p.name).sort());
    for (const p of res.unclassified_products) expect(JSON.stringify(env.actions)).not.toContain(p.name);
  });
});
