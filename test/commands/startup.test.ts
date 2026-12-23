import { expect, it, vi } from "vitest";

const initialized = vi.hoisted(() => vi.fn());
vi.mock("../../src/commands/attest.ts", () => {
  initialized();
  return { attest: async () => 0 };
});

it("loads the selected command only when invoked", async () => {
  const { COMMANDS } = await import("../../src/commands/index.ts");
  const context = { cwd: ".", now: "2026-12-13T00:00:00Z", stdout: vi.fn(), fetcher: vi.fn(), exec: vi.fn() };
  expect(await COMMANDS.help!(["recommend"], context)).toBe(0);
  expect(initialized).not.toHaveBeenCalled();
  expect(await COMMANDS.attest!(["--help"], context)).toBe(0);
  expect(initialized).toHaveBeenCalledOnce();
});
