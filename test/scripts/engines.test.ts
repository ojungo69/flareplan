import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The launcher, `pnpm dev` and the code scanner's child process run .ts files, which Node strips by default only from 22.18.0.
describe("package.json engines", () => {
  it("requires a Node that runs .ts sources without a flag", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { engines: { node: string } };
    const [, major, minor] = /^>=(\d+)\.(\d+)/.exec(pkg.engines.node) ?? [];
    expect(Number(major) > 22 || Number(minor) >= 18).toBe(true);
  });
});
