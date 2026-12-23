import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountDigest } from "../../src/collect/account/inventory.ts";
import { saveAccountSnapshot } from "../../src/collect/account/store.ts";
import { loadModel } from "../../src/core/engine.ts";
import { makeId } from "../../src/core/ids.ts";
import { acceptance, applyJudgments, buildPacket } from "../../src/protocol/packet.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { reviewProposal } from "../../src/protocol/review.ts";
import type { CodeSnapshot } from "../../src/core/schema/code.ts";
import { Decision, Requirement, type SourceFact } from "../../src/core/schema/records.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { staleCodeDeps } from "../../src/rules/heuristic-support.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, KV_SUBJECT, NOW, run as runCli, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";
import { account, codeUsing, model, seed, withOp } from "./deterministic-model.ts";

const base = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"));
type Ref = Decision["candidates"][number]["claims"][number]["evidence"][number];
// The evidence goes on the selected candidate: what a decision relies on (decision 13 treats a candidate not selected apart).
const decision = (evidence: Ref[]) => {
  const d = Decision.parse(base);
  return { ...d, candidates: [{ ...d.candidates[0]!, key: d.selected, claims: [{ ...d.candidates[0]!.claims[0]!, evidence }] }], judgments: [] };
};
const run = (evidence: Ref[], over: Parameters<typeof model>[0] = {}) => evidenceIntegrity.evaluate(model({ code: codeUsing(["BOOKINGS"]), ...over, decisions: [decision(evidence)] }));
const inSnapshot = `${account.id}:kv_namespace/00000000000000000000000000000001`;

describe("evidence.integrity (spec §9.2)", () => {
  it.each([
    ["r2", "object-event-notifications", "SF-r2-notification-action", "queues", "async-messaging", "SF-row-queues"],
    ["web-search", "public-web-search", "SF-public-web-search", "ai-gateway", "web-search-routing", "SF-search-through-gateway"],
  ])("checks evidence for both sides of the required %s integration", (primary, capability, source, dependency, duty, fact) => {
    const req = Requirement.parse(JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Requirement.json", import.meta.url)), "utf8")));
    req.input.capabilities = [capability];
    const d = decision([{ fact: source }]);
    const selected = d.candidates[0]!;
    selected.products = [primary];
    const claim = selected.claims[0]!;
    claim.verdict = "supports";
    const m = model({ catalog: loadCatalog(), requirements: [req], decisions: [d] });
    const judge = () => acceptance({ about: { candidate: d.selected, requirement: req.id }, evidence: claim.evidence.filter(e => "fact" in e),
      reasoning: "Check the components used by this integration.", verdict: "supports" }, selected, m);
    const packet = () => buildPacket(d, d.selected, m);
    const evaluate = () => evidenceIntegrity.evaluate(m)[0]!;
    const initial = packet();
    const extra = { requirement: req.id, capability: duty, required_by: capability, product: dependency };
    expect(initial.packet.capability_facts).toContainEqual({ ...extra, fact_ids: [] });
    expect(judge()).toEqual({ accepted: false, reason: "no_capability_fact:" + duty });
    expect(evaluate()).toMatchObject({ status: "unknown", actions: [{ why: { template: "selected_dependency_unverified" } }] });
    claim.evidence.push({ fact });
    expect(evaluate().status).toBe("unknown");
    expect(judge().accepted).toBe(false);
    selected.products.push(dependency);
    expect(packet().id).not.toBe(initial.id);
    expect(packet().packet.capability_facts).toContainEqual({ ...extra, fact_ids: expect.arrayContaining([fact]) });
    expect(evaluate().status).toBe("pass");
    expect(judge().accepted).toBe(true);
    claim.evidence = [{ fact }];
    expect(evaluate().status).toBe("unknown");
    expect(judge().reason).toBe("no_capability_fact:" + capability);
    claim.evidence = [{ fact: source }];
    expect(evaluate().status).toBe("unknown");
    expect(judge().reason).toBe("no_capability_fact:" + duty);
    req.input.priority = "should";
    expect(evaluate().status).toBe("pass");
    expect(judge().accepted).toBe(true);
  });

  it.each(["set_aside", "retired"] as const)("declines a %s fact even if its stored freshness still says current", kind => {
    const id = "SF-kv-no-atomic";
    const d = decision([{ fact: id }]);
    const req = Requirement.parse(JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Requirement.json", import.meta.url)), "utf8")));
    const m = model({ requirements: [req] });
    const evidence = { at: NOW, reason: "A reviewer removed this reference.", ...(kind === "set_aside" ? { kept: "SF-row-queues" } : {}) };
    m.facts.set(id, { ...seed.get(id)!, freshness: "current", [kind]: evidence });
    expect(acceptance({ about: { candidate: d.selected, requirement: req.id }, evidence: [{ fact: id }],
      reasoning: "Check for a conflict.", verdict: "contradicts" }, d.candidates[0]!, m))
      .toEqual({ accepted: false, reason: "fact_not_current:" + id });
  });

  it("keeps a current quote with a changed context open until a person reviews it", () => {
    const id = "SF-d1-conditional-update";
    const facts = new Map(seed);
    facts.set(id, { ...facts.get(id)!, needs_review: true });
    const [result] = run([{ fact: id }], { facts });
    expect(result).toMatchObject({
      status: "unknown", freshness: "current",
      actions: [{ actor: "user", do: { argv: ["flareplan", "facts", "review", id] } }],
    });
    expect(run([{ fact: id }])[0]?.status).toBe("pass");
  });

  it("rechecks accepted support for a selected project must without treating other judgments as accepted support", () => {
    const req = Requirement.parse(JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Requirement.json", import.meta.url)), "utf8")));
    req.input.capabilities = ["project-isolation"];
    const d: Decision = decision([{ fact: "SF-kv-no-atomic" }]);
    d.candidates[0]!.claims[0]!.verdict = "insufficient";
    const judgment: Decision["judgments"][number] = {
      about: { requirement: req.id, candidate: d.selected }, verdict: "supports", reasoning: "The source describes isolation.",
      evidence: [{ fact: "SF-kv-no-atomic" }], accepted: true, reason: null,
    };
    const evaluate = () => evidenceIntegrity.evaluate(model({ requirements: [req], decisions: [d] }))[0]!;
    d.judgments = [{ ...judgment, accepted: false }];
    expect(evaluate().status).toBe("pass");
    d.judgments = [judgment];
    expect(evaluate()).toMatchObject({ status: "unknown", freshness: "current", actions: [{ why: { template: "selected_project_capability_unverified" } }] });
    req.input.priority = "should";
    expect(evaluate().status).toBe("pass");
  });

  it("passes when every fact, code key and observation resolves", () => {
    expect(run([{ fact: "SF-kv-no-atomic" }, { code: "env.use:src/index.ts#BOOKINGS" }, { observation: inSnapshot }])).toMatchObject([{ status: "pass", freshness: "current" }]);
  });

  it("fails a fact that is in neither the ledger nor the seed", () => {
    expect(run([{ fact: "SF-kv-made-up" }])).toMatchObject([{ status: "fail", severity: "high" }]);
  });

  it("fails a code key that is not in the code snapshot", () => {
    expect(run([{ code: "kv.op:src/x.ts#nowhere" }])).toMatchObject([{ status: "fail" }]);
  });

  it("fails an observation that the cited, current snapshot does not contain", () => {
    expect(run([{ observation: `${account.id}:kv_namespace/00000000000000000000000000000fff` }])).toMatchObject([{ status: "fail" }]);
  });

  it("is unknown, never fail, for an observation of a snapshot that is not loaded", () => {
    const other = "SNAP-account-0000:kv_namespace/00000000000000000000000000000001";
    // Another snapshot is loaded: inspecting again cannot bring the cited one back, so the Action re-cites the current one.
    expect(run([{ observation: other }])).toMatchObject([
      { status: "unknown", actions: [{ kind: "resolve_conflict", do: { argv: ["flareplan", "review", "<proposal.json>", "--rebase"] }, why: { params: { existing: expect.any(String), expect_revision: expect.stringMatching(/^sha256:/) } }, done_when: expect.stringContaining(account.id) }] }],
    );
    // None is loaded: taking one is the way out.
    expect(run([{ observation: inSnapshot }], { account: null })).toMatchObject([{ status: "unknown", actions: [{ kind: "refresh_snapshot" }] }]);
  });

  it.each([
    ["r2_bucket", "example-bucket"],
    ["d1_database", "example-db"],
    ["d1_database", "00000000-0000-0000-0000-000000000001"],
    ["queue", "example-queue"],
    ["do_namespace", "example-worker_SlotCoordinator"],
    ["worker", "example-worker"],
    ["worker_bindings", "example-worker"],
    ["kv_namespace", "example-title-1"],
  ])("resolves a %s observation named %s", (type, name) => {
    expect(run([{ observation: `${account.id}:${type}/${name}` }])).toMatchObject([{ status: "pass", evidence: [{ type: "observation", resource: `${type}/${name}` }] }]);
  });

  it("does not resolve a resource through a field that does not identify it", () => {
    for (const ref of ["constructor/x", "__proto__/x", "toString/x", "worker/worker", "worker/2026-01-01", "do_namespace/example-worker", "do_namespace/SlotCoordinator"]) {
      expect(run([{ observation: `${account.id}:${ref}` }])).toMatchObject([{ status: "fail" }]);
    }
  });

  it("is unknown, not fail, when the cited snapshot's listing for the type was not complete", () => {
    const absent = { observation: `${account.id}:r2_bucket/not-listed` };
    for (const status of ["denied", "partial", "skipped", "error"] as const) {
      expect(run([absent], { account: withOp("r2.buckets.list", status) })).toMatchObject([{ status: "unknown", actions: [{ kind: expect.any(String) }] }]);
    }
    expect(run([absent])).toMatchObject([{ status: "unknown" }]); // a complete listing covers one jurisdiction only
    expect(run([{ observation: `${account.id}:r2_bucket/example-bucket` }], { account: withOp("r2.buckets.list", "partial") })).toMatchObject([{ status: "pass" }]);
  });

  it("is unknown, not fail, for a code key in a file the scan did not examine", () => {
    const key = "kv.read-then-write:src/booking.ts#claimSlot";
    const code = { ...codeUsing(["BOOKINGS"]) };
    const scanned = { ...code, scope: { ...code.scope, not_examined: [{ item: "src/booking.ts", reason: "unsupported_syntax" as const }] } };
    expect(run([{ code: key }], { code: scanned })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", done_when: expect.stringContaining("src/booking.ts") }] }]);
    expect(run([{ code: key }])).toMatchObject([{ status: "fail" }]);
    expect(run([{ code: key }, { code: "kv.op:src/other.ts#x" }], { code: scanned })).toMatchObject([{ status: "fail" }]); // a missing key in an examined file still fails
  });

  it.each(["stale", "conflict", "unavailable"] as const)("is unknown with fetch_source when a cited fact is %s", (freshness) => {
    const facts = new Map(seed);
    facts.set("SF-kv-no-atomic", { ...seed.get("SF-kv-no-atomic")!, freshness });
    expect(run([{ fact: "SF-kv-no-atomic" }], { facts })).toMatchObject([{ status: "unknown", freshness, actions: [{ kind: "fetch_source", blocking: [expect.any(String)] }] }]);
  });

  it("a missing reference wins over a stale one", () => {
    const facts = new Map(seed);
    facts.set("SF-kv-no-atomic", { ...seed.get("SF-kv-no-atomic")!, freshness: "stale" });
    expect(run([{ fact: "SF-kv-no-atomic" }, { fact: "SF-kv-made-up" }], { facts })).toMatchObject([{ status: "fail" }]);
  });

  it("is unknown, not pass, for a decision that cites no evidence", () => {
    expect(run([])).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", why: { template: "decision_no_evidence" } }] }]);
  });

  // The fact a person kept may itself have gone stale, been retired or been set aside since: citing it would fail the
  // next check, so the Action names it only while it can be cited.
  it("names the kept fact for a set-aside one only while the kept fact can be cited", () => {
    const action = (kept: Partial<SourceFact> | null) => {
      const facts = new Map(seed);
      facts.set("SF-kv-no-atomic", { ...seed.get("SF-kv-no-atomic")!, freshness: "stale", set_aside: { at: NOW, kept: "SF-kv-last-write-wins", reason: "r" } });
      if (kept === null) facts.delete("SF-kv-last-write-wins");
      else facts.set("SF-kv-last-write-wins", { ...seed.get("SF-kv-last-write-wins")!, ...kept });
      return run([{ fact: "SF-kv-no-atomic" }], { facts })[0]!.actions.find((a) => a.why.template === "fact_set_aside")!;
    };
    expect(action({}).why.params).toMatchObject({ fact: "SF-kv-no-atomic", kept: "SF-kv-last-write-wins" });
    expect(action({}).done_when).toContain("with the fact that was kept");
    // Each unusable on its own account: stale, retired, set aside for yet another fact, or gone from the ledger.
    const unusable = [{ needs_review: true }, { freshness: "stale" as const }, { retired: { at: NOW, reason: "r" } }, { set_aside: { at: NOW, kept: "SF-d1-conditional-update", reason: "r" } }, null];
    for (const kept of unusable) {
      const a = action(kept);
      expect(a.why.params, JSON.stringify(kept)).not.toHaveProperty("kept");
      expect(a.done_when).toContain("with a current fact");
    }
  });
});

// Decision 13 (docs/superpowers/specs/2026-12-10-dogfood-decisions.md): implementing a decision removes the code the
// status quo it rejected cited. That is not an evidence error, but a key that never resolved still is.
describe("evidence.integrity after a decision is implemented", () => {
  const gone = "kv.read-then-write:src/booking.ts#claimSlot";
  const recorded = `sha256:${"a".repeat(64)}` as const;
  const twoCandidates = (opts: { rejected: Ref[]; selected?: Ref[]; deps?: Record<string, `sha256:${string}`>; judged?: Ref[]; judgedSelected?: Ref[] }) => {
    const d = decision(opts.selected ?? [{ fact: "SF-kv-no-atomic" }]);
    const picked = d.candidates[0]!;
    const quo = { ...picked, key: "status-quo", claims: [{ ...picked.claims[0]!, evidence: opts.rejected }] };
    const judge = (candidate: string, refs: Ref[] = []) =>
      refs.map((ev) => ({ about: { requirement: d.requirements[0]!, candidate }, verdict: "contradicts" as const, reasoning: "r", evidence: [ev], accepted: true, reason: null }));
    const judgments = [...judge("status-quo", opts.judged), ...judge(picked.key, opts.judgedSelected)];
    // The fixture records this key as resolved; a test that wants it recorded passes it in deps.
    const recordedCode = Object.fromEntries(Object.entries(d.deps.code).filter(([k]) => k !== gone));
    return { ...d, candidates: [picked, quo], selected: picked.key, judgments, deps: { ...d.deps, code: { ...recordedCode, ...(opts.deps ?? {}) } } } as Decision;
  };
  const check = (d: Decision, code = codeUsing(["BOOKINGS"])) => evidenceIntegrity.evaluate(model({ code, decisions: [d] }))[0]!;

  it("does not fail a code key only a candidate not selected cites, when it resolved as the decision was recorded", () => {
    const d = twoCandidates({ rejected: [{ code: gone }], deps: { [gone]: recorded } });
    const r = check(d);
    expect(r).toMatchObject({ status: "pass" });
    expect(r.message).toContain("are not found by the code scan");
    expect(r.message).toContain(gone);
    // The message says what the scan found, nothing more: an import rewritten to a path alias leaves the file unread
    // with the gap noted on the importing file only, and the key may still be there.
    const code = codeUsing(["BOOKINGS"]);
    const unreached = { ...code, files: code.files.filter((f) => f.path !== "src/booking.ts"), scope: { ...code.scope, not_examined: [...code.scope.not_examined, { item: "src/index.ts: @/booking", reason: "other" as const }] } };
    expect(check(d, unreached).message).toContain("are not found by the code scan");
    expect(check(d, unreached).message).not.toContain("changed after");
  });

  it("marks a message it had to cut, rather than cutting a key in two", () => {
    const keys = [1, 2, 3, 4, 5].map((i) => `kv.read-then-write:src/${"a".repeat(80)}${i}.ts#claimSlot`);
    const r = check(twoCandidates({ rejected: keys.map((code) => ({ code })), deps: Object.fromEntries(keys.map((k) => [k, recorded])) }));
    expect(r.status).toBe("pass");
    expect(r.message).toHaveLength(500);
    expect(r.message.endsWith("…")).toBe(true);
  });

  it("says in its first sentence how many keys it set aside as gone, so a cut list never hides them", () => {
    const missing = [1, 2, 3, 4, 5].map((i) => ({ code: `kv.read-then-write:src/handlers/reservations/booking-${i}.ts#confirmReservationAndNotify` }));
    const r = check(twoCandidates({ rejected: [{ code: gone }], selected: [...missing, { fact: "SF-kv-no-atomic" }], deps: { [gone]: recorded } }));
    expect(r.status).toBe("fail");
    expect(r.message.endsWith("…")).toBe(true); // control: the message was cut
    expect(r.message.split(". ")[0]).toBe("5 of 7 evidence references do not resolve, and 1 code keys only candidates not selected cite are not found by the code scan");
  });

  // review --judgments records no digest for a judgment's code key, so nothing shows it resolved when the decision
  // was recorded: only the claims of candidates not selected get the leniency.
  it("does not extend this to a key only a judgment about a candidate not selected cites", () => {
    expect(check(twoCandidates({ rejected: [{ fact: "SF-kv-no-atomic" }], judged: [{ code: gone }] }))).toMatchObject({ status: "fail" });
    // Even a digest put there by hand does not make the judgment's key the candidate's evidence.
    expect(check(twoCandidates({ rejected: [{ fact: "SF-kv-no-atomic" }], judged: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "fail" });
  });

  // When those keys are all the decision cites, nothing it cites resolves: that is not a pass.
  it("is unknown, not pass, when every reference is such a key", () => {
    const r = check(twoCandidates({ rejected: [{ code: gone }, { code: gone }], selected: [], deps: { [gone]: recorded } }));
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user", actor: "user", why: { template: "decision_no_live_evidence" } }] });
    expect(r.message).toContain("0 of 2 evidence references resolve");
    expect(r.message).toContain(gone);
    expect(r.actions[0]!.done_when).toContain("that resolves");
  });

  it("still fails a key a candidate not selected cites that never resolved", () => {
    expect(check(twoCandidates({ rejected: [{ code: gone }] }))).toMatchObject({ status: "fail" });
  });

  it("still fails a missing key the selected candidate cites, even one that resolved as the decision was recorded", () => {
    expect(check(twoCandidates({ rejected: [{ fact: "SF-kv-no-atomic" }], selected: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "fail" });
    // The same key cited by both: the selected candidate still relies on it.
    expect(check(twoCandidates({ rejected: [{ code: gone }], selected: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "fail" });
    // A judgment about the selected candidate relies on it as well.
    expect(check(twoCandidates({ rejected: [{ code: gone }], judgedSelected: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "fail" });
  });

  // The digest such a key keeps is history. Read as a live dependency, it left the decision's obligations stale for
  // good: an update keeps the digest, so no review could ever clear it.
  describe("in the staleness checks", () => {
    const none = { missing: [], changed: [], unexamined: [] };
    const stale = (d: Decision, code: CodeSnapshot = codeUsing(["BOOKINGS"])) => staleCodeDeps(model({ code, decisions: [d] }), d);
    const without = (code: CodeSnapshot, path: string) => ({ ...code, files: code.files.filter((f) => f.path !== path) });
    const quoOnly = twoCandidates({ rejected: [{ code: gone }], deps: { [gone]: recorded } });

    it("does not count it, whether its file changed or was deleted", () => {
      expect(stale(quoOnly)).toEqual(none);
      expect(stale(quoOnly, without(codeUsing(["BOOKINGS"]), "src/booking.ts"))).toEqual(none);
    });

    it("still counts it while the scan finds it, while the selected side cites it, and while its file is unexamined", () => {
      const changed = { ...none, changed: ["src/booking.ts"] };
      const code = codeUsing(["BOOKINGS"]);
      // Still in the code: the decision was made on it as recorded.
      expect(stale(quoOnly, { ...code, facts: [...code.facts, { ...code.facts[0]!, key: gone }] })).toEqual(changed);
      expect(stale(twoCandidates({ rejected: [{ code: gone }], selected: [{ code: gone }], deps: { [gone]: recorded } }))).toEqual(changed);
      expect(stale(twoCandidates({ rejected: [{ code: gone }], judgedSelected: [{ code: gone }], deps: { [gone]: recorded } }))).toEqual(changed);
      // A file the scan skipped says nothing about whether the key is gone.
      const skipped = { ...without(code, "src/booking.ts"), scope: { ...code.scope, not_examined: [...code.scope.not_examined, { item: "src/booking.ts", reason: "too_large" as const }] } };
      expect(stale(quoOnly, skipped)).toEqual({ ...none, unexamined: ["src/booking.ts"] });
    });
  });
});

it("keeps an unlisted R2 observation unknown when its jurisdiction is unspecified", () => {
  expect(run([{ observation: `${account.id}:r2_bucket/not-listed` }])).toMatchObject([
    { status: "unknown", actions: [{ kind: "resolve_conflict", done_when: expect.stringContaining("jurisdiction") }] },
  ]);
});

it("keeps worker settings outside the operation target unknown", () => {
  const template = account.operations[0]!;
  const targeted = { ...account, operations: [{ ...template, op: "workers.settings" as const, target: "worker-a" }] };
  expect(run([{ observation: `${account.id}:worker_bindings/worker-b` }], { account: targeted })).toMatchObject([
    { status: "unknown", actions: [{ kind: "resolve_conflict" }] },
  ]);
});

it("keeps an uncited code key unknown when the repository root could not be scanned", () => {
  const code = codeUsing([]);
  const skipped = { ...code, scope: { ...code.scope, not_examined: [{ item: ".", reason: "other" as const }] } };
  expect(run([{ code: "kv.op:src/claim.ts#claim" }], { code: skipped })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user" }] }]);
});

it("updates stale observations on the same decision through an edited proposal", async () => {
  const s = await sandbox();
  try {
    const root = await s.root();
    const file = join(s.repo, ".flareplan/inputs/proposals/booking-write-path.json");
    const proposal = JSON.parse(await readFile(file, "utf8"));
    const ev = proposal.candidates[0].claims[0].evidence;
    const { id: _id, digest: _digest, ...body } = account;
    const save = async (resources: typeof account.resources) => {
      const content = { ...body, resources };
      const digest = accountDigest(content);
      const snapshot = { ...content, digest, id: makeId("SNAP", "account", digest) };
      await saveAccountSnapshot(root, snapshot);
      return snapshot;
    };
    const reference = (snapshot: typeof account) => ({ observation: `${snapshot.id}:kv_namespace/00000000000000000000000000000001` });
    const first = await save(account.resources);
    ev.push(reference(first));
    await writeFile(file, JSON.stringify(proposal));
    const initial = (await reviewProposal(root, file, { now: NOW })).decision;
    const latest = await save(account.resources.filter((r) => r.type !== "queue"));
    const stale = evidenceIntegrity.evaluate(model({ account: latest, decisions: [initial] }))[0]!;
    expect(stale).toMatchObject({ status: "unknown", actions: [{ kind: "resolve_conflict", why: { params: { existing: initial.id, expect_revision: initial.revision } } }] });
    ev[ev.length - 1] = reference(latest);
    proposal.decision.existing = initial.id;
    proposal.decision.expect_revision = initial.revision;
    await writeFile(file, JSON.stringify(proposal));
    const updated = await reviewProposal(root, file, { now: NOW, rebase: true });
    expect(updated.decision).toMatchObject({ id: initial.id, parent_revision: initial.revision, selected: initial.selected, not_selected: initial.not_selected });
    expect(updated.results.find((r) => r.rule === evidenceIntegrity.id)).toMatchObject({ status: "pass" });
  } finally {
    await s.cleanup();
  }
});

it("keeps the status quo's code evidence through review --rebase after the decision is implemented", async () => {
  const s = await sandbox();
  try {
    const root = await s.root();
    const file = join(s.repo, ".flareplan/inputs/proposals/booking-write-path.json");
    const proposal = JSON.parse(await readFile(file, "utf8"));
    const key = "kv.read-then-write:src/booking.ts#claimSlot";
    const quo = proposal.candidates.find((c: { kind: string }) => c.kind === "status-quo");
    quo.claims[0].evidence.push({ code: key });
    await writeFile(file, JSON.stringify(proposal));
    const initial = (await reviewProposal(root, file, { now: NOW })).decision;
    expect(Object.keys(initial.deps.code)).toContain(key);
    // The decision is implemented: the read-then-write on KV is gone from claimSlot.
    await writeFile(join(s.repo, "src/booking.ts"), "export async function claimSlot(): Promise<boolean> {\n  return true;\n}\n");
    proposal.decision.existing = initial.id;
    proposal.decision.expect_revision = initial.revision;
    await writeFile(file, JSON.stringify(proposal));
    const updated = await reviewProposal(root, file, { now: NOW, rebase: true });
    expect(updated.decision.deps.code[key]).toBe(initial.deps.code[key]);
    expect(updated.results.find((r) => r.rule === evidenceIntegrity.id)).toMatchObject({ status: "pass" });
  } finally {
    await s.cleanup();
  }
});

const IMPLEMENTED = "export async function claimSlot(): Promise<boolean> {\n  return true;\n}\n";

it("leaves the selected candidate's obligation attestable once the code only the status quo cited is gone", async () => {
  const s = await sandbox();
  try {
    const root = await s.root();
    await writeUserConfig(s);
    const file = join(s.repo, ".flareplan/inputs/proposals/booking-write-path.json");
    const proposal = JSON.parse(await readFile(file, "utf8"));
    const test = obligationFile("concurrent-claims", KV_SUBJECT);
    await mkdir(join(s.repo, dirname(test)), { recursive: true });
    await writeFile(join(s.repo, test), 'import { it } from "vitest";\nit("one winner", () => {});\n');
    // The status quo alone cites the KV code; the selected candidate cites facts and owns the obligation.
    proposal.candidates.find((c: { kind: string }) => c.kind === "status-quo").claims[0].evidence.push({ code: KV_SUBJECT });
    proposal.candidates.find((c: { key: string }) => c.key === proposal.selected).obligations = [
      { key: obligationKey("concurrent-claims", KV_SUBJECT), level: 1, statement: "20 concurrent claims for one slot: exactly one wins", test: { runner: "vitest", file: test }, negative_control: { env: { BOOKING_IMPL: "kv" }, expect: "fail" } },
    ];
    await writeFile(file, JSON.stringify(proposal));
    const initial = (await reviewProposal(root, file, { now: NOW })).decision;
    expect(Object.keys(initial.deps.code)).toContain(KV_SUBJECT);
    await writeFile(join(s.repo, "src/booking.ts"), IMPLEMENTED);
    // What the obligation_stale_decision Action asked for could never clear it: each update kept the old digest.
    const settles = async (decision: Decision): Promise<string> => {
      expect(decision.deps.code[KV_SUBJECT]).toBe(initial.deps.code[KV_SUBJECT]);
      expect(staleCodeDeps(await loadModel(root, { now: NOW }), decision)).toEqual({ missing: [], changed: [], unexamined: [] });
      const next = await runCli(s, ["next"]);
      expect(next.env.actions.filter((a) => a.why.template === "obligation_stale_decision")).toEqual([]);
      const attested = await runCli(s, ["attest", decision.obligations[0]!.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(attested.env.results[0]).toMatchObject({ obligation: { status: "passed", strength: "strong", last_run: { code_digest: expect.stringMatching(/^sha256:/) } } });
      return (attested.env.results[0] as { decision: { revision: string } }).decision.revision;
    };
    // An update of the decision, with its revision.
    proposal.decision.existing = initial.id;
    proposal.decision.expect_revision = initial.revision;
    await writeFile(file, JSON.stringify(proposal));
    proposal.decision.expect_revision = await settles((await reviewProposal(root, file, { now: NOW })).decision);
    // And review --rebase, from the attested revision.
    await writeFile(file, JSON.stringify(proposal));
    await settles((await reviewProposal(root, file, { now: NOW, rebase: true })).decision);
  } finally {
    await s.cleanup();
  }
}, 120_000);

it("fails a gone key only a judgment about the status quo cited: review --judgments records no digest for it", async () => {
  const s = await sandbox();
  try {
    const root = await s.root();
    const file = join(s.repo, ".flareplan/inputs/proposals/booking-write-path.json");
    const initial = (await reviewProposal(root, file, { now: NOW })).decision;
    const packet = buildPacket(initial, "status-quo", await loadModel(root, { now: NOW })).id;
    const answers = join(s.repo, "judgments.json");
    const judgment = { about: { requirement: initial.requirements[0], candidate: "status-quo" }, verdict: "contradicts", reasoning: "Two requests can both read the slot free.", evidence: [{ code: KV_SUBJECT }] };
    await writeFile(answers, JSON.stringify({ packet, judgments: [judgment] }));
    const judged = (await applyJudgments(root, answers, NOW)).decision;
    expect(judged.judgments).toHaveLength(1);
    expect(Object.keys(judged.deps.code)).not.toContain(KV_SUBJECT);
    await writeFile(join(s.repo, "src/booking.ts"), IMPLEMENTED);
    const r = evidenceIntegrity.evaluate(await loadModel(root, { now: NOW })).find((x) => x.subject === judged.id)!;
    expect(r).toMatchObject({ status: "fail" });
    expect(r.message).toContain(`Missing code: ${KV_SUBJECT}`);
  } finally {
    await s.cleanup();
  }
}, 120_000);
