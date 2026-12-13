#!/usr/bin/env node
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

const root = join(import.meta.dirname, "..");
const runtime = process.versions.bun ? "bun" : "node";
const read = (file) => readFileSync(join(root, file), "utf8");
const json = (value) => JSON.stringify(value, null, 2) + "\n";

function bundle(repo) {
  const server = ["src/mcp.ts", "dist/mcp.js"].map((file) => join(root, file))
    .find((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!server) throw new Error("Missing the FlarePlan server entry point.");
  createRequire(import.meta.url).resolve("@modelcontextprotocol/server/stdio");

  const files = new Map();
  for (const file of [
    ".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json",
    "plugin/plugin.json", "plugin/.antigravity-plugin/plugin.json", "plugin/skills/flareplan/SKILL.md",
  ]) files.set(file, read(file));

  const claude = "plugin/.claude-plugin/plugin.json";
  const manifest = JSON.parse(read(claude));
  delete manifest.hooks;
  files.set(claude, json(manifest));

  for (const file of ["plugin/.mcp.json", "plugin/mcp.json", "plugin/mcp_config.json"]) {
    const config = JSON.parse(read(file));
    const mcp = config.mcpServers.flareplan;
    mcp.command = process.execPath;
    mcp.args = [server, "--allow-network", ...(repo ? ["--advice-repo", repo] : [])];
    // Codex 0.177 ignores absolute command names. Keep the paths as distinct arguments.
    if (file === "plugin/mcp.json") {
      mcp.command = process.platform === "win32" ? runtime : "env";
      if (mcp.command === "env") mcp.args.unshift(process.execPath);
    }
    files.set(file, json(config));
  }
  return files;
}

const usage = "Usage: flareplan-plugin <new-directory> [--advice-repo PATH]";
const args = process.argv.slice(2);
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
    const files = bundle(repo);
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
