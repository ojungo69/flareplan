import { expect, it } from "vitest";
import { actionsOf } from "../../src/core/actions.ts";
import { buildEnvelope, printEnvelope } from "../../src/core/output.ts";
import { renderSummary } from "../../src/report/markdown.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { kvAtomicRequirement } from "../../src/rules/kv-atomic-requirement.ts";
import { scanGapUntrusted, staleDepsUntrusted } from "../../src/rules/heuristic-support.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { heuristicModel, withProof } from "./heuristic-model.ts";

it.each([d1CheckThenAct, kvAtomicRequirement, evidenceIntegrity])("keeps the completion condition when $id names private and public files", (rule) => {
  const m = heuristicModel("kv-booking-unlinked");
  const files = ["/Users/fixture-name/helper.ts", "src/normal.ts"];
  const code = { ...m.code, scope: { ...m.code.scope, not_examined: [{ item: ".", reason: "other" as const }] } };
  const keys = files.map((file) => "d1.check-then-act:" + file + "#claim");
  const requirements = m.requirements.map((r) => ({ ...r, input: { ...r.input, links: { code: keys } } }));
  const d = withProof(m, { kind: "concurrent-claims", subject: keys[1]! }).decisions[0]!;
  const candidate = d.candidates[0]!;
  const claims = [{ ...candidate.claims[0]!, evidence: keys.map((code) => ({ code })) }];
  const decisions = [{ ...d, candidates: [{ ...candidate, key: d.selected, claims }], judgments: [] }];
  const results = rule.evaluate({ ...m, code, requirements, decisions }).filter((r) => r.actions.some((a) => a.why.template === "code_not_examined"));
  const actions = actionsOf(results);
  expect(actions).toHaveLength(1);
  const { envelope } = buildEnvelope("check", { results, actions, errors: [], summary: "check" });
  const json = JSON.parse(printEnvelope(envelope, "json"));
  expect(json.results.every((r: { status: string }) => r.status === "unknown")).toBe(true);
  expect(JSON.stringify(json)).not.toContain("fixture-name");
  for (const output of [json.actions[0].done_when, renderSummary(envelope)]) {
    expect(output).not.toContain("fixture-name");
    expect(output).toContain("<redacted>");
    expect(output).toContain("src/normal.ts");
    expect(output).toContain("is examined by the code scan");
  }
});

it("keeps a hidden gap and a stale dependency in untrusted[] while the obligation stays open (#16)", () => {
  const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: "queue.consumer:src/index.ts#queue" });
  const file = "/Users/fixture-name/helper.ts";
  const code = { ...m.code, scope: { ...m.code.scope, not_examined: [{ item: file, reason: "outside_root" as const }] } };
  const d = m.decisions[0]!;
  const decisions = [{ ...d, deps: { ...d.deps, code: { ...d.deps.code, ["env.use:" + file + "#OTHER"]: d.revision } } }];
  for (const model of [{ ...m, code }, { ...m, decisions }]) {
    const [r] = queuesIdempotency.evaluate(model);
    expect(r!.status).toBe("unknown");
    expect(JSON.stringify(r!.actions)).not.toContain("fixture-name");
    const untrusted = [...scanGapUntrusted(model, r!.actions), ...staleDepsUntrusted(model, r!.actions)];
    const { envelope } = buildEnvelope("check", { results: [r], actions: r!.actions, summary: "check", errors: [], untrusted });
    expect(envelope.untrusted).toMatchObject([{ source: expect.stringMatching(/#(?:scan_gaps|stale_deps\.missing)\[0\]/), text: "<redacted>" }]);
    expect(envelope.done).toBe(false);
    expect(printEnvelope(envelope, "json")).not.toContain("fixture-name");
    expect(printEnvelope(envelope, "text")).not.toContain("fixture-name");
  }
});
