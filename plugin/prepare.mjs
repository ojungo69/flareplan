#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const root = join(import.meta.dirname, "..");
const read = (file) => readFileSync(join(root, file), "utf8");
const json = (value) => JSON.stringify(value, null, 2) + "\n";

function hookLauncher(files, entry) {
  if (process.platform === "win32") {
    // Bind the module from this installation when preparing the copy. No runtime argument selects code.
    const url = JSON.stringify(pathToFileURL(entry).href);
    files.set("plugin/hooks/quiet.mjs", `try {
  const { runFromStdin } = await import(${url});
  await runFromStdin();
} catch {
  process.exit(0);
}
`);
    return { command: process.execPath, args: ["${CLAUDE_PLUGIN_ROOT}/hooks/quiet.mjs"] };
  }
  // A moved runtime must stay silent. Paths are separate arguments, never shell text.
  return { command: "/bin/sh", args: ["-c", '"$1" "$2" 2>/dev/null || :', "flareplan-hook", process.execPath, entry] };
}

function prepareClaude(files, server, withHooks) {
  const claude = "plugin/.claude-plugin/plugin.json";
  const manifest = JSON.parse(read(claude));
  // Local copies already have a server and runtime.
  const downloads = new Set(["github.com", "release-assets.githubusercontent.com", "nodejs.org"]);
  manifest.network.hosts = manifest.network.hosts.filter(host => !downloads.has(host));
  if (withHooks) {
    const file = "plugin/hooks/claude.json";
    const hooks = JSON.parse(read(file));
    const entry = join(dirname(server), "hooks", server.endsWith(".ts") ? "run.ts" : "run.js");
    if (!statSync(entry).isFile()) throw new Error("Missing the Claude hook entry point.");
    const launcher = hookLauncher(files, entry);
    for (const hook of Object.values(hooks.hooks).flat().flatMap(group => group.hooks)) Object.assign(hook, launcher);
    manifest.hooks = "./hooks/claude.json";
    files.set(file, json(hooks));
  }
  files.set(claude, json(manifest));
}

function bundle(repo, withHooks) {
  const server = ["src/mcp.ts", "dist/mcp.js"].map((file) => join(root, file))
    .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!server) throw new Error("Missing the FlarePlan server entry point.");
  createRequire(import.meta.url).resolve("@modelcontextprotocol/server/stdio");

  const files = new Map();
  const icon = "plugin/assets/logo.png";
  files.set(icon, readFileSync(join(root, icon)));
  // OMP falls back to the relative Claude catalog here. Its public catalog would fetch another copy.
  for (const file of [
    ".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json",
    "plugin/plugin.json", "plugin/.antigravity-plugin/plugin.json", "plugin/skills/flareplan/SKILL.md",
    "plugin/skills/flareplan/references/project.md",
  ]) files.set(file, read(file));

  prepareClaude(files, server, withHooks);

  for (const file of ["plugin/.mcp.json", "plugin/mcp.json", "plugin/mcp_config.json"]) {
    const config = JSON.parse(read(file));
    const mcp = config.mcpServers.flareplan;
    mcp.command = process.execPath;
    mcp.args = [server, "--allow-network", ...(repo ? ["--advice-repo", repo] : [])];
    // Codex 0.177 ignores absolute command names. Keep the paths as distinct arguments.
    if (file === "plugin/mcp.json") {
      mcp.command = process.platform === "win32" ? "node" : "env";
      if (mcp.command === "env") mcp.args.unshift(process.execPath);
    }
    files.set(file, json(config));
  }
  return files;
}

const usage = "Usage: node plugin/prepare.mjs <new-directory> [--advice-repo PATH] [--claude-hooks]";
const args = process.argv.slice(2);
const withHooks = args.length > 1 && args.at(-1) === "--claude-hooks";
if (withHooks) args.pop();
const destination = args[0];
const scoped = args.length === 3 && args[1] === "--advice-repo" && args[2] && !args[2].startsWith("-");
if (args.length === 1 && destination === "--help") {
  console.log(usage);
} else if ((args.length !== 1 && !scoped) || !destination || destination.startsWith("-")) {
  console.error(usage);
  process.exitCode = 2;
} else {
  let advice = "Choose an existing project directory for read-only advice.";
  try {
    const repo = scoped ? realpathSync(args[2]) : undefined;
    if (repo && !statSync(repo).isDirectory()) throw new Error(advice);
    advice = "Use a complete FlarePlan runtime with its dependencies installed.";
    const files = bundle(repo, withHooks);
    advice = "Choose a new directory in an existing writable parent.";
    const output = join(realpathSync(dirname(destination)), basename(destination));
    mkdirSync(output, { mode: 0o700 });
    advice = "Could not finish writing the plugin files. Use a new directory to retry.";
    for (const [file, content] of files) {
      const target = join(output, file);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, content, { flag: "wx", mode: 0o600 });
    }
    console.log("Prepared the local FlarePlan plugins.");
  } catch {
    console.error("FlarePlan: " + advice);
    process.exitCode = 2;
  }
}
