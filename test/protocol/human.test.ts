import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { EXPLANATIONS } from "../../src/commands/explain-code.ts";
import { requireTty } from "../../src/protocol/human.ts";

describe("requireTty", () => {
  it("refuses a human-only verb without a terminal", () => {
    expect(() => requireTty("decision review", false)).toThrow(expect.objectContaining({ code: "E_NEEDS_TTY" }));
  });
  it("allows it in a terminal", () => {
    expect(() => requireTty("decision review", true)).not.toThrow();
  });

  // `script -q /dev/null flareplan decision review DEC-…` gives the command a pseudo-terminal, which passes the check.
  it("is described as what it is: a deterrent a pseudo-terminal passes, never a guarantee", async () => {
    const { en, ja } = EXPLANATIONS.E_NEEDS_TTY;
    expect(en.meaning).not.toMatch(/cannot run from an agent/);
    expect(en.meaning).toMatch(/pseudo-terminal/);
    expect(ja.meaning).not.toMatch(/エージェントからは実行できません/);
    expect(ja.meaning).toMatch(/疑似端末/);
    const skill = await readFile(new URL("../../plugin/skills/flareplan/SKILL.md", import.meta.url), "utf8");
    expect(skill).not.toMatch(/refuse to run from an agent's shell\./);
    expect(skill).toMatch(/pseudo-terminal/);
  });

  it("names every operation that calls it, facts resolve included", () => {
    const { en, ja } = EXPLANATIONS.E_NEEDS_TTY;
    for (const op of ["decision review", "obligation waive", "suppress add", "trust", "facts resolve"]) {
      expect(en.meaning).toContain(op);
      expect(ja.meaning).toContain(op);
    }
  });
});
