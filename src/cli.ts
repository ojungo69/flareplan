#!/usr/bin/env node
const VERSION = "0.1.0";

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--version")) {
    process.stdout.write(`${JSON.stringify({ flareplan: VERSION })}\n`);
    return 0;
  }
  process.stderr.write("usage: flareplan --version\n");
  return 2;
}

// Never let an exception escape: anything unexpected is an internal error (exit 5).
process.exitCode = await main(process.argv.slice(2)).catch(() => 5);
