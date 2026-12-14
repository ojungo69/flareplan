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

  it("shows the same square icon in the Codex, Claude and Antigravity plugin pickers", () => {
    const ui = json("plugin/plugin.json").extensions["com.openai"].interface;
    const paths = [ui.composerIcon, ui.logo, json("plugin/.claude-plugin/plugin.json").icon,
      json("plugin/.antigravity-plugin/plugin.json").logo];
    for (const path of paths) {
      expect(path).toMatch(/^(?:\.\/)?assets\/logo\.png$/);
      const bytes = readFileSync(new URL("plugin/" + path, root));
      expect(bytes.subarray(1, 4).toString("ascii")).toBe("PNG");
      const width = bytes.readUInt32BE(16);
      expect(width).toBe(bytes.readUInt32BE(20));
      expect(width).toBeGreaterThanOrEqual(512);
      expect(width).toBeLessThanOrEqual(2048);
    }
  });

  it("resolves the plugin's own launcher as a path argument even when the client has no FlarePlan command", () => {
    const portable = json("plugin/mcp.json");
    expect(portable.$schema).toBe("https://agent-plugins.org/schemas/1.0.0/mcp.schema.json");
    const command = { command: "sh", args: ["${PLUGIN_ROOT}/scripts/start-mcp"] };
    expect(portable.mcpServers).toEqual({ flareplan: { type: "stdio", ...command } });
    expect(json("plugin/mcp_config.json").mcpServers).toEqual({ flareplan: command });
    expect(json("plugin/.mcp.json").mcpServers).toEqual({
      flareplan: { command: "sh", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/start-mcp"] },
    });
  });
});
