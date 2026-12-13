import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");
const prepare = join(root, "plugin/prepare.mjs");
const read = (file: string) => readFileSync(file, "utf8");
const json = (file: string) => JSON.parse(read(file));
let cwd: string;

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "flareplan local plugins ")));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function run(script: string, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd, env: { PATH: "", HOME: cwd, FLAREPLAN_HOME: cwd }, encoding: "utf8",
  });
  const output = result.stdout + result.stderr;
  expect([cwd, root, process.execPath].some((p) => output.includes(p))).toBe(false);
  return result;
}

it("lets package managers link the existing plugin preparation command", () => {
  expect(json(join(root, "package.json")).bin["flareplan-plugin"]).toBe("plugin/prepare.mjs");
  expect(read(prepare)).toMatch(/^#!\/usr\/bin\/env node\r?\n/);
});

it("uses the selected runtime name for a Codex launcher without env on Windows", () => {
  // Only exercise manifest generation. Native Windows host discovery is a separate check.
  for (const runtime of ["node", "bun"]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
      Object.defineProperty(process, "platform", { value: "win32" });
      if (process.argv[2] === "bun") Object.defineProperty(process.versions, "bun", { value: "test" });
      await import("node:url").then(m => import(m.pathToFileURL(process.argv[1]).href));
    `, prepare, runtime], { cwd, env: { PATH: "", HOME: cwd }, encoding: "utf8" });
    expect(result.status).toBe(0);
    const config = json(join(cwd, runtime, "plugin/mcp.json"));
    expect(config.mcpServers.flareplan.command).toBe(runtime);
  }
});

it("explains the required new directory and rejects extra arguments without writing", () => {
  const help = run(prepare, "--help");
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("<new-directory>");
  for (const args of [[], [""], ["--repo"], ["one", "two"], ["missing/child"]]) {
    expect(run(prepare, ...args).status).toBe(2);
  }
  expect(readdirSync(cwd)).toEqual([]);
});

it("refuses both an existing destination and a dangling symlink", () => {
  const target = join(cwd, "existing");
  mkdirSync(target);
  symlinkSync(target, join(cwd, "linked"));
  symlinkSync(join(cwd, "absent"), join(cwd, "dangling"));
  for (const dest of ["existing", "linked", "dangling"]) {
    expect(run(prepare, dest).status).toBe(2);
  }
  expect(readdirSync(target)).toEqual([]);
  expect(existsSync(join(cwd, "absent"))).toBe(false);
});

it("refuses a detached plugin before creating the destination", () => {
  mkdirSync(join(cwd, "plugin"));
  const detached = join(cwd, "plugin/prepare.mjs");
  copyFileSync(prepare, detached);
  const result = run(detached, "local");
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("runtime");
  expect(existsSync(join(cwd, "local"))).toBe(false);
});

it("prepares only the shared skill, marketplaces and public plugins, then starts stdio without a global FlarePlan installation", () => {
  const output = join(cwd, "local copy");
  expect(run(prepare, output).status).toBe(0);
  expect(statSync(output).mode & 0o077).toBe(0);
  const copied = [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json",
    "plugin/plugin.json", "plugin/.antigravity-plugin/plugin.json", "plugin/skills/flareplan/SKILL.md"];
  for (const file of copied) expect(read(join(output, file))).toBe(read(join(root, file)));
  const claude = "plugin/.claude-plugin/plugin.json";
  const original = json(join(root, claude));
  expect(original.hooks).toBe("./hooks/claude.json");
  delete original.hooks;
  expect(json(join(output, claude))).toEqual(original);
  const configs = ["plugin/.mcp.json", "plugin/mcp.json", "plugin/mcp_config.json"];
  const entry = join(root, "src/mcp.ts");
  for (const file of configs) {
    const original = json(join(root, file));
    const server = original.mcpServers.flareplan;
    expect(server.command).toBe("flareplan-mcp");
    const portable = file === "plugin/mcp.json";
    const windows = process.platform === "win32";
    // Codex ignores an absolute command, even when the skill and plugin both appear installed.
    const portableCommand = windows ? "node" : "env";
    server.command = portable ? portableCommand : process.execPath;
    server.args = [...(portable && !windows ? [process.execPath] : []), entry, "--allow-network"];
    expect(json(join(output, file))).toEqual(original);
    expect(statSync(join(output, file)).mode & 0o077).toBe(0);
  }
  const files = readdirSync(output, { recursive: true, encoding: "utf8" })
    .filter((file) => statSync(join(output, file)).isFile());
  expect(files.sort()).toEqual([...copied, claude, ...configs].sort());
  const smoke = run(join(root, "scripts/mcp-pack-smoke.mjs"), join(output, "plugin/mcp.json"),
    cwd, json(join(root, "package.json")).version, entry);
  expect(smoke.status).toBe(0);
  expect(readdirSync(cwd)).toEqual(["local copy"]);
});

it("can bind a separate read-only advice connection to one chosen directory in every layout", () => {
  const project = join(cwd, "trusted project");
  mkdirSync(project);
  const result = run(prepare, "scoped", "--advice-repo", "trusted project");
  expect(result.status).toBe(0);
  for (const file of [".mcp.json", "mcp.json", "mcp_config.json"]) {
    const server = json(join(cwd, "scoped/plugin", file)).mcpServers.flareplan;
    expect(server.args.slice(-3)).toEqual(["--allow-network", "--advice-repo", project]);
    expect(server.args).not.toContain("--repo");
  }
  expect(readdirSync(project)).toEqual([]);
  for (const args of [["--advice-repo"], ["--advice-repo", ""], ["--advice-repo", "absent"], ["--advice-repo", prepare], ["--repo", project]]) {
    expect(run(prepare, "other", ...args).status).toBe(2);
    expect(existsSync(join(cwd, "other"))).toBe(false);
  }
});
