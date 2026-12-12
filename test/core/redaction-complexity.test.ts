import { expect, it, vi } from "vitest";
import { cleanStoredReason, redactField } from "../../src/core/redact.ts";

vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(),
  homedir: () => "/srv//fixture-team/profile///",
}));

it("redacts alternate spellings of a home containing separator runs without changing its surroundings", () => {
  const run = "/".repeat(100_000);
  expect(cleanStoredReason("before /srv/fixture-team/profile/file, after")).toBe("before <redacted>, after");
  expect(cleanStoredReason("before /srv" + run + "fixture-team/profile/file, after")).toBe("before <redacted>, after");
  const other = "before /srv" + run + "fixture-team/other/file, after";
  expect(cleanStoredReason(other)).toBe(other);
});

// Count candidate suffix lengths and skipped offsets instead of depending on machine speed.
function measureJwt(input: string) {
  const exec = RegExp.prototype.exec;
  let inspected = 0, skipped = 0;
  const spy = vi.spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, value) {
    const offset = this.lastIndex;
    const match = exec.call(this, value);
    if (this.source.startsWith("^eyJ") && value.startsWith("eyJ")) inspected += value.length;
    if (this.source.startsWith("\\beyJ") && value === input && match) skipped += match.index - offset;
    return match;
  });
  try {
    const rendered = redactField(input);
    return { rendered, inspected, skipped };
  } finally {
    spy.mockRestore();
  }
}

it.each(["", "Bearer\n"])("scans a failed JWT header once across field boundaries (%#)", prefix => {
  const fragment = "eyJ" + "abc";
  const input = "Bearer " + (prefix + (fragment + "\n").repeat(2)).repeat(100) + "Bearer other\nNext instruction";
  const { inspected, rendered } = measureJwt(input);
  expect(inspected).toBeGreaterThan(0);
  expect(inspected).toBeLessThanOrEqual(input.length);
  expect(rendered.endsWith("\nBearer <redacted>\nNext instruction")).toBe(true);
});

it("consumes a malformed hyphenated header before searching for another JWT", () => {
  const invalid = ("eyJ" + "abc-").repeat(200);
  const jwt = [Buffer.from('{"alg":"test"}').toString("base64url"), "data", "signature"].join(".");
  const input = invalid + " " + jwt;
  const { rendered, skipped } = measureJwt(input);
  expect(rendered).toBe(invalid + " <redacted>");
  expect(skipped).toBe(1);
});
