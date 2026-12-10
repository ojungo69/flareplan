import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const doc = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

// `review` resolves a proposal path against the working directory, and the docs run every command from the repository
// root, where `proposal new` writes the scaffold under .flareplan/inputs/proposals/. A path without .flareplan/ fails
// with E_NOT_FOUND (found by running the published package as a new user).
describe("the proposal path the docs give review", () => {
  it.each(["plugin/skills/flareplan/SKILL.md", "README.md", "README.ja.md"])("is the one proposal new writes, in %s", (file) => {
    const paths = [...doc(file).matchAll(/flareplan review (\S+\.json)/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).toMatch(/^\.flareplan\/inputs\/proposals\/[^/]+\.json$/);
  });
});
