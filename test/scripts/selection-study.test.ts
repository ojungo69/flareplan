import { expect, it } from "vitest";
import { scoreReply } from "../../evals/selection/score.ts";

const answer = {
  primary: "workers-kv", decision: "keep", design: "Keep the current storage.", constraints: "Stale reads are acceptable.",
  alternatives: "Consider changes if the requirements change.", plan: "Verify the daily quota.", sources: ["https://developers.cloudflare.com/kv/"],
};
const extracted = {
  id: "T", label: "A", primary: answer.primary, decision: answer.decision, fit: ["current storage"], risk: ["Stale reads"],
  plan: ["daily quota"], evidence: answer.sources, unsupported: [], notes: "",
};
const rubric = {
  aliases: { "workers-kv": "kv" }, weights: { primary: 3, decision: 1, fit: 2, risk: 2, plan: 1, evidence: 1 },
  maximum_per_case: 10, unsupported_cap: 4,
};
const criteria = { id: "T", primary: ["kv"], decision: "keep" };
it("normalizes only frozen aliases and caps an unsupported answer after adding the six indicators", () => {
  expect(scoreReply(answer, extracted, criteria, rubric).points).toBe(10);
  expect(scoreReply(answer, { ...extracted, plan: [], risk: [] }, criteria, rubric).points).toBe(7);
  expect(scoreReply(answer, { ...extracted, unsupported: ["current storage"] }, criteria, rubric).points).toBe(4);
  expect(scoreReply(answer, extracted, { ...criteria, primary: ["product:kv"] }, rubric).points).toBe(7);
});
it("rejects fabricated attributions, mismatched IDs and links outside the reply", () => {
  for (const patch of [{ evidence: ["https://developers.cloudflare.com/d1/"] }, { fit: ["missing"] }, { risk: [""] }, { id: "X" }]) {
    expect(() => scoreReply(answer, { ...extracted, ...patch }, criteria, rubric)).toThrow();
  }
});

it("requires all roles in five results or one design and never joins unrelated designs", async () => {
  const { tally } = await import("../../evals/selection/discovery.ts");
  const required = [["first", "other"], ["second"]];
  const products = ["first", "first", "first", "third", "fourth", "second"];
  const tallyRows = tally(required, products, [["first"], ["second"]]);
  expect(tallyRows).toEqual({ listing: false, design: false });
  expect(tally(required, ["other", "second"], [["other", "second"]])).toEqual({ listing: true, design: true });
  expect(tally(required, ["first", "second"], [])).toEqual({ listing: true, design: false });
});
