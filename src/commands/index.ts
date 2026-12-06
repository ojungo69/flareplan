import { check } from "./check.ts";
import type { Command } from "./context.ts";
import { review } from "./review.ts";

/** The command table: the first CLI word selects the command. */
export const COMMANDS: Readonly<Record<string, Command>> = { check, review };
