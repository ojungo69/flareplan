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

it("replays complete offline answers including the unresolved exit code", async () => {
  const { responseFor } = await import("../../evals/selection/discovery.ts");
  const input = { workers_plan: "free", zone_plan: "unknown", existing: ["workers"], query: "Use an isolated Linux shell" };
  const answer = await responseFor(input);
  expect(answer.exit).toBe(4);
  expect(JSON.parse(answer.raw)).toMatchObject({ command: "recommend", state: "needs_input", results: [{ basis: "snapshot" }] });
  expect(await responseFor(input)).toEqual(answer);
  expect((await responseFor(input, ["Linux shell"])).raw).not.toBe(answer.raw);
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

it("adds unrelated background without giving the selector the answer or changing its required roles", async () => {
  const { backgrounds } = await import("../../evals/selection/familiarity.ts");
  const row = { id: "probe", language: "en", category: "keep", query: "Keep the record.",
    workers_plan: "paid", zone_plan: "unknown", existing: ["r2"], required: [["d1"], ["queue", "kv"]] };
  const inputs = backgrounds(row);
  expect(inputs.clean).toEqual(row);
  expect(inputs.preface.query).toMatch(/Workers.*Keep the record\.$/);
  expect(inputs.postscript.query).toMatch(/^Keep the record\. .*Workers/);
  expect(inputs.preface.query).not.toMatch(/KV|D1|R2|queue/);
  expect(inputs.postscript.existing).toEqual(["r2"]);
  expect(inputs.stack.existing).toEqual(["r2", "workers"]);
  expect(inputs.stack.query).toBe(row.query);
  expect(inputs.stack.required).toEqual(row.required);
  expect(inputs.stack.workers_plan).toBe("paid");
  expect(row.existing).toEqual(["r2"]);
});

it("counts first-option losses even when the same design appears further down", async () => {
  const { summarize } = await import("../../evals/selection/familiarity.ts");
  const before = [{ id: "A", listing: true, design: true, leading: true, failed: false }];
  const after = [{ ...before[0]!, leading: false }];
  expect(summarize(before, after)).toMatchObject({ design: 1, leading: 0, lost_leading: ["A"], failed: 0 });
  expect(() => summarize(before, [])).toThrow();
  expect(() => summarize(before, [{ ...after[0]!, id: "B" }])).toThrow();
});

it("checks for new products outside the targets after selection, independently of coverage", async () => {
  const { outsideTargets } = await import("../../evals/selection/familiarity.ts");
  const input = { required: [["r2"], ["d1", "kv"]], existing: ["workers"] };
  expect(outsideTargets(input, ["kv", "r2", "workers"])).toEqual([]);
  expect(outsideTargets(input, ["workers", "r2", "d1", "images"])).toEqual(["images"]);
  expect(outsideTargets(input, ["images"])).toEqual(["images"]);
  expect(outsideTargets(input, [])).toEqual([]);
});
