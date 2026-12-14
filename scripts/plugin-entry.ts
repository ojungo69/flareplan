import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer } from "../src/mcp/tools.ts";

// The detached plugin cannot be turned into a project server by passing extra arguments.
if (process.argv.length !== 2) {
  process.stderr.write("FlarePlan: the public plugin accepts no arguments.\n");
  process.exitCode = 2;
} else {
  serveStdio(() => createServer({ allowNetwork: true }), {
    onerror: () => { process.stderr.write("FlarePlan: stdio protocol error\n"); },
  });
}
