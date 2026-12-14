#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { main } from "./main.ts";

export { main };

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
