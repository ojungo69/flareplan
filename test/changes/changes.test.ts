import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts, notifyingImpacts } from "../../src/changes/impact.ts";
import { absentWatchedPaths, currentDeps, evaluatePredicate, factDigest, productStatusGaps } from "../../src/changes/predicates.ts";
import { addSuppression, isSuppressed, readSuppressions } from "../../src/changes/suppress.ts";
import { addFact, syncFacts } from "../../src/collect/sources/facts.ts";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { accountDigest } from "../../src/collect/account/inventory.ts";
import { saveAccountSnapshot } from "../../src/collect/account/store.ts";
import { change } from "../../src/commands/change.ts";
import { changes } from "../../src/commands/changes.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { suppress } from "../../src/commands/suppress.ts";
import { canonicalize, digest, digestText, sha256Hex } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { setHome } from "../../src/core/home-path.ts";
import { legacyId, makeId } from "../../src/core/ids.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import * as paths from "../../src/core/paths.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { CheckResult, type Decision, type DecisionDeps, type SourceFact } from "../../src/core/schema/records.ts";
import type { Scope } from "../../src/core/schema/common.ts";

const NOW = "2026-12-06T12:00:00.000Z";
const d = (s: string) => digestText(s);
const FACT = "SF-kv-no-atomic";
const STAGE = "SF-example-stage";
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
    requirements: [],
    // Every recorded decision has these; the staleness checks read the claims and judgments.
    candidates: [],
    judgments: [],
    obligations: [],
    deps: deps({ facts: { [FACT]: factDigest(fact("old")) } }),
    not_selected: [{ candidate: "status-quo", state: "rejected", reason: "単一の勝者を保証できない。", reconsider_when: [{ fact_changed: FACT }] }],
    ...over,
  }) as unknown as Decision;

// The watched fact's quote left its page (sync marked it stale): the change that fires fact_changed (spec §8.3).
const stale = (context: string): SourceFact => ({ ...fact(context), freshness: "stale" }) as unknown as SourceFact;
const model = (over: Partial<Model> = {}, f = stale("new")): Model =>
  ({
    now: NOW,
    catalog: { products: [{ id: "kv", status: { value: "beta", fact_ids: [STAGE] } }, { id: "mystery", status: { value: "unknown", fact_ids: [] } }], capabilities: [] },
    requirements: [],
    facts: new Map([[FACT, f], [STAGE, { ...fact("beta"), id: STAGE, needs_review: false }]]),
    code: { files: [], facts: [], scope: { examined: [], not_examined: [] } },
    account: null,
    decisions: [decision()],
    ...over,
  }) as unknown as Model;

describe("evaluatePredicate", () => {
  const m = model();
  const prev = deps({ facts: { [FACT]: d("a") }, requirements: { "REQ-x": d("r") }, code: { "src/a.tsx": d("1"), "kv.read:src/b.tsx#f": d("2") } });
  it("fact and requirement changes", () => {
    expect(evaluatePredicate({ fact_changed: FACT }, prev, deps({ facts: { [FACT]: d("a") } }), model({}, fact("old")))).toBe("not_fired");
    expect(evaluatePredicate({ fact_changed: FACT }, prev, deps({ facts: { [FACT]: d("b") } }), m)).toBe("fired");
    // a fact that vanished is a change, never "unchanged"
    expect(evaluatePredicate({ fact_changed: FACT }, prev, deps(), m)).toBe("fired");
    // no baseline recorded: cannot be judged
    expect(evaluatePredicate({ fact_changed: "SF-other" }, prev, deps(), m)).toBe("not_evaluated");
    expect(evaluatePredicate({ requirement_changed: "REQ-x" }, prev, deps({ requirements: { "REQ-x": d("r2") } }), m)).toBe("fired");
  });
  it("code globs match recorded files only", () => {
    const same = deps({ code: { ...prev.code } });
    expect(evaluatePredicate({ code_changed: "src/**/*.tsx" }, prev, same, m)).toBe("not_fired");
    expect(evaluatePredicate({ code_changed: "src/b.tsx" }, prev, deps({ code: { "src/a.tsx": d("1"), "kv.read:src/b.tsx#f": d("9") } }), m)).toBe("fired");
    expect(evaluatePredicate({ code_changed: "lib/**" }, prev, same, m)).toBe("not_evaluated");
  });
  it("an incomplete scan cannot establish that a legacy code watch is unchanged", () => {
    const partial = model({ code: { ...m.code, scope: { examined: ["src/a.tsx"], not_examined: [{ item: "src/sub", reason: "other" }] } } });
    expect(evaluatePredicate({ code_changed: "src/**/*.tsx" }, prev, prev, partial)).toBe("not_evaluated");
  });
  it("after, product_status", () => {
    expect(evaluatePredicate({ after: "2026-12-05" }, prev, prev, m)).toBe("fired");
    expect(evaluatePredicate({ after: "2026-12-06" }, prev, prev, m)).toBe("not_fired");
    expect(evaluatePredicate({ product_status: { product: "kv", is: "generally-available" } }, prev, prev, m)).toBe("not_fired");
    expect(evaluatePredicate({ product_status: { product: "kv", is: "beta" } }, prev, prev, m)).toBe("fired");
  });
  it.each([
    ["no citations", undefined], ["missing", null], ["stale", { freshness: "stale" }],
    ["unavailable", { freshness: "unavailable" }], ["conflict", { freshness: "conflict" }],
    ["pending review", { needs_review: true }], ["retired", { retired: { at: NOW, reason: "superseded" } }],
    ["set aside", { set_aside: { at: NOW, kept: FACT, reason: "conflicting passage" } }],
  ] as const)("does not evaluate a product_status match or mismatch with %s evidence", (state, problem) => {
    const project = model();
    const stage = project.catalog.products[0]!.status;
    if (problem === undefined) stage.fact_ids = [];
    else {
      stage.fact_ids.push("SF-other");
      if (problem) project.facts.set("SF-other", { ...project.facts.get(STAGE)!, id: "SF-other", ...problem });
    }
    for (const is of ["beta", "generally-available"] as const) {
      expect(evaluatePredicate({ product_status: { product: "kv", is } }, prev, prev, project)).toBe("not_evaluated");
    }
    const watch = decision({ revision: d("stage") });
    watch.not_selected[0]!.reconsider_when = [{ product_status: { product: "kv", is: "beta" } }];
    const gap = CheckResult.parse(productStatusGaps(watch, project)[0]);
    expect(gap.status).toBe("unknown");
    const expected: Record<string, string[]> = {
      stale: ["changes", "--refresh-sources"], unavailable: ["changes", "--refresh-sources"],
      conflict: ["facts", "resolve", "<fact to keep>", "--reason", "<why>"], "pending review": ["facts", "review", "SF-other"],
    };
    const argv = expected[state] ?? ["review", "<proposal.json>"];
    expect(gap.actions.map(a => a.do.argv)).toEqual([["flareplan", ...argv]]);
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
  const result = (status: string, subject = "DEC-booking-1234", inputs = d("in1")) =>
    ({ rule: "decision.demo", rule_version: 1, rule_kind: "deterministic", subject, status, inputs_digest: inputs }) as unknown as CheckResult;
  it("a rule status change notifies even when no predicate watches it; an unchanged status stays quiet", async () => {
    const m = model({}, fact("old")); // the fact is unchanged, so no predicate fires
    expect(await computeImpacts(root, m, NOW, [result("pass")])).toHaveLength(0); // first run is the baseline
    expect(await computeImpacts(root, m, NOW, [result("pass", "DEC-booking-1234", d("in2"))])).toHaveLength(0);
    const [imp] = await computeImpacts(root, m, NOW, [result("fail", "DEC-booking-1234", d("in3"))]);
    expect(imp).toMatchObject({ trigger: { rule_status_changed: { rule: "decision.demo", from: "pass", to: "fail" } }, notify: true, triage: "open" });
    expect(imp!.previous_reason).toContain("D1 is atomic");
    expect(await computeImpacts(root, m, NOW, [result("fail", "DEC-booking-1234", d("in3"))])).toHaveLength(0);
    expect((await notifyingImpacts(root, m, NOW)).open.map((i) => i.id)).toEqual([imp!.id]);
  });
  it("a product_status impact records the catalog evidence digest, so a later flip is a new impact", async () => {
    const dec = decision({ not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [{ product_status: { product: "kv", is: "beta" } }] }] } as Partial<Decision>);
    const [imp] = await computeImpacts(root, model({ decisions: [dec] }), NOW);
    expect(imp!.after).not.toBeNull();
  });
  it("writes an impact with the previous reason when a watched fact changed, once", async () => {
    const [imp] = await computeImpacts(root, model(), NOW);
    expect(imp).toMatchObject({ decision: "DEC-booking-1234", trigger: { fact_changed: FACT }, previous_reason: "単一の勝者を保証できない。", notify: true, triage: "open" });
    expect(imp?.before).not.toBe(imp?.after);
    expect(imp?.verify_with.join("\n")).toContain(`facts show ${FACT}`);
    expect(await computeImpacts(root, model(), NOW)).toEqual([]);
    expect(await (await openLedger(root)).list("ChangeImpact")).toHaveLength(1);
  });
  it("keeps a triaged four-character impact without opening the same change again", async () => {
    const [created] = await computeImpacts(root, model(), NOW);
    const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = created!;
    const id = content.id.slice(0, -4);
    const ledger = await openLedger(root);
    await rm(join(root.ledger, "impacts", `${content.id}.json`));
    await ledger.write("ChangeImpact", { ...content, id, triage: "dismissed" }, { expectRevision: null, actor: "human", now: NOW });
    expect(await computeImpacts(root, model(), NOW)).toEqual([]);
    expect(await notifyingImpacts(root, model(), NOW)).toMatchObject({ open: [] });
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
  it("lists a weak or a stale pass as a remaining concern, never a strong pass that still proves the current code", async () => {
    // model()'s code snapshot has no files, so a run on it records digest({ files: [] }).
    const pass = (id: string, strength: string, codeDigest: string) =>
      ({ id, status: "passed", strength, test: { runner: "vitest", file: "t.ts", args: [] }, last_run: { run: "sha256:r", at: NOW, code_digest: codeDigest } }) as never;
    const current = digest({ files: [] });
    const dec = decision({ obligations: [pass("OBL-current", "strong", current), pass("OBL-weak", "weak", current), pass("OBL-stale", "strong", d("earlier code"))] });
    const [imp] = await computeImpacts(root, model({ decisions: [dec] }), NOW);
    expect(imp?.remaining_concerns).toEqual(["OBL-weak: passed, weak", "OBL-stale: passed, stale"]);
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
  it("the record keeps the predicate's notify intent; suppression is applied when listing", async () => {
    await addSuppression(root, { decision: "DEC-booking-1234", reason: "known churn", until: "2026-12-20" }, model(), NOW);
    const [imp] = await computeImpacts(root, model(), NOW);
    expect(imp?.notify).toBe(true);
    expect((await notifyingImpacts(root, model(), NOW)).open).toEqual([]);
  });
  it("a suppression added after the impact exists mutes it", async () => {
    await computeImpacts(root, model(), NOW);
    expect((await notifyingImpacts(root, model(), NOW)).open).toHaveLength(1);
    await addSuppression(root, { decision: "DEC-booking-1234", reason: "known churn", until: "2026-12-20" }, model(), NOW);
    expect((await notifyingImpacts(root, model(), NOW)).open).toEqual([]);
  });
  it("an expired suppression lets the impact resurface", async () => {
    await computeImpacts(root, model(), NOW);
    await addSuppression(root, { decision: "DEC-booking-1234", reason: "known churn", until: "2026-12-20" }, model(), NOW);
    expect((await notifyingImpacts(root, model(), "2026-12-21T00:00:00.000Z")).open).toHaveLength(1);
  });
  it("a suppression until the fact changes again ends when it does", async () => {
    await addSuppression(root, { fact: FACT, reason: "r", untilFactChanges: true }, model(), NOW);
    await computeImpacts(root, model(), NOW);
    expect((await notifyingImpacts(root, model(), NOW)).open).toEqual([]);
    expect((await notifyingImpacts(root, model({}, fact("newer")), NOW)).open).toHaveLength(1);
  });
  it("an unreadable suppressions file is reported and does not stop listing", async () => {
    await computeImpacts(root, model(), NOW);
    await mkdir(root.root, { recursive: true });
    await writeFile(join(root.root, "suppressions.json"), "{nope");
    const r = await notifyingImpacts(root, model(), NOW);
    expect(r.suppressionsInvalid).toBe(true);
    expect(r.open).toHaveLength(1);
  });
  it("a context-only fact change does not fire fact_changed; a stale or conflicting fact does (spec §8.3)", () => {
    const dec = decision();
    const moved = { ...fact("old"), context_digest: d("other") } as SourceFact;
    const cur = { ...dec.deps, facts: { [FACT]: factDigest(moved) } };
    const withFact = (freshness: string) => model({}, { ...moved, freshness } as unknown as SourceFact);
    expect(evaluatePredicate({ fact_changed: FACT }, dec.deps, cur, withFact("current"))).toBe("not_fired");
    expect(evaluatePredicate({ fact_changed: FACT }, dec.deps, cur, withFact("stale"))).toBe("fired");
    expect(evaluatePredicate({ fact_changed: FACT }, dec.deps, cur, withFact("conflict"))).toBe("fired");
    expect(evaluatePredicate({ fact_changed: FACT }, dec.deps, cur, withFact("unavailable"))).toBe("not_evaluated");
    // Freshness is judged before the digests: a conflict or a stale fact fires with unchanged digests, an unreachable page is not_evaluated.
    const same = (freshness: string) => evaluatePredicate({ fact_changed: FACT }, dec.deps, dec.deps, model({}, { ...fact("old"), freshness } as unknown as SourceFact));
    expect(same("current")).toBe("not_fired");
    expect(same("conflict")).toBe("fired");
    expect(same("stale")).toBe("fired");
    expect(same("unavailable")).toBe("not_evaluated");
  });
});

describe("computeImpacts: attribution, baseline and IDs", () => {
  const result = (status: string, subject: string) =>
    ({ rule: "d1.check-then-act", rule_version: 1, rule_kind: "heuristic", subject, status, inputs_digest: d(status) }) as unknown as CheckResult;
  const CODE = "kv.read:src/b.ts#f";
  const noWatch = { not_selected: [] } as Partial<Decision>;
  it("keeps a triaged subjectless status impact for the same subject and still reports a second subject", async () => {
    const dec = decision({ ...noWatch, deps: deps(), requirements: ["REQ-x"] });
    const m = model({ decisions: [dec] });
    const trigger = { rule_status_changed: { rule: "d1.check-then-act", from: "pass", to: "fail" } } as const;
    const subjectlessSalt = `${dec.id}\0${canonicalize(trigger)}\0${dec.id}\0null\0${d("fail")}`;
    const id = legacyId(makeId("IMP", sha256Hex(subjectlessSalt).slice(0, 12), subjectlessSalt));
    await (await openLedger(root)).write("ChangeImpact", {
      id, decision: dec.id, trigger, before: null, after: d("fail"), previous_reason: "r", remaining_concerns: [],
      verify_with: [], triage: "dismissed", notify: true,
    }, { expectRevision: null, actor: "human", now: NOW });
    await computeImpacts(root, m, NOW, [result("pass", dec.id), result("pass", "REQ-x")]);
    const impacts = await computeImpacts(root, m, NOW, [result("fail", dec.id), result("fail", "REQ-x")]);
    expect(impacts.map((i) => i.trigger)).toEqual([{ rule_status_changed: { ...trigger.rule_status_changed, subject: "REQ-x" } }]);
  });

  it.each([true, false])("reports a watched edit once across partial and complete scans (partial first: %s)", async (partialFirst) => {
    const watch = { code_changed: "src/**/*.tsx" };
    const oldFiles = { "src/a.tsx": d("old"), "src/b.tsx": d("same") };
    const dec = decision({
      deps: deps({ code: oldFiles, code_globs: { [watch.code_changed]: digest(oldFiles) } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const watchedFile = { path: "src/a.tsx", digest: d("edited") };
    const scan = (partial: boolean, added = false) => {
      const files = [watchedFile];
      const not_examined: Scope["not_examined"] = [];
      if (partial) not_examined.push({ item: "src/b.tsx", reason: "parser_crash" });
      else files.push({ path: "src/b.tsx", digest: d("same") });
      if (added) files.push({ path: "src/new.tsx", digest: d("new") });
      return model({ decisions: [dec], code: { ...model().code, files, scope: { examined: files.map((f) => f.path), not_examined } } });
    };
    expect(await computeImpacts(root, scan(partialFirst), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
    expect(await computeImpacts(root, scan(!partialFirst), NOW)).toEqual([]);
    expect(await computeImpacts(root, scan(false, true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
  });

  it("keeps a pre-upgrade code impact written during a partial scan when only coverage recovers", async () => {
    const watch = { code_changed: "src/**/*.tsx" };
    const oldFiles = { "src/a.tsx": d("old") };
    const newFiles = { "src/a.tsx": d("edited") };
    const baseline = digest(oldFiles);
    const dec = decision({
      deps: deps({ code: oldFiles, code_globs: { [watch.code_changed]: baseline } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const before = digest({ scan: baseline, dependencies: oldFiles });
    const after = digest({ scan: null, dependencies: newFiles });
    const salt = `${dec.id}\0${canonicalize(watch)}\0${before}\0${after}`;
    await (await openLedger(root)).write("ChangeImpact", {
      id: makeId("IMP", sha256Hex(salt).slice(0, 12), salt), decision: dec.id, trigger: watch, before, after,
      previous_reason: "r", remaining_concerns: [], verify_with: [], triage: "dismissed", notify: true,
    }, { expectRevision: null, actor: "human", now: NOW });
    const m = model({ decisions: [dec], code: { ...model().code, files: [{ path: "src/a.tsx", digest: newFiles["src/a.tsx"] }] } });
    expect(await computeImpacts(root, m, NOW)).toEqual([]);
  });

  it("R3-1/R3-3 keeps a dismissed four-character notice for an older digest pair", async () => {
    const watch = { code_changed: "src/**/*.tsx" };
    const oldFiles = { "src/a.tsx": d("old") };
    const newFiles = { "src/a.tsx": d("edited") };
    const baseline = digest(oldFiles);
    const dec = decision({
      deps: deps({ code: oldFiles, code_globs: { [watch.code_changed]: baseline } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const before = digest({ scan: baseline, dependencies: oldFiles });
    const after = digest({ scan: null, dependencies: newFiles });
    const salt = `${dec.id}\0${canonicalize(watch)}\0${before}\0${after}`;
    await (await openLedger(root)).write("ChangeImpact", {
      id: legacyId(makeId("IMP", sha256Hex(salt).slice(0, 12), salt)), decision: dec.id, trigger: watch, before, after,
      previous_reason: "r", remaining_concerns: [], verify_with: [], triage: "dismissed", notify: true,
    }, { expectRevision: null, actor: "human", now: NOW });
    const m = model({ decisions: [dec], code: { ...model().code, files: [{ path: "src/a.tsx", digest: newFiles["src/a.tsx"] }] } });
    expect(await computeImpacts(root, m, NOW)).toEqual([]);
  });

  it("R3-2 keeps one notice for a code-key edit when scan coverage changes", async () => {
    const watch = { code_changed: "src/**/*.tsx" };
    const path = "src/a.tsx";
    const key = "kv.flag-read:src/a.tsx#read";
    const dec = decision({
      deps: deps({ code: { [key]: d("old") }, code_globs: { [watch.code_changed]: digest({ [path]: d("old") }) } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const code = { files: [{ path, digest: d("edited") }], facts: [{ key }] as Model["code"]["facts"], scope: { examined: [path], not_examined: [] } };
    expect(await computeImpacts(root, model({ decisions: [dec], code: { ...model().code, ...code } }), NOW)).toHaveLength(1);
    const scope: Scope = { examined: [path], not_examined: [{ item: "src/b.tsx", reason: "parser_crash" }] };
    expect(await computeImpacts(root, model({ decisions: [dec], code: { ...model().code, ...code, scope } }), NOW)).toEqual([]);
  });

  it("keeps one notice for a watched deletion when scan coverage recovers, and still reports a membership change", async () => {
    const watch = { code_changed: "src/**/*.tsx" };
    const oldFiles = { "src/deleted.tsx": d("old"), "src/keep.tsx": d("same") };
    const dec = decision({
      deps: deps({ code: oldFiles, code_globs: { [watch.code_changed]: digest(oldFiles) } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const scan = (partial: boolean, added = false) => {
      const files = [{ path: "src/keep.tsx", digest: d("same") }, ...(added ? [{ path: "src/new.tsx", digest: d("new") }] : [])];
      const not_examined: Scope["not_examined"] = partial ? [{ item: "src/other.tsx", reason: "parser_crash" }] : [];
      return model({ decisions: [dec], code: { ...model().code, files, scope: { examined: files.map((f) => f.path), not_examined } } });
    };
    expect(await computeImpacts(root, scan(true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
    expect(await computeImpacts(root, scan(false), NOW)).toEqual([]);
    expect(await computeImpacts(root, scan(false, true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
  });

  it("keeps one notice when a scanned source and an unscanned test are both deleted before scan recovery", async () => {
    const watch = { code_changed: "**/*.tsx" };
    const scannedBaseline = { "src/deleted.tsx": d("old"), "src/keep.tsx": d("same") };
    const allDeps = { ...scannedBaseline, "test/removed.test.tsx": d("test") };
    const dec = decision({
      deps: deps({ code: allDeps, code_globs: { [watch.code_changed]: digest(scannedBaseline) } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const scan = (partial: boolean, added = false) => {
      const files = [{ path: "src/keep.tsx", digest: d("same") }, ...(added ? [{ path: "src/new.tsx", digest: d("new") }] : [])];
      const not_examined: Scope["not_examined"] = partial ? [{ item: "src/other.tsx", reason: "parser_crash" }] : [];
      return model({ decisions: [dec], code: { ...model().code, files, scope: { examined: files.map((f) => f.path), not_examined } } });
    };
    expect(await computeImpacts(root, scan(true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
    expect(await computeImpacts(root, scan(false), NOW)).toEqual([]);
    expect(await computeImpacts(root, scan(false, true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
  });

  it.each([
    ["with recorded unscanned_code (10 scanned + 2 unscanned deleted)", true],
    ["for a legacy decision whose unscanned tests come from obligations (8 scanned + 2 unscanned deleted)", false],
  ])("C5 deduplicates deletion notices across scan recovery regardless of count %s", async (_, recorded) => {
    const watch = { code_changed: "**/*.tsx" };
    const deletedSources = Object.fromEntries(Array.from({ length: recorded ? 10 : 8 }, (_, i) => [`src/deleted-${i}.tsx`, d(`old-${i}`)]));
    const scannedBaseline = { ...deletedSources, "src/keep.tsx": d("same") };
    const unscannedTests = { "test/a.test.tsx": d("test-a"), "test/b.test.tsx": d("test-b") };
    const allDeps = { ...scannedBaseline, ...unscannedTests };
    const obligations = Object.entries(unscannedTests).map(([file, file_digest], i) => ({
      id: `OBL-one-winner-${i}000`,
      candidate: "d1",
      statement: "Only one winner.",
      level: 1 as const,
      test: { runner: "vitest", file, file_digest, args: [] },
      negative_control: null,
      status: "open" as const,
      last_run: null,
      strength: "none" as const,
      reviewed_by_human: false,
    }));
    const dec = decision({
      obligations,
      deps: deps({
        code: allDeps,
        code_globs: { [watch.code_changed]: digest(scannedBaseline) },
        ...(recorded ? { unscanned_code: Object.keys(unscannedTests) } : {}),
      }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const scan = (partial: boolean, added = false) => {
      const files = [{ path: "src/keep.tsx", digest: d("same") }, ...(added ? [{ path: "src/new.tsx", digest: d("new") }] : [])];
      const not_examined: Scope["not_examined"] = partial ? [{ item: "src/other.tsx", reason: "parser_crash" }] : [];
      return model({ decisions: [dec], code: { ...model().code, files, scope: { examined: files.map((f) => f.path), not_examined } } });
    };
    expect(await computeImpacts(root, scan(true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
    expect(await computeImpacts(root, scan(false), NOW)).toEqual([]);
    expect(await computeImpacts(root, scan(false, true), NOW)).toMatchObject([{ trigger: watch, notify: true }]);
  });

  it.each([
    ["its own file", "src/sub/watched.ts", "parser_crash" as const],
    ["a parent directory", "src/sub", "other" as const],
    ["the repository root", ".", "too_large" as const],
  ])("never reports a watched path as absent while %s is not examined", async (_, item, reason) => {
    const watch = { code_changed: "src/sub/watched.ts" };
    const oldFiles = { "src/sub/watched.ts": d("old") };
    const dec = decision({
      deps: deps({ code: oldFiles, code_globs: { [watch.code_changed]: digest(oldFiles) } }),
      not_selected: [{ candidate: "x", state: "rejected", reason: "r", reconsider_when: [watch] }],
    });
    const m = model({ decisions: [dec], code: { ...model().code, scope: { examined: [], not_examined: [{ item, reason }] } } });
    const cur = await currentDeps(root, dec.deps, m);
    const absent = await absentWatchedPaths(root, dec, cur, m);
    expect(absent.size).toBe(0);
    expect(evaluatePredicate(watch, dec.deps, cur, m, absent)).toBe("not_evaluated");
  });

  it("a status change of a result about the decision's code key or requirement notifies, once per subject", async () => {
    const dec = decision({ ...noWatch, deps: deps({ code: { [CODE]: d("c") } }), requirements: ["REQ-x"] } as Partial<Decision>);
    const m = model({ decisions: [dec], code: { files: [{ path: "src/b.ts", digest: d("c") }], facts: [{ key: CODE }] } } as unknown as Partial<Model>, fact("old"));
    await computeImpacts(root, m, NOW, [result("pass", CODE), result("pass", "REQ-x")]);
    const imps = (await computeImpacts(root, m, NOW, [result("fail", CODE), result("fail", "REQ-x")])).filter((i) => "rule_status_changed" in i.trigger);
    expect(imps).toHaveLength(2);
    expect(imps.every((i) => i.notify)).toBe(true);
    const stored = await (await openLedger(root)).list("ChangeImpact");
    expect(stored.map((i) => i.trigger)).toEqual(expect.arrayContaining([
      { rule_status_changed: { rule: "d1.check-then-act", subject: CODE, from: "pass", to: "fail" } },
      { rule_status_changed: { rule: "d1.check-then-act", subject: "REQ-x", from: "pass", to: "fail" } },
    ]));
    const { c, out } = ctx();
    await changes([], c);
    expect(out()).toContain(CODE);
    expect(out()).toContain("REQ-x");
  });
  it("notifies again after a watched fact recovers and regresses with the same digests", async () => {
    const url = "https://developers.cloudflare.com/workers/platform/limits/";
    const both = fixtureFetcher({ [url]: "# Limits\n\n100 requests\n\n10 requests\n" });
    const ledger = await openLedger(root);
    const a = await addFact(ledger, both, { url, key: "test-limit", quote: "100 requests", claim: "100" }, NOW);
    await addFact(ledger, both, { url, key: "test-limit", quote: "10 requests", claim: "10" }, NOW);
    const dec = decision({
      deps: deps({ facts: { [a.id]: factDigest(a) } }),
      not_selected: [{ ...decision().not_selected[0]!, reconsider_when: [{ fact_changed: a.id }] }],
    });
    const watched = async (freshness: SourceFact["freshness"]) => {
      const f = (await ledger.read("SourceFact", a.id))!;
      expect(f.freshness).toBe(freshness);
      return model({ decisions: [dec], facts: new Map([[a.id, f]]) });
    };
    const [first] = await computeImpacts(root, await watched("conflict"), NOW);
    const { c } = ctx();
    expect(await change(["triage", first!.id, "--verdict", "still-valid"], c)).toBe(0);
    await syncFacts(ledger, fixtureFetcher({}), NOW);
    expect(await computeImpacts(root, await watched("unavailable"), NOW)).toEqual([]);
    await syncFacts(ledger, both, NOW);
    expect(await computeImpacts(root, await watched("conflict"), NOW)).toEqual([]);
    await syncFacts(ledger, fixtureFetcher({ [url]: "# Limits\n\n100 requests\n" }), NOW);
    await watched("current");
    // No changes run observed the recovery. Source sync already recorded it.
    await syncFacts(ledger, both, NOW);
    const [again] = await computeImpacts(root, await watched("conflict"), NOW);
    expect(again).toMatchObject({ notify: true, triage: "open", before: first!.before, after: first!.after });
    expect(again!.id).not.toBe(first!.id);
    expect(await computeImpacts(root, await watched("conflict"), NOW)).toEqual([]);
  });
  it("a failed run keeps the old rule-status baseline, so the retry still reports the change", async () => {
    const m = model({}, fact("old"));
    await computeImpacts(root, m, NOW, [result("pass", "DEC-booking-1234")]);
    const broken = { ...decision(), deps: undefined } as unknown as Decision;
    await expect(computeImpacts(root, model({ decisions: [broken, decision()] }, fact("old")), NOW, [result("fail", "DEC-booking-1234")])).rejects.toThrow();
    const again = await computeImpacts(root, m, NOW, [result("fail", "DEC-booking-1234")]);
    expect(again.filter((i) => "rule_status_changed" in i.trigger)).toHaveLength(1);
  });
  it("a notice for a fact that goes into conflict is not lost to the silent record of its earlier context-only change", async () => {
    const withFact = (freshness: string) => model({}, { ...fact("new"), freshness } as unknown as SourceFact);
    const [quiet] = await computeImpacts(root, withFact("current"), NOW);
    expect(quiet).toMatchObject({ notify: false });
    const [loud] = await computeImpacts(root, withFact("conflict"), NOW);
    expect(loud).toMatchObject({ notify: true, trigger: { fact_changed: FACT } });
    expect(loud!.id).not.toBe(quiet!.id);
  });
  it("a silent record for a file whose name has glob syntax keeps before and after apart, and is not covered by a sibling's match", async () => {
    const odd = "src/routes/[id].ts";
    const dec = decision({ ...noWatch, deps: deps({ code: { [odd]: d("1") } }) } as Partial<Decision>);
    const m = (digestOfFile: string) => model({ decisions: [dec], code: { files: [{ path: odd, digest: d(digestOfFile) }], facts: [] } } as unknown as Partial<Model>, fact("old"));
    const [first] = await computeImpacts(root, m("2"), NOW);
    expect(first!.before).not.toBe(first!.after);
    const [second] = await computeImpacts(root, m("3"), NOW);
    expect(second!.id).not.toBe(first!.id);
  });
  it("changes lists the triage Action with a --verdict placeholder", async () => {
    await computeImpacts(root, model(), NOW);
    const { c, out } = ctx();
    await changes(["--repo", join(base, "repo"), "--json"], c);
    const triage = JSON.parse(out()).actions.find((a: { kind: string }) => a.kind === "triage_change");
    expect(triage.do.argv).toContain("--verdict");
  });
});

describe("suppressions: stored file", () => {
  const m = model();
  const input = { decision: "DEC-booking-1234", reason: "r", until: "2026-12-20" };
  it("requires confirmation again after an observed deletion, even if the original bytes return", async () => {
    await addSuppression(root, input, m, NOW);
    const bodyPath = join(root.root, "suppressions.json");
    const original = await readFile(bodyPath);
    await rm(bodyPath);
    expect(await readSuppressions(root)).toEqual([]);
    await writeFile(bodyPath, original);
    await expect(readSuppressions(root)).rejects.toMatchObject({ code: "E_VALIDATION", infos: [expect.objectContaining({ got: "unsealed" })] });
  });

  it.each(["before the body", "after the body"])("recovers a suppression write interrupted %s", async (phase) => {
    const first = await addSuppression(root, input, m, NOW);
    const second = { ...input, reason: "second" };
    const bodyPath = join(root.root, "suppressions.json");
    const atomicWrite = paths.writeFileAtomic;
    let bodyWritten = false;
    const spy = vi.spyOn(paths, "writeFileAtomic").mockImplementation(async (file, ...args) => {
      if ((file === bodyPath && phase === "before the body") || (bodyWritten && phase === "after the body")) throw new Error("interrupted");
      await atomicWrite(file, ...args);
      if (file === bodyPath) bodyWritten = true;
    });
    try {
      if (phase === "before the body") {
        await expect(addSuppression(root, second, m, NOW)).rejects.toThrow("interrupted");
      } else {
        await expect(addSuppression(root, second, m, NOW)).resolves.toMatchObject({ reason: "second" });
        expect((await readSuppressions(root)).map((s) => s.reason)).toEqual(["r", "second"]);
      }
    } finally {
      spy.mockRestore();
    }
    const read = await readSuppressions(root);
    expect(read[0]).toEqual(first);
    expect(read.map((s) => s.reason)).toEqual(phase === "after the body" ? ["r", "second"] : ["r"]);
    await addSuppression(root, second, m, NOW);
    expect((await readSuppressions(root)).map((s) => s.reason)).toEqual(["r", "second"]);
  });
  it("seals each state directory for the same repository independently", async () => {
    const alternate = await resolveStateRoot({ repo: root.repo, stateDir: join(root.home, "alternate") });
    await addSuppression(root, input, m, NOW);
    await addSuppression(alternate, { ...input, reason: "alternate" }, m, NOW);
    expect((await readSuppressions(root)).map((s) => s.reason)).toEqual(["r"]);
    expect((await readSuppressions(alternate)).map((s) => s.reason)).toEqual(["alternate"]);
  });
  it("keeps both additions when people update the same store concurrently", async () => {
    await Promise.all([
      addSuppression(root, input, m, NOW),
      addSuppression(root, { ...input, reason: "second" }, m, NOW),
    ]);
    expect((await readSuppressions(root)).map((s) => s.reason).sort()).toEqual(["r", "second"]);
  });
  it("refuses a file edited by hand, one without a decision or fact, and one past the 90-day cap", async () => {
    await addSuppression(root, input, m, NOW);
    const path = join(root.root, "suppressions.json");
    const list = JSON.parse(await readFile(path, "utf8")).suppressions as Record<string, unknown>[];
    await writeFile(path, JSON.stringify({ suppressions: [{ ...list[0], expires_at: "2026-12-21" }] }));
    await expect(readSuppressions(root)).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(addSuppression(root, input, m, NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect((await notifyingImpacts(root, m, NOW)).suppressionsInvalid).toBe(true);
  });
  it("the schema itself rejects an entry that names nothing or ends past the cap", async () => {
    const { Suppression } = await import("../../src/changes/suppress.ts");
    const base0 = { id: "sup-0123456789ab", reason: "r", created_at: NOW, expires_at: "2026-12-20" };
    expect(Suppression.safeParse(base0).success).toBe(false);
    expect(Suppression.safeParse({ ...base0, decision: "DEC-booking-1234", expires_at: "2099-01-01" }).success).toBe(false);
    expect(Suppression.safeParse({ ...base0, decision: "DEC-booking-1234" }).success).toBe(true);
  });
  it("drops expired entries when it writes", async () => {
    await addSuppression(root, input, m, NOW);
    await addSuppression(root, { ...input, reason: "later", until: "2027-01-20" }, m, "2027-01-10T00:00:00.000Z");
    expect((await readSuppressions(root)).map((s) => s.reason)).toEqual(["later"]);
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
  it("protects email and account IDs when previewing legacy suppression reasons without changing the store", async () => {
    const contact = ["fixture", "example.invalid"].join("@");
    const configured = sha256Hex("configured").slice(0, 32);
    const explicit = sha256Hex("labelled").slice(0, 32);
    await writeFile(join(root.repo, "wrangler.jsonc"), JSON.stringify({ name: "fixture", main: "src/index.ts", account_id: configured }));
    const reason = "contact " + contact + " account_id=" + explicit + " project " + configured;
    const entry = { id: "sup-0123456789ab", fact: FACT, reason, created_at: NOW, expires_at: "2026-12-20" };
    const plain = { ...entry, id: "sup-0123456789ac", reason: "one\ttwo  three\nnext" };
    const text = JSON.stringify({ suppressions: [entry, plain] });
    const file = join(root.root, "suppressions.json");
    await mkdir(root.root, { recursive: true });
    await writeFile(file, text);
    const tty = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
    try {
      const { c, out } = ctx();
      expect(await suppress(["migrate", "--json"], c)).toBe(4);
      const preview = JSON.parse(out());
      const shown = preview.untrusted.map((u: { text: string }) => u.text).join("");
      for (const privateText of [contact, explicit, configured]) expect(shown.includes(privateText)).toBe(false);
      expect(shown).toContain("contact <redacted> account_id=<account> project <account>");
      expect(shown).toContain(JSON.stringify(plain));
      expect(preview.results[0].digest).toBe(digestText(text));
      expect(digestText(await readFile(file, "utf8"))).toBe(preview.results[0].digest);
    } finally {
      tty.mockRestore();
    }
  });

  it("protects split credentials before escaping and keeps repeated migration fragments in order", async () => {
    const key = sha256Hex("legacy fixture").slice(0, 40);
    const reason = "x".repeat(410) + " Bearer " + key.slice(0, 20) + "\t" + key.slice(20);
    const entry = { id: "sup-0123456789ab", fact: FACT, reason, created_at: NOW, expires_at: "2026-12-20" };
    await mkdir(root.root, { recursive: true });
    await writeFile(join(root.root, "suppressions.json"), JSON.stringify({ suppressions: [entry] }));
    const tty = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
    try {
      const { c, out } = ctx();
      expect(await suppress(["migrate", "--json"], c)).toBe(4);
      const rows = JSON.parse(out()).untrusted as { source: string; text: string }[];
      expect(out().includes(key.slice(-10))).toBe(false);
      expect(new Set(rows.map((r) => r.source)).size).toBe(rows.length);
      expect(rows.map((r) => r.text).join("")).toBe(JSON.stringify({ ...entry, reason: "x".repeat(410) + " Bearer <redacted>" }));
    } finally {
      tty.mockRestore();
    }
  });

  it.each(["text", "json"])("redacts a credential before splitting the migration preview (%s)", async (format) => {
    const prefix = "cfut_";
    const suffix = "Xy".repeat(20);
    const entry = { id: "sup-0123456789ab", fact: FACT, reason: "", created_at: NOW, expires_at: "2026-12-20" };
    // Split inside the fixture token with the original 140-character projection.
    const padding = 130 - (JSON.stringify(entry).indexOf('"reason":"') + '"reason":"'.length);
    entry.reason = `${"x".repeat(padding - 1)} ${prefix}${suffix}`;
    await mkdir(root.root, { recursive: true });
    await writeFile(join(root.root, "suppressions.json"), JSON.stringify({ suppressions: [entry] }));
    const tty = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
    try {
      const { c, out } = ctx();
      expect(await suppress(format === "json" ? ["migrate", "--json"] : ["migrate"], c)).toBe(4);
      expect(out().includes(prefix)).toBe(false);
      expect(out().includes(suffix.slice(-20))).toBe(false);
      expect(out()).toContain("<redacted>");
    } finally {
      tty.mockRestore();
    }
  });

  it("continues looking for local impacts while an unreadable registry blocks account evidence", async () => {
    const snapshot = {
      kind: "AccountSnapshot" as const, taken_at: NOW, transport: "fixture" as const, cf_version: null, profile: null,
      identity_consistent: true, account: { label: "main", hash: d("fixture account") }, resources: [], operations: [],
    };
    await saveAccountSnapshot(root, { ...snapshot, id: "SNAP-account-01234567", digest: accountDigest(snapshot) });
    await writeFile(join(root.home, "registry.json"), "{broken");
    const { c, out } = ctx();
    expect(await changes(["--json"], c)).toBe(4);
    const env = JSON.parse(out());
    expect(env.results.at(-1)).toMatchObject({ directory: { status: "unavailable" } });
    expect(env.actions).toContainEqual(expect.objectContaining({ why: { template: "account_registry_unreadable", params: {} } }));
    expect(env.summary).toContain("rule status comparison deferred");
  });

  it("allows a terminal to review and confirm the exact contents of an unsealed suppression store", async () => {
    const body = join(root.root, "suppressions.json");
    await mkdir(root.root, { recursive: true });
    const legacy = { id: "sup-0123456789ab", fact: FACT, reason: "review this legacy reason", created_at: NOW, expires_at: "2026-12-20" };
    const text = JSON.stringify({ suppressions: [legacy] });
    await writeFile(body, text);
    await expect(readSuppressions(root)).rejects.toMatchObject({ code: "E_VALIDATION" });
    const off = ctx();
    expect(await suppress(["migrate", "--confirm-digest", digestText(text), "--json"], off.c)).not.toBe(0);
    expect(JSON.parse(off.out()).errors[0].code).toBe("E_NEEDS_TTY");

    const tty = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
    try {
      const preview = ctx();
      expect(await suppress(["migrate", "--json"], preview.c)).toBe(4);
      const env = JSON.parse(preview.out());
      expect(JSON.stringify(env.results)).not.toContain(legacy.reason);
      expect(JSON.stringify(env.untrusted)).toContain(legacy.reason);
      expect(env.actions[0].do.argv).toEqual(["flareplan", "suppress", "migrate", "--confirm-digest", digestText(text)]);
      await expect(readSuppressions(root)).rejects.toMatchObject({ code: "E_VALIDATION" });

      await writeFile(body, text.replace("legacy reason", "modified reason"));
      expect(await suppress(["migrate", "--confirm-digest", digestText(text), "--json"], ctx().c)).not.toBe(0);
      await expect(readSuppressions(root)).rejects.toMatchObject({ code: "E_VALIDATION" });

      const future = JSON.stringify({ suppressions: [{ ...legacy, created_at: "2099-01-01T00:00:00.000Z", expires_at: "2099-01-02" }] });
      await writeFile(body, future);
      const invalid = ctx();
      expect(await suppress(["migrate", "--confirm-digest", digestText(future), "--json"], invalid.c)).not.toBe(0);
      expect(JSON.parse(invalid.out()).errors[0].got).toBe("future_creation");

      await writeFile(body, text);
      expect(await suppress(["migrate", "--confirm-digest", digestText(text), "--json"], ctx().c)).toBe(0);
      expect(await readSuppressions(root)).toEqual([legacy]);
    } finally {
      tty.mockRestore();
    }
  });

  it("never repeats home-directory scope flags in suppress migrate output while preserving relative flags", async () => {
    const synthHome = join(base, "synth-home");
    const homeRepo = join(synthHome, "my-repo");
    const homeState = join(synthHome, ".flareplan", "state");
    const relState = join(base, "repo", ".flareplan");
    await cp(fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url)), homeRepo, { recursive: true });
    await mkdir(homeState, { recursive: true });
    await mkdir(relState, { recursive: true });
    const legacy = { id: "sup-0123456789ab", fact: FACT, reason: "review this legacy reason", created_at: NOW, expires_at: "2026-12-20" };
    const text = JSON.stringify({ suppressions: [legacy] });
    await writeFile(join(homeState, "suppressions.json"), text);
    await writeFile(join(relState, "suppressions.json"), text);

    const prevFpHome = process.env.FLAREPLAN_HOME;
    const tty = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
    setHome(synthHome);
    try {
      process.env.FLAREPLAN_HOME = join(synthHome, ".flareplan");
      const jsonHome = ctx({ cwd: base });
      expect(await suppress(["migrate", "--repo", homeRepo, "--state-dir", homeState, "--json"], jsonHome.c)).toBe(4);
      expect(jsonHome.out()).not.toContain(homeRepo);
      expect(jsonHome.out()).not.toContain(homeState);
      const env = JSON.parse(jsonHome.out());
      expect(env.actions[0].why.template).toBe("suppress.confirm_migration");
      expect(env.actions[0].do.argv).toEqual([
        "flareplan", "suppress", "migrate", "--confirm-digest", digestText(text),
        "--repo=<the original --repo value>",
        "--state-dir=<the original --state-dir value>",
      ]);

      const textHome = ctx({ cwd: base });
      expect(await suppress(["migrate", "--repo", homeRepo, "--state-dir", homeState], textHome.c)).toBe(4);
      expect(textHome.out()).not.toContain(homeRepo);
      expect(textHome.out()).not.toContain(homeState);
      expect(textHome.out()).toContain("--repo=<the original --repo value>");
      expect(textHome.out()).toContain("--state-dir=<the original --state-dir value>");

      const jsonRel = ctx({ cwd: base });
      expect(await suppress(["migrate", "--repo", "repo", "--state-dir", "repo/.flareplan", "--json"], jsonRel.c)).toBe(4);
      const relEnv = JSON.parse(jsonRel.out());
      expect(relEnv.actions[0].do.argv).toEqual([
        "flareplan", "suppress", "migrate", "--confirm-digest", digestText(text),
        "--repo=repo",
        "--state-dir=repo/.flareplan",
      ]);

      const textRel = ctx({ cwd: base });
      expect(await suppress(["migrate", "--repo", "repo", "--state-dir", "repo/.flareplan"], textRel.c)).toBe(4);
      expect(textRel.out()).toContain("--repo=repo");
      expect(textRel.out()).toContain("--state-dir=repo/.flareplan");
    } finally {
      process.env.FLAREPLAN_HOME = prevFpHome;
      setHome(null);
      tty.mockRestore();
    }
  });

  it("never repeats scope flags that spell a home path through parent traversal in suppress migrate", async () => {
    const home = join(base, "Users", "alice");
    const homeRepo = join(home, "repo");
    const homeState = join(home, ".flareplan", "state");
    await cp(fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url)), homeRepo, { recursive: true });
    await mkdir(homeState, { recursive: true });
    await mkdir(join(base, "tmp"), { recursive: true });
    const legacy = { id: "sup-0123456789ab", fact: FACT, reason: "review this legacy reason", created_at: NOW, expires_at: "2026-12-20" };
    const text = JSON.stringify({ suppressions: [legacy] });
    await writeFile(join(homeState, "suppressions.json"), text);

    const spelledRepo = `${base}/tmp/../Users/alice/repo`;
    const spelledState = `${base}/tmp/../Users/alice/.flareplan/state`;
    const prevFpHome = process.env.FLAREPLAN_HOME;
    const tty = vi.spyOn(process, "stdin", "get").mockReturnValue(Object.assign(Object.create(process.stdin), { isTTY: true }));
    setHome(home);
    try {
      process.env.FLAREPLAN_HOME = join(home, ".flareplan");
      for (const extra of [["--json"], []]) {
        const run = ctx({ cwd: base });
        expect(await suppress(["migrate", "--repo", spelledRepo, "--state-dir", spelledState, ...extra], run.c)).toBe(4);
        expect(run.out()).not.toContain(spelledRepo);
        expect(run.out()).not.toContain(spelledState);
        expect(run.out()).toContain("--repo=<the original --repo value>");
        expect(run.out()).toContain("--state-dir=<the original --state-dir value>");
      }
    } finally {
      process.env.FLAREPLAN_HOME = prevFpHome;
      setHome(null);
      tty.mockRestore();
    }
  });

  it("suppress add refuses without a terminal", async () => {
    const { c, out } = ctx();
    const exit = await suppress(["add", "--decision", "DEC-x-0000", "--reason", "r", "--until", "2026-12-20", "--json"], c);
    expect(exit).not.toBe(0);
    expect(JSON.parse(out()).errors[0].code).toBe("E_NEEDS_TTY");
  });
  it("suppress add on a terminal stores a record from the flags", async () => {
    const real = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    try {
      const factId = [...(await loadModel(root, { now: NOW })).facts.keys()][0]!;
      const { c, out } = ctx();
      const exit = await suppress(["add", "--fact", factId, "--reason", "known", "--until-fact-changes", "--repo", join(base, "repo"), "--json"], c);
      expect(exit).toBe(0);
      const stored = await readSuppressions(root);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ fact: factId, reason: "known" });
      expect(stored[0]!.until_fact_changes?.fact).toBe(factId);
      expect(JSON.parse(out()).results[0].id).toBe(stored[0]!.id);
    } finally {
      if (real) Object.defineProperty(process.stdin, "isTTY", real);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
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
    // 4 covers both an open triage and an unreachable Directory; the fetch_source Action tells them apart.
    expect(exit).toBe(4);
    expect(env.results.at(-1).directory).toEqual({ status: "unavailable", reason: "http_status", basis: "catalog" });
    expect(env.actions.some((a: { kind: string }) => a.kind === "fetch_source")).toBe(true);
  });
  it("changes lists new Directory products with names only in untrusted[]", async () => {
    const body = await readFile(fileURLToPath(new URL("../../fixtures/docs/directory.md", import.meta.url)), "utf8");
    const { c, out } = ctx({ fetcher: async (u) => ({ status: 200, contentType: "text/markdown", body, finalUrl: u.href }) });
    await changes(["--repo", join(base, "repo"), "--json"], c);
    const env = JSON.parse(out());
    const res = env.results.at(-1);
    expect(res.directory).toEqual({ status: "ok", basis: "catalog" });
    expect(res.unclassified_products.length).toBeGreaterThan(0);
    // results carry slugs only; the third-party names live in untrusted[]
    expect(env.untrusted).toHaveLength(res.unclassified_products.length);
    expect(res.unclassified_products.every((p: unknown) => typeof p === "string")).toBe(true);
    for (const u of env.untrusted) {
      expect(JSON.stringify(env.actions)).not.toContain(u.text);
    }
  });
});
