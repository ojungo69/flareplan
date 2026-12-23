import { didYouMean, FlareplanError } from "../core/errors.ts";
import { VERSION } from "../core/output.ts";
import type { Envelope } from "../core/schema/actions.ts";
import { type Command, runCommand } from "./context.ts";

export interface CommandHelp {
  summary: string;
  /** Exact invocations, one per line, each starting with `flareplan <command>`. */
  usage: readonly string[];
  /** The whole command needs a person at a terminal; a command where only some subcommands do says so in its usage. */
  personOnly?: true;
}

/** One entry per command; test/commands/help.test.ts checks that every flag named here is one the command accepts. */
export const HELP = {
  help: { summary: "Lists the commands, or shows one command's usage.", usage: ["flareplan help [<command>]"] },
  init: { summary: "Creates .flareplan/ for the repository.", usage: ["flareplan init [--project <name>]"] },
  start: { summary: "Drafts a requirement from the user's words, with questions as Actions.", usage: ['flareplan start "<the requirement in your words>"'] },
  req: {
    summary: "Answers a requirement's question; links code to it, or removes a link.",
    usage: ["flareplan req answer REQ-… Q-… --value <v>", "flareplan req link REQ-… --code <key>", "flareplan req unlink REQ-… --code <key>"],
  },
  products: {
    summary: "Find and compare products from the official Cloudflare indexes with cited material for each option.",
    usage: [
      "flareplan products list [--offset N] [--limit N] [--offline]",
      "flareplan products search --query <requirement> [--offset N] [--limit N] [--offline | --updates | --archive [--archive-page N]] [--publication-offset N]",
      "flareplan products compare <slug>... [--query <requirement>] [--offline]",
      "flareplan products compare <slug>... --query <requirement> --verify",
    ],
  },
  recommend: {
    summary: "Compare designs for your project and plan. Use --roles for separate jobs, --archive for launch research, --lang ja for Japanese labels and --json for evidence.",
    usage: [
      "flareplan recommend --query <goal> [--roles <job,job>] [--current <id,id>] [--exclude <id,id>] [--workers-plan free|paid] [--zone-plan free|pro|business|enterprise] [--ga-only] [--offline | --archive]",
      "flareplan recommend --project --query <goal> [--repo <directory>] [--offline | --archive]",
      "flareplan recommend --requirement REQ-… [--query <extra context>] [--offline | --archive]",
    ],
  },
  catalog: { summary: "Manage this project's reviewed links between products, capabilities and source facts.", usage: ["flareplan catalog links", "flareplan catalog link <product-slug> --capability <id> --fact <SF-id> (person-only)", "flareplan catalog unlink <product-slug> --capability <id> --fact <SF-id> (person-only)"] },
  discover: { summary: "Compare Cloudflare designs against a requirement and find recent official announcements to investigate.", usage: ["flareplan discover REQ-… [--query <local keywords>] [--offline | --updates | --archive [--archive-page N]] [--grep <term>] [--publication-offset N]"] },
  proposal: {
    summary: "Scaffolds a proposal; checks one.",
    usage: ["flareplan proposal new REQ-… --key <key>", "flareplan proposal validate <proposal.json>"],
  },
  review: {
    summary: "Records a decision from a proposal, runs the rules, writes the ADR; --packet and --judgments for the semantic review.",
    usage: [
      "flareplan review <proposal.json> [--rebase] [--strict]",
      "flareplan review --packet DEC-…",
      "flareplan review --judgments <file>",
      "flareplan review --adr DEC-…",
    ],
  },
  attest: { summary: "Runs a registered test and its negative control; records the run.", usage: ["flareplan attest OBL-… [--allow-remote <binding|key-path|OBL-…|token>[,…]]"] },
  check: {
    summary: "Runs the rules, reusing results whose inputs did not change; --full also reviews decisions and manual conditions.",
    usage: ["flareplan check [--strict] [--changed] [--full]"],
  },
  inspect: {
    summary: "Takes the code snapshot; with --account, a read-only account listing.",
    usage: ["flareplan inspect [--account]", "flareplan inspect --account --confirm-label <label> (person-only)"],
  },
  next: { summary: "What to do next, in order; --brief for a short form.", usage: ["flareplan next [--limit <n>] [--for REQ-…] [--brief]"] },
  explain: { summary: "Why a decision stands.", usage: ["flareplan explain DEC-…"] },
  "explain-code": { summary: "What an error code means.", usage: ["flareplan explain-code E_…"] },
  facts: {
    summary: "Lists, shows and searches documentation facts; resolve, review and retire are person-only.",
    usage: [
      "flareplan facts list",
      "flareplan facts show SF-…",
      "flareplan facts search <word>…",
      "flareplan facts resolve SF-… --reason <why> (person-only)",
      "flareplan facts review SF-… (person-only)",
      "flareplan facts retire SF-… --reason <why> (person-only)",
    ],
  },
  sources: {
    summary: "Registers a documentation page with a checked quote; re-fetches the pages.",
    usage: [
      "flareplan sources add <url> --key <key> --quote <text> --claim <text> --applies-to <key>",
      "flareplan sources sync",
      "flareplan sources show <url> [--grep <word>]",
    ],
  },
  changes: {
    summary: "Recheck recorded decisions. Use --updates to match announcements to choices and requirements separately from confirmed impacts.",
    usage: [
      "flareplan changes --offline",
      "flareplan changes [--refresh-sources]",
      "flareplan changes [--refresh-sources] (--updates | --archive [--archive-page N]) [--grep <term>] [--publication-offset N]",
      "flareplan changes [--refresh-sources] --grep <term> [--publication-offset N]",
    ],
  },
  change: { summary: "The agent's verdict on one impact.", usage: ["flareplan change triage IMP-… --verdict <verdict>"] },
  cost: { summary: "A price-list estimate from usage.yaml, never an invoice.", usage: ["flareplan cost [--account]"] },
  report: { summary: "The records as Markdown, JSON or HTML; Actions and exit code as for check without --full.", usage: ["flareplan report [--format md|json|html]"] },
  doctor: { summary: "Checks the state root, the private home and the ledger for damage or hand edits.", usage: ["flareplan doctor"] },
  decision: {
    summary: "Person-only: marks a decision reviewed, or judges a manual reconsider-when condition.",
    usage: [
      "flareplan decision review DEC-…",
      "flareplan decision judge DEC-… --candidate <key> --condition <n> (--holds | --does-not-hold) [--until <YYYY-MM-DD>]",
    ],
    personOnly: true,
  },
  obligation: { summary: "Person-only: waives an obligation, with a reason.", usage: ['flareplan obligation waive OBL-… --reason "<why>"'], personOnly: true },
  suppress: {
    summary: "Person-only: suppresses a finding until a date or until a fact changes; confirms migrated suppressions.",
    usage: [
      "flareplan suppress add (--decision DEC-… | --fact SF-…) --reason <why> --until <YYYY-MM-DD>",
      "flareplan suppress add --fact SF-… --reason <why> --until-fact-changes",
      "flareplan suppress migrate [--confirm-digest <digest>]",
    ],
    personOnly: true,
  },
  trust: { summary: "Person-only: lets the Claude Code hooks act in this repository, until its flareplan.yaml changes.", usage: ["flareplan trust"], personOnly: true },
} as const satisfies Record<string, CommandHelp>;

const GLOBAL_OPTIONS = "--json, --repo <dir>, --state-dir <dir>, --allow-needs, --lang en|ja";
const DOCS = "https://github.com/ojungo69/flareplan#readme";

const table = HELP as Readonly<Record<string, CommandHelp>>;
const entry = (name: string) => ({ name, summary: table[name]!.summary, usage: table[name]!.usage, person_only: table[name]!.personOnly === true });
type Entry = ReturnType<typeof entry>;

function render(env: Envelope): string {
  const commands = (env.results[0] as { commands: Entry[] }).commands;
  const [one] = commands;
  if (commands.length === 1 && one) return [`flareplan ${one.name}: ${one.summary}`, "", ...one.usage.map((u) => `  ${u}`), "", `Global options: ${GLOBAL_OPTIONS}`].join("\n");
  const width = Math.max(...commands.map((c) => c.name.length));
  return [
    `flareplan ${VERSION}: design decisions for Cloudflare Workers projects, with the evidence behind them.`,
    "",
    "Usage: flareplan <command> [arguments] [--json]",
    "",
    ...commands.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`),
    "",
    `Person-only commands (they refuse without a terminal): ${commands.filter((c) => c.person_only).map((c) => c.name).join(", ")}.`,
    "",
    `Global options: ${GLOBAL_OPTIONS}`,
    "",
    `Run "flareplan help <command>" for a command's usage. Documentation: ${DOCS}`,
  ].join("\n");
}

/** flareplan help [<command>]: also what plain `flareplan`, `--help` and `<command> --help` run. */
export const help: Command = (argv, ctx) =>
  runCommand(ctx, "help", argv, {}, async ({ positionals }) => {
    const names = Object.keys(table);
    const [name, ...extra] = positionals;
    if (name !== undefined && (extra.length > 0 || !Object.hasOwn(table, name))) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "one command name", got: positionals.join(" ").slice(0, 80), allowed: names, did_you_mean: didYouMean(name, names) });
    }
    const commands = (name === undefined ? names : [name]).map(entry);
    return { parts: { results: [{ commands }], actions: [], errors: [], summary: name === undefined ? `${commands.length} commands` : `usage of ${name}` }, render };
  });
