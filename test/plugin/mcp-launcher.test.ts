import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const launcher = fileURLToPath(new URL("../../plugin/scripts/flareplan-mcp", import.meta.url));

it("starts the checkout's MCP executable from another working directory", () => {
  const result = spawnSync(launcher, ["--help"], { cwd: tmpdir(), encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("--allow-network");
});

it("explains how to select a runtime when only the plugin files were copied", async () => {
  const base = await mkdtemp(join(tmpdir(), "fp-mcp-launcher-"));
  try {
    const scripts = join(base, "plugin", "scripts");
    await mkdir(scripts, { recursive: true });
    const detached = join(scripts, "flareplan-mcp");
    await copyFile(launcher, detached);
    const result = spawnSync(detached, ["--help"], { cwd: tmpdir(), encoding: "utf8" });
    expect(result.status).toBe(127);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("complete FlarePlan checkout");
    expect(result.stderr).not.toMatch(/\b(npm|bun|npx)\b/i);
    expect(result.stderr).not.toContain(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
