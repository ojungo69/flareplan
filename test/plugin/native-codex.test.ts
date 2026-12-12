import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);
const file = (name: string) => readFileSync(new URL(name, root), "utf8");
const json = (name: string) => JSON.parse(file(name));

describe("the Codex marketplace plugin", () => {
  it("installs the portable plugin root and its shared skill", () => {
    const marketplace = json(".agents/plugins/marketplace.json");
    expect(marketplace.name).toBe("flareplan");
    const [entry] = marketplace.plugins;
    expect(entry.name).toBe("flareplan");
    expect(entry.source).toEqual({ source: "local", path: "./plugin" });
    const dir = entry.source.path;
    const manifest = json(`${dir}/plugin.json`);
    expect(manifest).toMatchObject({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name: entry.name,
      version: json("package.json").version,
    });
    expect(file(`${dir}/skills/flareplan/SKILL.md`)).toMatch(/^---\nname: flareplan\n/);
  });

  it("starts the same public-research runtime in portable and compatible hosts", () => {
    const portable = json("plugin/mcp.json");
    expect(portable.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    const command = { command: "flareplan-mcp", args: ["--allow-network"] };
    expect(portable.mcpServers).toEqual({ flareplan: { type: "stdio", ...command } });
    expect(json("plugin/.mcp.json").mcpServers).toEqual({ flareplan: command });
  });
});
