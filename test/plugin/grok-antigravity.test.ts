import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const plugin = new URL("../../plugin/", import.meta.url);
const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, plugin), "utf8"));

it("gives the native Antigravity plugin the same name as Grok's plugin and the shared skill", () => {
  const { name } = readJson("plugin.json");
  expect(readJson(".antigravity-plugin/plugin.json")).toMatchObject({
    $schema: "https://antigravity.google/schemas/v1/plugin.json",
    name,
    displayName: "FlarePlan",
  });
  expect(existsSync(new URL(`skills/${name}/SKILL.md`, plugin))).toBe(true);
});

it("keeps Antigravity's MCP configuration in sync with the Grok plugin", () => {
  expect(readJson("mcp_config.json")).toEqual(readJson(".mcp.json"));
});

it("keeps the optional Claude hooks out of Grok's automatically loaded hook path", () => {
  expect(existsSync(new URL("hooks/hooks.json", plugin))).toBe(false);
});
