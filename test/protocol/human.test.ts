import { describe, expect, it } from "vitest";
import { requireTty } from "../../src/protocol/human.ts";

describe("requireTty", () => {
  it("refuses a human-only verb without a terminal", () => {
    expect(() => requireTty("decision review", false)).toThrow(expect.objectContaining({ code: "E_NEEDS_TTY" }));
  });
  it("allows it in a terminal", () => {
    expect(() => requireTty("decision review", true)).not.toThrow();
  });
});
