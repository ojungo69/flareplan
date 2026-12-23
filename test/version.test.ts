import { existsSync, readFileSync } from "node:fs";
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

  it("pins Oh My Pi to the plugin directory at the same release without installing development dependencies", () => {
    const catalog = JSON.parse(readFileSync(new URL("../.omp-plugin/marketplace.json", import.meta.url), "utf8"));
    expect(catalog.name).toBe("flareplan");
    expect(catalog.plugins).toEqual([expect.objectContaining({
      name: "flareplan", version: VERSION,
      source: { source: "git-subdir", url: "https://github.com/ojungo69/flareplan.git", path: "plugin", ref: "v" + VERSION },
    })]);
    expect(existsSync(new URL("../plugin/package.json", import.meta.url))).toBe(false);
  });
});
