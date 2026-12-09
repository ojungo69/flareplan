import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderRulesDoc } from "../../scripts/rules-doc.ts";
import { ALL_RULES } from "../../src/rules/index.ts";

describe("docs/rules.md", () => {
  it("is what pnpm docs:rules generates from the rule registry", () => {
    expect(readFileSync(new URL("../../docs/rules.md", import.meta.url), "utf8")).toBe(renderRulesDoc());
  });

  it("gives every rule a summary, its version, its limits and the facts behind it", () => {
    const doc = renderRulesDoc();
    for (const r of ALL_RULES) {
      expect(r.summary.length, r.id).toBeGreaterThan(40);
      expect(doc).toContain(`## \`${r.id}\``);
      expect(doc).toContain(r.summary);
      expect(doc).toContain(`version ${r.version}`);
      for (const l of r.limitations) expect(doc).toContain(l);
      for (const s of r.sources) expect(doc).toContain(`\`${s}\``);
    }
  });
});
