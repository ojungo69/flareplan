import { describe, expect, it } from "vitest";
import { buildEnvelope } from "../../src/core/output.ts";
import { renderSummary } from "../../src/report/markdown.ts";

describe("renderSummary of review --judgments", () => {
  it("shows the agent's judgments and what FlarePlan counted, and the ADR path", () => {
    const judgment = {
      about: { requirement: "REQ-no-double-booking", candidate: "status-quo" },
      verdict: "supports",
      effective_verdict: "insufficient",
      accepted: false,
      reason: "no_capability_fact:single-winner",
      by: "agent",
      provenance: "inferred",
    };
    const { envelope } = buildEnvelope("review", { results: [{ judgments: [judgment] }, { adr: "adr/20261206-booking-write-path.md" }], actions: [], errors: [], summary: "s" });
    const text = renderSummary(envelope);
    expect(text).toContain("## Judgments (by agent, provenance inferred)");
    expect(text).toContain("| REQ-no-double-booking | status-quo | supports | insufficient | no_capability_fact:single-winner |");
    expect(text).toContain("ADR: adr/20261206-booking-write-path.md");
  });

  it("says when a proposal was not compared with its base", () => {
    const { envelope } = buildEnvelope("review", { results: [{ proposal_base: "not_found" }], actions: [], errors: [], summary: "s" });
    expect(renderSummary(envelope)).toContain("Proposal base: not_found");
  });
});
