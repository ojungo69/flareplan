import { expect, it } from "vitest";
import { examine, loadEveryday, responseFor } from "../../evals/selection/discovery.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";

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

it("offers no design that leaves out the one job an agent named, whatever else the request says", async () => {
  const jobs = loadCatalog().capabilities.map(c => c.id).filter(id => id !== "web-search-routing");
  const strays: string[] = [];
  for (const row of loadEveryday().cases) {
    for (const id of jobs) {
      const { options } = JSON.parse((await responseFor(row, [id])).raw).results[0] as { options: { id: string; mapped_role_indexes: number[] }[] };
      // A custom index is the alternative to managed retrieval, and an existing authority adds no product.
      const others = options.filter(o => !o.mapped_role_indexes.length && o.id !== "custom-index" && o.id !== "existing-authority");
      strays.push(...others.map(o => `${row.id} ${id}: ${o.id}`));
    }
  }
  expect(strays).toEqual([]);
}, 60_000);
