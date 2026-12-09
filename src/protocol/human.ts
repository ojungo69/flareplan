import { FlareplanError } from "../core/errors.ts";

/**
 * Human-only verbs (spec §13.1: decision review, obligation waive, suppress add, trust) refuse to run unless stdin is
 * a terminal. That deters an agent's Bash tool from running them as it is; it is not a guarantee, since a
 * pseudo-terminal (script, expect, tmux) passes the check too. `isTTY` is injectable for tests.
 */
export function requireTty(op: string, isTTY: boolean = process.stdin.isTTY === true): void {
  if (!isTTY) throw new FlareplanError("E_NEEDS_TTY", { path: op, expected: "an interactive terminal (run this command yourself in a terminal)" });
}
