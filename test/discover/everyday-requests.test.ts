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

it("places more of the jobs an agent named than of the same jobs in its own words", async () => {
  expect((await missed("described")).length).toBeGreaterThan(5);
});
