import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Decision } from "../../src/core/schema/records.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { account, codeUsing, model, seed, withOp } from "./deterministic-model.ts";

const base = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"));
type Ref = Decision["candidates"][number]["claims"][number]["evidence"][number];
const decision = (evidence: Ref[]) => {
  const d = Decision.parse(base);
  return { ...d, candidates: [{ ...d.candidates[0]!, claims: [{ ...d.candidates[0]!.claims[0]!, evidence }] }], judgments: [] };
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
    for (const ref of ["constructor/x", "__proto__/x", "toString/x", "worker/worker", "worker/2026-01-01", "do_namespace/example-worker", "do_namespace/SlotCoordinator", "r2_bucket/r2_bucket"]) {
      expect(run([{ observation: `${account.id}:${ref}` }])).toMatchObject([{ status: "fail" }]);
    }
  });

  it("is unknown, not fail, when the cited snapshot's listing for the type was not complete", () => {
    const absent = { observation: `${account.id}:r2_bucket/not-listed` };
    for (const status of ["denied", "partial", "skipped", "error"] as const) {
      expect(run([absent], { account: withOp("r2.buckets.list", status) })).toMatchObject([{ status: "unknown", actions: [{ kind: expect.any(String) }] }]);
    }
    expect(run([absent])).toMatchObject([{ status: "fail" }]); // complete listing: absent is established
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
