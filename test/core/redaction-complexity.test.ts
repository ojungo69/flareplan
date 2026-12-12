import { expect, it, vi } from "vitest";
import { cleanStoredReason } from "../../src/core/redact.ts";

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
