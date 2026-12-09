import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkExpectations, loadCase, runCase, validateCase } from "./harness.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const dirs = readdirSync(here, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^\d\d-/.test(e.name))
  .map((e) => join(here, e.name))
  .sort();
const seedIds = new Set(
  (JSON.parse(readFileSync(new URL("../../catalog/facts.seed.json", import.meta.url), "utf8")) as { id: string }[]).map((f) => f.id),
);
// A malformed case.yaml fails collection loudly instead of hiding inside an expected failure.
const cases = await Promise.all(dirs.map(async (dir) => ({ dir, c: await loadCase(dir) })));

it("has the 12 dev cases of spec §15.1", () => {
  expect(cases.map(({ c }) => c.id)).toEqual(["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"]);
});

for (const { dir, c } of cases) {
  describe(`case ${c.id}: ${c.title}`, () => {
    // Always green: a broken case file must not count as the expected failure of a red case.
    it("is a valid case file whose basis facts exist", async () => {
      expect(await validateCase(dir, c, seedIds)).toEqual([]);
    });

    // Red cases stay `it.fails` until their owner's task lands and removes `red: true` (see README.md).
    (c.red ? it.fails : it)(`passes (owner: ${c.owner})`, { timeout: 30_000 }, async () => {
      const run = await runCase(dir, c);
      expect(checkExpectations(c, run)).toEqual([]);
    });
  });
}
