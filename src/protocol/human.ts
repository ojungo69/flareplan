import { FlareplanError } from "../core/errors.ts";

/**
 * Human-only verbs (spec §13.1: decision review, obligation waive, suppress add, trust) refuse to run without a
 * terminal, so an agent's Bash tool cannot perform them. `isTTY` is injectable for tests.
 */
export function requireTty(op: string, isTTY: boolean = process.stdin.isTTY === true): void {
  if (!isTTY) throw new FlareplanError("E_NEEDS_TTY", { path: op, expected: "an interactive terminal (run this command yourself in a terminal)" });
}
