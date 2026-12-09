import { expect, it, vi } from "vitest";
import { DEFAULT_USAGE_REL } from "../../src/cost/usage.ts";

vi.mock("node:path", async (original) => {
  const path = await original<typeof import("node:path")>();
  return { ...path, join: path.win32.join };
});

it("uses a safePath-compatible relative path on Windows as well", () => {
  expect(DEFAULT_USAGE_REL.split("/")).toEqual([".flareplan", "inputs", "usage.yaml"]);
});
