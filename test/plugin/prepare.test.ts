import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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

it("documents the source entry point for preparing a local copy", () => {
  const help = run(prepare, "--help");
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("node plugin/prepare.mjs <new-directory>");
  expect(read(prepare)).toMatch(/^#!\/usr\/bin\/env node\r?\n/);
});

it("uses Node for a Codex launcher without env on Windows", () => {
  // Only exercise manifest generation. Native Windows host discovery is a separate check.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    Object.defineProperty(process, "platform", { value: "win32" });
    await import("node:url").then(m => import(m.pathToFileURL(process.argv[1]).href));
  `, prepare, "win"], { cwd, env: { PATH: "", HOME: cwd }, encoding: "utf8" });
  expect(result.status).toBe(0);
  const config = json(join(cwd, "win/plugin/mcp.json"));
  expect(config.mcpServers.flareplan).toMatchObject({ command: "node", args: [join(root, "src/mcp.ts"), "--allow-network"] });
});

it("pins Windows hooks to the preparing installation and ignores any path supplied at invocation", () => {
  const install = join(cwd, "copy #1 & 2");
  for (const name of ["plugin", ".agents/plugins", ".claude-plugin"]) cpSync(join(root, name), join(install, name), { recursive: true });
  symlinkSync(join(root, "node_modules"), join(install, "node_modules"), "junction");
  mkdirSync(join(install, "dist/hooks"), { recursive: true });
  writeFileSync(join(install, "package.json"), '{"type":"module"}');
  writeFileSync(join(install, "dist/mcp.js"), "");
  const entry = join(install, "dist/hooks/run.js");
  writeFileSync(entry, "export function runFromStdin() { process.stdin.pipe(process.stdout); }");
  const other = join(cwd, "another program.mjs");
  writeFileSync(other, 'process.stdout.write("other")');
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    Object.defineProperty(process, "platform", { value: "win32" });
    await import("node:url").then(m => import(m.pathToFileURL(process.argv[1]).href));
  `, join(install, "plugin/prepare.mjs"), "windows copy", "--claude-hooks"], {
    cwd, env: { PATH: "", HOME: cwd }, encoding: "utf8",
  });
  expect(result.status).toBe(0);
  const dir = join(cwd, "windows copy/plugin");
  const { hooks } = json(join(dir, "hooks/claude.json"));
  for (const type of ["SessionStart", "PostToolUse"]) {
    const [hook] = hooks[type][0].hooks;
    expect(hook.command).toBe(process.execPath);
    const script = hook.args[0].replace("${CLAUDE_PLUGIN_ROOT}", dir);
    const invoke = (...extra: string[]) => spawnSync(hook.command, [script, ...extra], {
      input: "{}", encoding: "utf8", cwd, env: { HOME: cwd, PATH: "" },
    });
    expect(invoke(other)).toMatchObject({ status: 0, stdout: "{}", stderr: "" });
    expect(hook.args).toEqual(["${CLAUDE_PLUGIN_ROOT}/hooks/quiet.mjs"]);
    expect(invoke()).toMatchObject({ status: 0, stdout: "{}", stderr: "" });
  }
  rmSync(entry);
  expect(run(join(dir, "hooks/quiet.mjs"))).toMatchObject({ status: 0, stdout: "", stderr: "" });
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
    "plugin/plugin.json", "plugin/.antigravity-plugin/plugin.json", "plugin/skills/flareplan/SKILL.md",
    "plugin/skills/flareplan/references/project.md", "plugin/assets/logo.png"];
  for (const file of copied) expect(readFileSync(join(output, file)).equals(readFileSync(join(root, file)))).toBe(true);
  expect(json(join(output, ".claude-plugin/marketplace.json")).plugins[0].description).toMatch(/GitHub installs/i);
  // OMP prefers its own catalog. A prepared copy must use the local plugin, even with project access.
  expect(existsSync(join(output, ".omp-plugin/marketplace.json"))).toBe(false);
  expect(json(join(output, ".claude-plugin/marketplace.json")).plugins[0].source).toBe("./plugin");
  const claude = "plugin/.claude-plugin/plugin.json";
  const original = json(join(root, claude));
  expect(original.hooks).toBeUndefined();
  expect(original.network.hosts).toContain("nodejs.org");
  original.network.hosts = ["developers.cloudflare.com", "www.cloudflare.com", "blog.cloudflare.com", "raw.githubusercontent.com"];
  expect(json(join(output, claude))).toEqual(original);
  const configs = ["plugin/.mcp.json", "plugin/mcp.json", "plugin/mcp_config.json"];
  const entry = join(root, "src/mcp.ts");
  for (const file of configs) {
    const original = json(join(root, file));
    const server = original.mcpServers.flareplan;
    expect(server.command).toBe("sh");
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

it("adds Claude hooks only on request and pins their host runtime outside the copied plugin", () => {
  const output = join(cwd, "with hooks");
  expect(run(prepare, output, "--claude-hooks").status).toBe(0);
  const dir = join(output, "plugin");
  expect(json(join(dir, ".claude-plugin/plugin.json")).hooks).toBe("./hooks/claude.json");
  const { hooks } = json(join(dir, "hooks/claude.json"));
  expect(Object.keys(hooks).sort()).toEqual(["PostToolUse", "SessionStart"]);
  for (const type of ["PostToolUse", "SessionStart"]) {
    const [command] = hooks[type][0].hooks;
    expect(command).toMatchObject({ type: "command", timeout: 10 });
    const entry = join(root, "src/hooks/run.ts");
    const windows = process.platform === "win32";
    const launch: string[] = [command.command, ...command.args];
    if (windows) {
      expect(launch).toEqual([process.execPath, "${CLAUDE_PLUGIN_ROOT}/hooks/quiet.mjs"]);
      expect(existsSync(join(dir, "hooks/quiet.mjs"))).toBe(true);
      continue;
    }
    expect(launch.slice(-2)).toEqual([process.execPath, entry]);
    for (const missing of [entry, process.execPath]) {
      const [file, ...args] = launch.map(value =>
        value === missing ? join(cwd, "was here $(touch selected)") : value);
      const result = spawnSync(file!, args, { cwd, input: "{}", encoding: "utf8", env: { PATH: "/bin:/usr/bin", HOME: cwd } });
      expect(result).toMatchObject({ status: 0, stdout: "", stderr: "" });
      expect(existsSync(join(cwd, "selected"))).toBe(false);
    }
  }
  expect(hooks.PostToolUse[0].matcher).toBe("Edit|Write");
  expect(json(join(dir, ".mcp.json")).mcpServers.flareplan.args).toEqual([join(root, "src/mcp.ts"), "--allow-network"]);
  expect(existsSync(join(dir, "hooks/hooks.json"))).toBe(false);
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
