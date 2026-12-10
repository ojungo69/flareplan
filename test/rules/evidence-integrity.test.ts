import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { accountDigest } from "../../src/collect/account/inventory.ts";
import { saveAccountSnapshot } from "../../src/collect/account/store.ts";
import { makeId } from "../../src/core/ids.ts";
import { reviewProposal } from "../../src/protocol/review.ts";
import { Decision } from "../../src/core/schema/records.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { NOW, sandbox } from "../protocol/helpers-15b.ts";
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
});

// Decision 13 (docs/superpowers/specs/2026-12-10-dogfood-decisions.md): implementing a decision removes the code the
// status quo it rejected cited. That is not an evidence error, but a key that never resolved still is.
describe("evidence.integrity after a decision is implemented", () => {
  const gone = "kv.read-then-write:src/booking.ts#claimSlot";
  const recorded = `sha256:${"a".repeat(64)}` as const;
  const twoCandidates = (opts: { rejected: Ref[]; selected?: Ref[]; deps?: Record<string, `sha256:${string}`>; judged?: Ref[] }) => {
    const d = decision(opts.selected ?? [{ fact: "SF-kv-no-atomic" }]);
    const picked = d.candidates[0]!;
    const quo = { ...picked, key: "status-quo", claims: [{ ...picked.claims[0]!, evidence: opts.rejected }] };
    const judgments = (opts.judged ?? []).map((ev) => ({ about: { requirement: d.requirements[0]!, candidate: "status-quo" }, verdict: "contradicts" as const, reasoning: "r", evidence: [ev], accepted: true, reason: null }));
    // The fixture records this key as resolved; a test that wants it recorded passes it in deps.
    const recordedCode = Object.fromEntries(Object.entries(d.deps.code).filter(([k]) => k !== gone));
    return { ...d, candidates: [picked, quo], selected: picked.key, judgments, deps: { ...d.deps, code: { ...recordedCode, ...(opts.deps ?? {}) } } } as Decision;
  };
  const check = (d: Decision) => evidenceIntegrity.evaluate(model({ code: codeUsing(["BOOKINGS"]), decisions: [d] }))[0]!;

  it("does not fail a code key only a candidate not selected cites, when it resolved as the decision was recorded", () => {
    const r = check(twoCandidates({ rejected: [{ code: gone }], deps: { [gone]: recorded } }));
    expect(r).toMatchObject({ status: "pass" });
    expect(r.message).toContain("changed after the decision was recorded");
    expect(r.message).toContain(gone);
  });

  it("treats the judgments about a candidate not selected like its claims", () => {
    expect(check(twoCandidates({ rejected: [{ fact: "SF-kv-no-atomic" }], judged: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "pass" });
  });

  it("still fails a key a candidate not selected cites that never resolved", () => {
    expect(check(twoCandidates({ rejected: [{ code: gone }] }))).toMatchObject({ status: "fail" });
  });

  it("still fails a missing key the selected candidate cites, even one that resolved as the decision was recorded", () => {
    expect(check(twoCandidates({ rejected: [{ fact: "SF-kv-no-atomic" }], selected: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "fail" });
    // The same key cited by both: the selected candidate still relies on it.
    expect(check(twoCandidates({ rejected: [{ code: gone }], selected: [{ code: gone }], deps: { [gone]: recorded } }))).toMatchObject({ status: "fail" });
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
