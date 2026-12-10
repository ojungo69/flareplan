import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const doc = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const reviewPaths = (file: string) => [...doc(file).matchAll(/flareplan review (?:--\S+ )*(\S+\.json)/g)].map((m) => m[1]!);

// `review` resolves a proposal path against the working directory, and the docs run every command from the repository
// root, where `proposal new` writes the scaffold under .flareplan/inputs/proposals/. A path without .flareplan/ fails
// with E_NOT_FOUND (found by running the published package as a new user).
describe("the proposal path the docs give review", () => {
  it.each(["plugin/skills/flareplan/SKILL.md", "README.md", "README.ja.md"])("is the one proposal new writes, in %s", (file) => {
    const paths = reviewPaths(file);
    expect(paths.length).toBeGreaterThan(0);
    for (const p of paths) expect(p).toMatch(/^\.flareplan\/inputs\/proposals\/[^/]+\.json$/);
  });

  it("is the one proposal new writes in every tracked Markdown file", () => {
    // -z: git quotes names with unusual characters otherwise, and the quoted name would not open.
    const files = execFileSync("git", ["ls-files", "-z", "*.md"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    const found = files.flatMap((file) => reviewPaths(file).map((p) => `${file}: ${p}`));
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((x) => !/: \.flareplan\/inputs\/proposals\/[^/]+\.json$/.test(x))).toEqual([]);
  });
});
