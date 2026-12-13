import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkMutations, MUTATIONS, type Mutation } from "../scripts/mutation.ts";

// Fast checks only: `pnpm mutation` runs the mutants.
const ROOT = fileURLToPath(new URL("..", import.meta.url));

describe("mutation list (scripts/mutation.ts)", () => {
  it("has unique ids, a find that occurs exactly once in its file today, and killers that exist", () => {
    expect(MUTATIONS.length).toBeGreaterThan(0);
    expect(checkMutations(ROOT)).toEqual([]);
  });

  it("guards the evidence for combinations and catches stale search data", () => {
    expect(MUTATIONS.map(m => m.id)).toEqual(expect.arrayContaining([
      "missing-intermediary-counts", "unchecked-page-promoted", "listing-treated-as-capability", "partial-example-applies",
      "incidental-product-attributed", "inactive-decision-notified", "unread-conditions-trusted",
      "changed-listing-reuses-terms", "caller-dictionary-replaced", "changed-sitemap-reuses-urls",
    ]));
  });

  it("reports a duplicate id, a find that is missing or repeated, and a killer that does not exist", () => {
    const m: Mutation = { id: "m", what: "x", file: "package.json", find: '"type": "module"', replace: "", killers: ["test/mutation.test.ts"] };
    const problems = checkMutations(ROOT, [
      m,
      { ...m, find: "no such text in package.json", killers: ["test/no-such.test.ts"] },
      { ...m, id: "n", find: '"', also: [{ file: "no/such/file.ts", find: "x", replace: "" }], killers: [] },
    ]);
    expect(problems).toEqual([
      "m: duplicate id",
      "m: find occurs 0 times in package.json",
      "m: killer test/no-such.test.ts does not exist",
      expect.stringMatching(/^n: find occurs \d+ times in package\.json$/),
      "n: find occurs 0 times in no/such/file.ts",
      "n: no killers",
    ]);
  });
});
