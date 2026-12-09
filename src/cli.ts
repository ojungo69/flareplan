#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type CommandContext, readCommandLine, runCommand } from "./commands/context.ts";
import { help } from "./commands/help.ts";
import { COMMANDS } from "./commands/index.ts";
import { httpFetcher } from "./collect/sources/fetcher.ts";
import { didYouMean, FlareplanError } from "./core/errors.ts";
import { realExec } from "./core/exec.ts";
import { VERSION } from "./core/output.ts";

/** Builds the real environment; `now` is read once, so one run has one clock. */
function realContext(): CommandContext {
  return { cwd: process.cwd(), now: new Date().toISOString(), exec: realExec, fetcher: httpFetcher(), stdout: (s) => void process.stdout.write(s) };
}

/** Returns the exit code. Exported so tests can drive the dispatch with a fake context. */
export async function main(argv: string[], ctx: CommandContext = realContext()): Promise<number> {
  const [name, ...rest] = argv;
  if (name === "--version") {
    ctx.stdout(`${JSON.stringify({ flareplan: VERSION })}\n`);
    return 0;
  }
  const command = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  // A command reads its own line, --help included (runCommand), with its flag types; nothing reads it here first.
  if (command) return command(rest, ctx);
  // Without a known command, only the global flags are read: --json after -- is text, as for every command.
  const json = readCommandLine(argv, {}).json ? ["--json"] : [];
  const asked = (a: string | undefined) => a === "--help" || a === "-h";
  if (name === undefined || asked(name) || (name === "--json" && asked(rest[0]))) return help(json, ctx);
  // Only --json is passed on, so a usage error is not hidden behind an unrelated flag error.
  const names = Object.keys(COMMANDS);
  return runCommand(ctx, name, json, {}, async () => {
    throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a command", got: name, allowed: names, did_you_mean: didYouMean(name, names) });
  });
}

// Never let an exception escape: anything unexpected is an internal error (exit 5). Runs only when this file is
// the entry point (also through an npm bin symlink), so tests can import main.
// A script path that does not resolve (`node -e "import('./dist/cli.js')"` sets argv[1] to "extra") is not the entry point.
const isEntry = (): boolean => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
};
if (isEntry()) {
  process.exitCode = await main(process.argv.slice(2)).catch(() => 5);
}
