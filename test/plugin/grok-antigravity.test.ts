import { existsSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

const plugin = new URL("../../plugin/", import.meta.url);
const readJson = (path: string) => JSON.parse(readFileSync(new URL(path, plugin), "utf8"));

it("keeps the entire skill including human-only operations within Antigravity's 24,000-byte body limit", () => {
  const skill = new URL("skills/flareplan/SKILL.md", plugin);
  const body = readFileSync(skill, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "");
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(24_000);
  for (const op of ["facts review", "facts retire", "facts resolve", "suppress migrate", "decision judge"]) {
    expect(body).toContain(op);
  }
  for (const field of ["access.condition_ref", "access.fact_ids", "`either`"]) expect(body).toContain(field);
  const link = /\]\((references\/project\.md)\)/.exec(body);
  expect(link).not.toBeNull();
  expect(readFileSync(new URL(link![1]!, skill), "utf8")).toContain("flareplan check --json");
});

it("gives the native Antigravity plugin the same name as Grok's plugin and the shared skill", () => {
  const { name } = readJson("plugin.json");
  expect(readJson(".antigravity-plugin/plugin.json")).toMatchObject({
    $schema: "https://antigravity.google/schemas/v1/plugin.json",
    name,
    displayName: "FlarePlan",
  });
  expect(existsSync(new URL(`skills/${name}/SKILL.md`, plugin))).toBe(true);
});

it("starts the same MCP script after both clients expand their own plugin root", () => {
  const launch = (name: string, variable: string) => {
    const { command, args } = readJson(name).mcpServers.flareplan;
    return [command, ...args.map((arg: string) => arg.replace(variable, "/addons/my plugin"))];
  };
  const agy = launch("mcp_config.json", "${PLUGIN_ROOT}");
  expect(agy).toEqual(["sh", "/addons/my plugin/scripts/start-mcp"]);
  expect(launch(".mcp.json", "${CLAUDE_PLUGIN_ROOT}")).toEqual(agy);
});

it("keeps the optional Claude hooks out of Grok's automatically loaded hook path", () => {
  expect(existsSync(new URL("hooks/hooks.json", plugin))).toBe(false);
});
