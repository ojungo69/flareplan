import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the Release workflow", () => {
  it("passes the packed tarball to npm as a path", () => {
    const yml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    // The tarball the line passes, wherever it sits among the flags and their values.
    const specs = [...yml.matchAll(/^\s*npm (?:stage )?publish\b.*?\s(\S*\.tgz)(?=\s|$)/gm)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    // npm reads `package/flareplan-0.2.0.tgz` as the GitHub repository package/flareplan-0.2.0.tgz, and the v0.2.0 run
    // failed on it; only a spec that starts with `./` or `/` is a file.
    // shortcut: accepts only a literal ./, ../ or / path; widen it if the workflow ever passes "$VAR/…".
    for (const spec of specs) expect(spec).toMatch(/^\.?\.?\//);
  });
});
