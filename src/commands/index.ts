import type { Command } from "./context.ts";
import { type CommandHelp, help, HELP } from "./help.ts";

/** Resolve only the requested verb. Every import path is fixed in this table. */
const TABLE = {
  help,
  start: async (...args) => (await import("./start.ts")).start(...args),
  init: async (...args) => (await import("./init.ts")).init(...args),
  inspect: async (...args) => (await import("./inspect.ts")).inspect(...args),
  discover: async (...args) => (await import("./discover.ts")).discover(...args),
  products: async (...args) => (await import("./products.ts")).products(...args),
  recommend: async (...args) => (await import("./recommend.ts")).recommend(...args),
  catalog: async (...args) => (await import("./catalog.ts")).catalog(...args),
  req: async (...args) => (await import("./req.ts")).req(...args),
  proposal: async (...args) => (await import("./proposal.ts")).proposal(...args),
  review: async (...args) => (await import("./review.ts")).review(...args),
  check: async (...args) => (await import("./check.ts")).check(...args),
  attest: async (...args) => (await import("./attest.ts")).attest(...args),
  sources: async (...args) => (await import("./sources.ts")).sources(...args),
  facts: async (...args) => (await import("./facts.ts")).facts(...args),
  changes: async (...args) => (await import("./changes.ts")).changes(...args),
  change: async (...args) => (await import("./change.ts")).change(...args),
  cost: async (...args) => (await import("./cost.ts")).cost(...args),
  next: async (...args) => (await import("./next.ts")).next(...args),
  explain: async (...args) => (await import("./explain.ts")).explain(...args),
  "explain-code": async (...args) => (await import("./explain-code.ts")).explainCode(...args),
  report: async (...args) => (await import("./report.ts")).report(...args),
  doctor: async (...args) => (await import("./doctor.ts")).doctor(...args),
  decision: async (...args) => (await import("./decision.ts")).decision(...args),
  obligation: async (...args) => (await import("./obligation.ts")).obligation(...args),
  suppress: async (...args) => (await import("./suppress.ts")).suppress(...args),
  trust: async (...args) => (await import("./trust.ts")).trust(...args),
} satisfies Record<string, Command>;
export const COMMANDS: Readonly<Record<string, Command>> = TABLE;

/** The help entry of every command: one missing is a type error (help.ts cannot import this file, so it is typed here). */
export const COMMAND_HELP: Readonly<Record<keyof typeof TABLE, CommandHelp>> = HELP;
