#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { enterPinnedRepo } from "./core/pinned-repo.ts";
import { startupOptions } from "./mcp/context.ts";
import { createServer } from "./mcp/tools.ts";

const usage = "Usage: flareplan-mcp [--allow-network] [--repo PATH | --advice-repo PATH]";
if (process.argv.length === 3 && process.argv[2] === "--help") {
  process.stderr.write(usage + "\n");
} else {
  try {
    const options = await startupOptions(process.argv.slice(2));
    if (options.repo) await enterPinnedRepo(options.repo);
    serveStdio(() => createServer(options), {
      onerror: () => { process.stderr.write("flareplan-mcp: stdio protocol error\n"); },
    });
  } catch {
    process.stderr.write("flareplan-mcp: invalid startup options or unavailable repository\n" + usage + "\n");
    process.exitCode = 2;
  }
}
