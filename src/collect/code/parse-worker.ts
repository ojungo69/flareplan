// The parser child (spec §8.1), started by scan.ts with a minimal env. JSON comes in on stdin; one JSON line
// per result goes out on stdout. It reads no file and never writes parser messages, which can quote the source.
import { setHome } from "../../core/home-path.ts";
import { analyzeFile } from "./analyze.ts";
import { analyzeConfig } from "./config-literal.ts";

process.stdout.on("error", () => process.exit(1));

async function writeLine(line: string): Promise<void> {
  if (!process.stdout.write(`${line}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}

async function handleRequest(request: Record<string, unknown>, persistent: boolean): Promise<void> {
  // The parent's home, before any check: this child runs without HOME, and so never asks for its own (decision 21).
  setHome(typeof request.home === "string" ? request.home : "");
  if (request.mode === "config") {
    await writeLine(JSON.stringify(analyzeConfig(request.file as Parameters<typeof analyzeConfig>[0])));
  } else {
    // One line per file, as each finishes: if a later file crashes the child, these results still count.
    const bindings = (request.bindings ?? {}) as Parameters<typeof analyzeFile>[1];
    for (const file of request.files as Parameters<typeof analyzeFile>[0][]) {
      await writeLine(JSON.stringify(analyzeFile(file, bindings)));
    }
  }
  if (persistent) {
    await writeLine(JSON.stringify({ done: true, id: request.id }));
  }
}

process.stdin.setEncoding("utf8");
if (process.argv.includes("--persistent")) {
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) await handleRequest(JSON.parse(line) as Record<string, unknown>, true);
      nl = buf.indexOf("\n");
    }
  }
  const rest = buf.trim();
  if (rest.length > 0) await handleRequest(JSON.parse(rest) as Record<string, unknown>, true);
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  await handleRequest(JSON.parse(input) as Record<string, unknown>, false);
}
