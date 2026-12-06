import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Decision } from "../../src/core/schema/records.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { account, codeUsing, model, seed } from "./deterministic-model.ts";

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
    const r = run([{ observation: "SNAP-account-0000:kv_namespace/00000000000000000000000000000001" }]);
    expect(r).toMatchObject([{ status: "unknown", actions: [{ kind: "refresh_snapshot" }] }]);
    expect(run([{ observation: inSnapshot }], { account: null })).toMatchObject([{ status: "unknown" }]);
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
