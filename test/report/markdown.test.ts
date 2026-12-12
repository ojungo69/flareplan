import { describe, expect, it } from "vitest";
import { type ActionSpec, actionsOf, makeAction } from "../../src/core/actions.ts";
import { buildEnvelope } from "../../src/core/output.ts";
import type { Action } from "../../src/core/schema/actions.ts";
import { renderSummary } from "../../src/report/markdown.ts";
import { bindingDeclaredVsUsed } from "../../src/rules/binding-declared-vs-used.ts";
import { result } from "../../src/rules/types.ts";

describe("renderSummary of check", () => {
  const row = (subject: string, ...actions: Action[]) =>
    result(bindingDeclaredVsUsed, { subject, status: "unknown", freshness: "current", provenance: "observed", severity: "high", message: "Used in code but not declared.", evidence: [{ type: "config", file: "wrangler.jsonc", path: "." }], scope: { examined: [], not_examined: [] }, actions });

  it("protects legacy code subjects in the check summary and keeps every result axis", () => {
    const subject = "env.use:src/index.ts#$u002fUsers$u002ffixture-user";
    const ask = makeAction("fixture", { kind: "ask_user", actor: "user", template: "binding_undeclared", argv: ["check"], doneWhen: "the binding is declared" });
    const { envelope } = buildEnvelope("check", { results: [row(subject, ask)], actions: [ask], errors: [], summary: "check" });
    const summary = renderSummary(envelope);
    expect(summary).not.toContain("fixture-user");
    expect(summary).toContain("| <redacted> | unknown | current | observed | high |");
  });

  // Decision 16: an Action names its config entry by position only, so two Actions can read alike. The ID tells them
  // apart in Next and ties each to its result's row.
  it("shows each Action's ID in Next and in its result's row", () => {
    const ask = (seed: string, fact: number) =>
      makeAction(seed, { kind: "ask_user", actor: "user", template: "binding_undeclared", params: { env_index: 0, fact_index: fact }, argv: ["check"], doneWhen: "the binding in this result's subject is declared in the config" });
    const [a, b] = [ask("binding.declared-vs-used#0:1", 1), ask("binding.declared-vs-used#0:2", 2)];
    const { envelope } = buildEnvelope("check", { results: [row("default.A", a), row("default.B", b)], actions: [a, b], errors: [], summary: "s" });
    const lines = renderSummary(envelope).split("\n");
    const next = lines.filter((l) => l.startsWith("- ACT-"));
    expect(a.id).not.toBe(b.id);
    expect(next).toEqual([expect.stringContaining(a.id), expect.stringContaining(b.id)]);
    // The two lines differ, and only by the ID.
    expect(next[0]).not.toBe(next[1]);
    expect(next[0]!.replace(a.id, "")).toBe(next[1]!.replace(b.id, ""));
    expect(lines.find((l) => l.includes("| default.A |"))).toContain(`| ${a.id} |`);
    expect(lines.find((l) => l.includes("| default.B |"))).toContain(`| ${b.id} |`);
  });

  // actionsOf folds an Action into the first of the same work, and Next lists only that one: a row names the ID Next
  // lists, once, so every ID in the table can be found in Next.
  it("names in each row the Action that Next lists for it", () => {
    const spec: ActionSpec = { kind: "ask_user", actor: "user", template: "binding_undeclared", params: { env_index: 0, fact_index: 1 }, argv: ["check"], doneWhen: "the binding in this result's subject is declared in the config" };
    const [a, b] = [makeAction("seed-a", spec), makeAction("seed-b", spec)];
    const results = [row("default.A", a), row("default.B", b), row("default.C", a, b)];
    const { envelope } = buildEnvelope("check", { results, actions: actionsOf(results), errors: [], summary: "s" });
    const lines = renderSummary(envelope).split("\n");
    expect(a.id).not.toBe(b.id);
    expect(lines.filter((l) => l.startsWith("- ACT-"))).toEqual([expect.stringContaining(a.id)]);
    for (const s of ["default.A", "default.B", "default.C"]) expect(lines.find((l) => l.includes(`| ${s} |`))?.endsWith(`| ${a.id} |`), s).toBe(true);
    expect(lines.join("\n")).not.toContain(b.id);
  });
});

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
