// The parser child (spec §8.1), started by scan.ts with a minimal env. JSON comes in on stdin; one JSON line
// per result goes out on stdout. It reads no file and never writes parser messages, which can quote the source.
import { analyzeFile } from "./analyze.ts";
import { analyzeConfig } from "./config-literal.ts";

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const request = JSON.parse(input);
if (request.mode === "config") process.stdout.write(`${JSON.stringify(analyzeConfig(request.file))}\n`);
// One line per file, as each finishes: if a later file crashes the child, these results still count.
else for (const file of request.files) process.stdout.write(`${JSON.stringify(analyzeFile(file, request.bindings ?? {}))}\n`);
