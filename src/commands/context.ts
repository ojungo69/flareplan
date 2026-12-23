import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import type { ExecFn, Fetcher } from "../core/io.ts";
import { buildEnvelope, type EnvelopeParts, printEnvelope, shortReferences } from "../core/output.ts";
import { resolveStateRoot, showsHomePath, type StateRoot } from "../core/paths.ts";
import { redactField, redactOutput } from "../core/redact.ts";
import type { Action, Envelope, ErrorInfo } from "../core/schema/actions.ts";
import { UNSAFE_CHARS } from "../core/schema/common.ts";
import type { CheckResult } from "../core/schema/records.ts";

/** Everything a command may touch besides the filesystem; tests inject fakes (spec §8.2, §8.3). */
export interface CommandContext {
  cwd: string;
  now: string;
  exec: ExecFn;
  fetcher: Fetcher;
  stdout: (s: string) => void;
}

/** `argv` is everything after the command word. Returns the exit code. */
export type Command = (argv: string[], ctx: CommandContext) => Promise<number>;

type FlagType = "boolean" | "string";
export type Flags = Record<string, string | boolean>;

export function unsignedFlag(flags: Flags, name: string): number | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new FlareplanError("E_VALIDATION", { path: "--" + name, expected: "an unsigned decimal safe integer" });
  }
  return Number(value);
}

const GLOBAL_FLAGS: Record<string, FlagType> = { json: "boolean", repo: "string", "state-dir": "string", "allow-needs": "boolean", lang: "string" };
export const LANGS = ["en", "ja"] as const;
export type Lang = (typeof LANGS)[number];

type ParseOptions = NonNullable<Parameters<typeof parseArgs>[0]>["options"];

/** The parser's tokens, or null for a line it cannot read: a huge dash-led argument (read as a cluster of short flags) or a huge number of arguments overflows its stack. */
function tokensOf(argv: string[], options: ParseOptions) {
  try {
    return parseArgs({ args: argv, options, strict: false, allowPositionals: true, tokens: true }).tokens;
  } catch (e) {
    if (e instanceof RangeError) return null;
    throw e;
  }
}

/** Unknown flags and missing values become E_VALIDATION with the offending flag, never Node's own error text. */
export function parseFlags(argv: string[], own: Record<string, FlagType>): { flags: Flags; positionals: string[] } {
  const spec = { ...GLOBAL_FLAGS, ...own };
  const options = Object.fromEntries(Object.entries(spec).map(([name, type]) => [name, { type }]));
  const tokens = tokensOf(argv, options);
  if (!tokens) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "a command line FlarePlan can read (fewer or shorter arguments)", got: "an unreadable command line" });
  const flags: Flags = {};
  const positionals: string[] = [];
  const errors: ErrorInfo[] = [];
  const known = Object.keys(spec).map((n) => `--${n}`);
  for (const t of tokens) {
    if (t.kind === "positional") positionals.push(t.value);
    if (t.kind !== "option") continue;
    const type = spec[t.name];
    if (!type) errors.push({ code: "E_VALIDATION", path: "argv", expected: "a known flag", got: t.rawName, allowed: known, did_you_mean: didYouMean(t.rawName, known) });
    // strict: false lets `--repo --json` take "--json" as the value; a value that looks like a flag is a missing value (write --repo=--x to mean it).
    else if (type === "string" ? typeof t.value !== "string" || (!t.inlineValue && t.value.startsWith("--")) : t.value !== undefined) {
      errors.push({ code: "E_VALIDATION", path: "argv", expected: type === "string" ? `${t.rawName} <value>` : `${t.rawName} without a value`, got: t.rawName });
    } else flags[t.name] = t.value ?? true;
  }
  const lang = flags.lang;
  if (typeof lang === "string" && !(LANGS as readonly string[]).includes(lang)) {
    errors.push({ code: "E_VALIDATION", path: "--lang", expected: "--lang en or --lang ja", got: lang, allowed: [...LANGS], did_you_mean: didYouMean(lang, LANGS) });
  }
  const [first, ...rest] = errors;
  if (first) throw new FlareplanError(first.code, first, rest);
  return { flags, positionals };
}

/**
 * Reads a command line as the command's own parser does (`own` are its flags), before anything is validated:
 * - `help`: `--help` or `-h` is a flag of its own, not a string flag's value (`--value -h`), not after `--`, and not
 *   part of a cluster of short flags (`-xh`, or `-changed` mistyped for `--changed`);
 * - `json`: `--json` is a flag, or the value a string flag took (`--repo --json`), so the usage error that follows
 *   still prints in the format asked for; after `--` it is text.
 */
export function readCommandLine(argv: string[], own: Record<string, FlagType>): { help: boolean; json: boolean } {
  const options = Object.fromEntries(Object.entries({ ...GLOBAL_FLAGS, ...own }).map(([name, type]) => [name, { type }]));
  const tokens = tokensOf(argv, { ...options, help: { type: "boolean", short: "h" } });
  // A line the parser cannot read is a usage error (parseFlags), and nothing in it tells a flag from a value: any
  // --json counts.
  if (!tokens) return { help: false, json: argv.includes("--json") };
  const end = tokens.findIndex((t) => t.kind === "option-terminator");
  const flags = (end < 0 ? tokens : tokens.slice(0, end)).filter((t) => t.kind === "option");
  return {
    help: flags.some((t) => t.name === "help" && (argv[t.index] === "--help" || argv[t.index] === "-h")),
    json: flags.some((t) => (t.name === "json" && argv[t.index] === "--json") || (t.value === "--json" && !t.inlineValue)),
  };
}

/** Display language of reports and explanations; parseFlags already refused any other value. */
export const langOf = (flags: Flags): Lang => (flags.lang === "ja" ? "ja" : "en");

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

export function stateRootFor(flags: Flags, ctx: CommandContext, readOnly = false): Promise<StateRoot> {
  const stateDir = str(flags["state-dir"]);
  return resolveStateRoot({ readOnly, repo: resolve(ctx.cwd, str(flags.repo) ?? "."), stateDir: stateDir === undefined ? undefined : resolve(ctx.cwd, stateDir) });
}

export function summaryOf(results: readonly CheckResult[], actions: readonly Action[], prefix = ""): string {
  const n = (s: CheckResult["status"]) => results.filter((r) => r.status === s).length;
  const reused = results.filter((r) => r.reused).length;
  return `${prefix}fail ${n("fail")}, unknown ${n("unknown")}, pass ${n("pass")}, not_applicable ${n("not_applicable")}, reused ${reused} of ${results.length}, actions ${actions.length}`;
}

/** Raw values a command must never print; runCommand redacts them from every output, including errors. */
export interface Known {
  accountIds: string[];
  canaries: string[];
}

const unsafeFlag = new RegExp(`[${UNSAFE_CHARS}]`, "u");

/** Check a scope value as entered and as it would appear in a copyable retry command. */
export function canRepeatFlag(value: string, rendered: string, known: Known): boolean {
  return !unsafeFlag.test(rendered) && !showsHomePath(value, ".")
    && redactField(value, known) === value && redactField(rendered, known) === rendered;
}

export interface CommandOutput {
  parts: EnvelopeParts;
  /** Text-mode rendering; without it the envelope's own text form is printed. */
  render?: (env: Envelope) => string;
}

/**
 * An error's `path` as the user should see it: relative to the working directory, or under `~` for the home
 * directory, so a checkout under the home never shows its absolute location (no home paths in output). A path
 * outside both stays absolute. JSON pointers ("/links/code"), relative paths and labels such as "argv" do not start
 * with either base and stay as they are; so the root directory is never a base, as every absolute path starts with it.
 */
export function shownPath(path: string, cwds: readonly string[], home = homedir()): string {
  const under = (base: string) => path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
  for (const base of cwds) if (base.length > 1 && under(base)) return relative(base, path) || ".";
  return home.length > 1 && under(home) ? `~${path.slice(home.length)}` : path;
}

async function withShownPaths(errors: readonly ErrorInfo[], cwd: string): Promise<ErrorInfo[]> {
  if (!errors.some((e) => typeof e.path === "string")) return [...errors];
  // Both spellings of the working directory: an error built from a resolved path (/private/var/…) names the same place.
  const cwds = [...new Set([cwd, await realpath(cwd).catch(() => cwd)])];
  return errors.map((e) => (typeof e.path === "string" ? { ...e, path: shownPath(e.path, cwds) } : e));
}

/** Runs a command body and always prints exactly one envelope; nothing thrown escapes, and no third-party error text is printed. */
export async function runCommand(
  ctx: CommandContext,
  command: string,
  argv: string[],
  own: Record<string, FlagType>,
  body: (args: { flags: Flags; positionals: string[]; known: Known }) => Promise<CommandOutput>,
): Promise<number> {
  // Known before parsing, so a usage error still prints in the requested format.
  const { help: helpAsked, json } = readCommandLine(argv, own);
  if (helpAsked) {
    // help.ts imports this module, so it is loaded only when asked for.
    const { help } = await import("./help.ts");
    return help([command, ...(json ? ["--json"] : [])], ctx);
  }
  // Filled by the body as soon as it holds a raw value (e.g. account IDs from `cf auth whoami`), so the error path
  // redacts them too (spec §14).
  const known: Known = { accountIds: [], canaries: [] };
  let built: { envelope: Envelope; exitCode: number };
  let render: CommandOutput["render"];
  try {
    const args = parseFlags(argv, own);
    const out = await body({ ...args, known });
    const parts = { ...out.parts, errors: await withShownPaths(out.parts.errors, ctx.cwd) };
    built = buildEnvelope(command, parts, { allowNeeds: args.flags["allow-needs"] === true, known });
    render = out.render;
  } catch (e) {
    const errors: ErrorInfo[] = e instanceof FlareplanError ? await withShownPaths(e.infos, ctx.cwd) : [{ code: "E_INTERNAL" }];
    built = buildEnvelope(command, { results: [], actions: [], errors, summary: e instanceof FlareplanError ? e.code : "internal error" });
  }
  if (json) ctx.stdout(printEnvelope(shortReferences(built.envelope), "json", known));
  else ctx.stdout(render ? redactOutput(`${render(built.envelope)}\n`, known) : printEnvelope(built.envelope, "text", known));
  return built.exitCode;
}
