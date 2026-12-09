import { attest } from "./attest.ts";
import { change } from "./change.ts";
import { changes } from "./changes.ts";
import { check } from "./check.ts";
import type { Command } from "./context.ts";
import { cost } from "./cost.ts";
import { decision } from "./decision.ts";
import { discover } from "./discover.ts";
import { doctor } from "./doctor.ts";
import { explainCode } from "./explain-code.ts";
import { explain } from "./explain.ts";
import { facts } from "./facts.ts";
import { type CommandHelp, help, HELP } from "./help.ts";
import { init } from "./init.ts";
import { inspect } from "./inspect.ts";
import { next } from "./next.ts";
import { obligation } from "./obligation.ts";
import { proposal } from "./proposal.ts";
import { report } from "./report.ts";
import { req } from "./req.ts";
import { review } from "./review.ts";
import { sources } from "./sources.ts";
import { start } from "./start.ts";
import { suppress } from "./suppress.ts";
import { trust } from "./trust.ts";

/** The command table (spec §13.1): the first CLI word selects the command. Each verb lives in its own file, so
 * parallel owners replace their stub without touching this table. `mcp` is added in P5. */
const TABLE = {
  help, start, init, inspect, discover, req, proposal, review, check, attest, sources, facts, changes, change, cost, next, explain, "explain-code": explainCode, report, doctor, decision, obligation, suppress, trust,
} satisfies Record<string, Command>;
export const COMMANDS: Readonly<Record<string, Command>> = TABLE;

// A command without a help entry is a type error (help.ts cannot import this file, so the check lives here).
const _helpForEveryCommand: Record<keyof typeof TABLE, CommandHelp> = HELP;
void _helpForEveryCommand;
