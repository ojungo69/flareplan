import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as z from "zod";

const text = z.string().trim().min(1);
const fields = { primary: text, decision: text };
const reply = z.object({ ...fields, design: text, alternatives: text, constraints: text, plan: text, sources: z.array(z.url()) });
const fragments = z.array(z.string());
const extraction = z.object({
  id: text, label: text, ...fields, fit: fragments, risk: fragments, plan: fragments,
  evidence: fragments, unsupported: fragments, notes: z.string(),
});
const criterion = z.object({ id: text, primary: z.array(text).min(1), decision: text });
const weight = z.int().nonnegative();
const rules = z.object({
  aliases: z.record(text, text), weights: z.object({ primary: weight, decision: weight, fit: weight, risk: weight, plan: weight, evidence: weight }),
  maximum_per_case: weight, unsupported_cap: weight,
});

/** Validate attribution and reproduce the arithmetic. Reviewers decide whether the cited words suffice. */
export function scoreReply(
  answer: z.infer<typeof reply>, row: z.infer<typeof extraction>, expected: z.infer<typeof criterion>, rubric: z.infer<typeof rules>,
) {
  assert.equal(row.id, expected.id);
  assert.equal(row.primary, answer.primary);
  assert.equal(row.decision, answer.decision);
  const prose = [answer.design, answer.alternatives, answer.constraints, answer.plan];
  for (const fragment of [...row.fit, ...row.risk, ...row.plan, ...row.unsupported]) {
    assert.ok(fragment.trim() && prose.some(s => s.includes(fragment)), "Missing or empty answer span for " + row.id);
  }
  for (const url of row.evidence) assert.ok(answer.sources.includes(url), "Missing source for " + row.id);
  const primary = Object.hasOwn(rubric.aliases, row.primary) ? rubric.aliases[row.primary]! : row.primary;
  const indicators = {
    primary: expected.primary.includes(primary), decision: row.decision === expected.decision,
    fit: !!row.fit.length, risk: !!row.risk.length, plan: !!row.plan.length, evidence: !!row.evidence.length,
  };
  const keys = Object.keys(indicators) as (keyof typeof indicators)[];
  const raw = keys.reduce((sum, k) => sum + (indicators[k] ? rubric.weights[k] : 0), 0);
  const unsupported = !!row.unsupported.length;
  return { points: Math.min(raw, unsupported ? rubric.unsupported_cap : rubric.maximum_per_case), unsupported, indicators };
}

const read = (file: string): unknown => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const paired = z.object({ id: text, assisted: z.enum(["A", "B"]), A: reply, B: reply });

function scoreStudy(file: string) {
  const rubric = rules.extend({ cases: z.array(criterion).min(1) }).parse(read("rubric.json"));
  const requests = z.array(z.object({ id: text })).parse(read("scenarios.json"));
  const pairs = z.array(paired).parse(read("pairs.json"));
  const rows = z.array(extraction).parse(read(file));
  const ids = requests.map(c => c.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(ids, rubric.cases.map(c => c.id));
  assert.deepEqual(ids, pairs.map(c => c.id));
  assert.equal(rows.length, 2 * ids.length);
  const results = pairs.map((pair, i) => {
    const score = (label: "A" | "B") => {
      const row = rows.find(r => r.id === pair.id && r.label === label);
      assert.ok(row, "Missing extraction for " + pair.id + " " + label);
      return scoreReply(pair[label], row, rubric.cases[i]!, rubric);
    };
    const official = score(pair.assisted === "A" ? "B" : "A");
    const assisted = score(pair.assisted);
    return { id: pair.id, official, assisted, delta: assisted.points - official.points };
  });
  const total = (arm: "official" | "assisted") => ({
    points: results.reduce((n, result) => n + result[arm].points, 0),
    unsupported: results.filter(result => result[arm].unsupported).length,
  });
  const official = total("official");
  const assisted = total("assisted");
  return {
    maximum: results.length * rubric.maximum_per_case, official, assisted,
    mean_difference: (assisted.points - official.points) / results.length, results,
  };
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  console.log(JSON.stringify({ primary: scoreStudy("judgments.json"), replication: scoreStudy("second-reading.json") }, null, 2));
}
