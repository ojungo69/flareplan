import { expect, it } from "vitest";
import { examine, loadEveryday } from "../../evals/selection/discovery.ts";

const missed = async (jobs: "described" | "named") => {
  const { cases, roles } = loadEveryday(jobs);
  const rows = await Promise.all(cases.map(row => examine(row, roles![row.id])));
  expect(rows.filter(r => r.failed)).toEqual([]);
  return rows.filter(r => !r.design).map(r => r.id);
};

it("offers one design for every job an agent named, except the UDP proxy no reviewed capability covers", async () => {
  expect(await missed("named")).toEqual(["n19"]);
});

it("answers every request whose jobs an agent described in its own words", async () => {
  await missed("described");
});
