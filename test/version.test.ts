import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/core/output.ts";

// A release changes the version in three places (CONTRIBUTING.md, "Releasing"); they must agree, or the CLI, the npm
// package and the Claude Code plugin would report different versions.
const json = (rel: string) => JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")) as { version: string };

describe("version", () => {
  it("is the same in package.json, the plugin manifest and the CLI", () => {
    expect(json("package.json").version).toBe(VERSION);
    expect(json("plugin/.claude-plugin/plugin.json").version).toBe(VERSION);
  });
});
