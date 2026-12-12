import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/core/output.ts";

// Installers may read different native manifests. All entry points must report the same release.
const json = (rel: string) => JSON.parse(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8")) as { version: string };

describe("version", () => {
  it.each([
    "package.json",
    "plugin/plugin.json",
    "plugin/.claude-plugin/plugin.json",
    "plugin/.antigravity-plugin/plugin.json",
  ])("matches the CLI in %s", (file) => {
    expect(json(file).version).toBe(VERSION);
  });
});
