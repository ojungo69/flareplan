import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FlareplanError } from "../../src/core/errors.ts";
import { JudgmentsInput, ProposalInput } from "../../src/core/schema/inputs.ts";
import { parseInput } from "../../src/core/schema/parse.ts";

// Agent inputs reach union members in three places: claim evidence, judgment evidence and reconsider-when
// predicates. A derived key written there is the same mistake as at the top level (spec §13.4).

const proposal = () => JSON.parse(readFileSync(new URL("../../fixtures/workers/booking-kv/.flareplan/inputs/proposals/booking-write-path.json", import.meta.url), "utf8"));

function thrown(f: () => unknown): FlareplanError {
  try {
    f();
  } catch (e) {
    if (e instanceof FlareplanError) return e;
    throw e;
  }
  throw new Error("expected a FlareplanError");
}

const withEvidence = (ev: unknown) => {
  const p = proposal();
  p.candidates[0].claims[0].evidence = [ev];
  return p;
};

describe("derived keys inside union members", () => {
  it.each([
    ["a derived key instead of the reference key", { id: "SF-kv-no-atomic" }, "/candidates/0/claims/0/evidence/0/id"],
    ["a derived key next to two reference keys", { fact: "SF-kv-no-atomic", code: "kv.op:src/a.ts#f", digest: "sha256:x" }, "/candidates/0/claims/0/evidence/0/digest"],
    ["a derived key next to a valid reference", { fact: "SF-kv-no-atomic", revision: "sha256:x" }, "/candidates/0/claims/0/evidence/0/revision"],
    ["a derived key next to a malformed reference", { fact: "not-a-fact", updated_at: "2026-12-06T00:00:00Z" }, "/candidates/0/claims/0/evidence/0/updated_at"],
  ])("claim evidence: %s is E_DERIVED_FIELD", (_label, ev, path) => {
    const e = thrown(() => parseInput(ProposalInput, withEvidence(ev), "proposal.json"));
    expect(e.code).toBe("E_DERIVED_FIELD");
    expect(e.info).toMatchObject({ code: "E_DERIVED_FIELD", path, expected: "omit this field: flareplan computes it" });
  });

  it("still says what else is wrong with the member", () => {
    const e = thrown(() => parseInput(ProposalInput, withEvidence({ id: "SF-kv-no-atomic" }), "proposal.json"));
    expect(e.infos).toContainEqual(
      expect.objectContaining({ code: "E_VALIDATION", path: "/candidates/0/claims/0/evidence/0", allowed: ["fact", "code", "observation"] }),
    );
  });

  it("finds a derived key inside the chosen predicate and one that replaces the predicate", () => {
    const p = proposal();
    p.not_selected[0].reconsider_when = [{ product_status: { product: "kv", is: "bogus", updated_by: "agent" } }, { digest: "sha256:x" }];
    const e = thrown(() => parseInput(ProposalInput, p, "proposal.json"));
    expect(e.code).toBe("E_DERIVED_FIELD");
    const derived = e.infos.filter((i) => i.code === "E_DERIVED_FIELD").map((i) => i.path);
    expect(derived).toEqual(["/not_selected/0/reconsider_when/0/product_status/updated_by", "/not_selected/0/reconsider_when/1/digest"]);
  });

  it("finds a derived key in judgment evidence", () => {
    const j = {
      packet: "PKT-booking-write-path-0000",
      judgments: [{ about: { requirement: "REQ-no-double-booking", candidate: "status-quo" }, verdict: "contradicts", reasoning: "r", evidence: [{ parent_revision: null }] }],
    };
    const e = thrown(() => parseInput(JudgmentsInput, j, "judgments.json"));
    expect(e.info).toMatchObject({ code: "E_DERIVED_FIELD", path: "/judgments/0/evidence/0/parent_revision" });
  });

  it("does not call an unknown non-derived key a derived field", () => {
    const e = thrown(() => parseInput(ProposalInput, withEvidence({ url: "https://example.invalid/" }), "proposal.json"));
    expect(e.infos.every((i) => i.code === "E_VALIDATION")).toBe(true);
  });

  it("puts a derived field first even when another field fails earlier", () => {
    const p = proposal();
    p.title = 42;
    p.revision = "sha256:x";
    expect(thrown(() => parseInput(ProposalInput, p, "proposal.json")).info).toMatchObject({ code: "E_DERIVED_FIELD", path: "/revision" });
  });
});
