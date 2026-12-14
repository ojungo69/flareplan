#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { StateRoot } from "../core/paths.ts";

// Only node: modules are loaded statically: the rest (the whole rule engine) is imported once a trusted repository is
// found, so an edit in a repository without .flareplan pays about 30 ms for node, not 150.

// The FlarePlan plugin's Claude Code hooks (spec §13.6; the semantics relied on are quoted in
// docs/research/2026-12-07-claude-code-hooks.md). Run by plugin/scripts/flareplan-hook with the hook's JSON on stdin.
// They act only in a repository whose .flareplan/flareplan.yaml `flareplan trust` recorded, never block, never write
// in the repository, and print either nothing or one hookSpecificOutput object: IDs and fixed words, never text
// from the repository.

/** Stdin carries Write's whole content and the tool's response, so the cap is in megabytes. */
export const MAX_STDIN_BYTES = 8 * 1024 * 1024;
/**
 * Counted from process start; plugin/hooks/claude.json gives each hook 10 s.
 * shortcut: a timer, so long synchronous work (rules over a huge repository) can run past it, and Claude Code's
 * timeout then cancels the hook, output and all; run planNext in a child process if that shows up.
 */
export const DEADLINE_MS = 8000;
const MAX_PATH = 4096;
/** Decision IDs named in one notice: Claude Code keeps only about 10,000 characters of additionalContext. */
const MAX_IDS = 5;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPath = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_PATH && !v.includes("\0");

/** The whole of stdin, or null once it passes `max` bytes. */
async function readCapped(stdin: Readable, max: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const buf = Buffer.from(chunk as Buffer);
    size += buf.length;
    if (size > max) {
      stdin.destroy();
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * The nearest directory at or above `cwd` (which follows `cd`) with .flareplan/flareplan.yaml. A link there is
 * refused later, by isTrusted (a linked flareplan.yaml) and resolveStateRoot (a linked .flareplan).
 */
async function findRepo(cwd: string): Promise<string | null> {
  for (let dir = await realpath(cwd); ; dir = dirname(dir)) {
    if (await lstat(join(dir, ".flareplan", "flareplan.yaml")).then(() => true, () => false)) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/** SessionStart: next's brief form. The hook never counts attempts (only `next` does), so it names none as stuck. */
async function sessionBrief(root: StateRoot, now: string, repoArg: string, signal: AbortSignal): Promise<string | null> {
  const { briefText, countsOf, planNext } = await import("../commands/next.ts");
  const { templatesFor } = await import("../protocol/next.ts");
  const { parserCancellation } = await import("../collect/code/scan.ts");
  signal.throwIfAborted();
  const { m, results, plan, waived } = await parserCancellation.run(signal, () => planNext(root, now));
  const agent = plan.agent;
  const user = plan.waiting_on_user;
  if (agent.length + user.length === 0) return null;
  const templates = templatesFor(m, results, [...agent, ...user], ["next"]);
  return briefText({ agent, user, counts: countsOf({ agent, user, stuck: [], templates, waived }), repoArg });
}

/** PostToolUse: the decisions whose recorded inputs include the file just written. Read from the ledger only. */
async function editNotice(root: StateRoot, toolInput: unknown, cwd: string, repoArg: string): Promise<string | null> {
  const { pathOfCodeDep } = await import("../changes/predicates.ts");
  const { openLedger } = await import("../core/ledger.ts");
  const filePath = isRecord(toolInput) ? toolInput.file_path : undefined;
  if (!isPath(filePath)) return null;
  // The real file written: through a link to outside the repository it is outside; a link to a dependency is it.
  const real = await realpath(resolve(cwd, filePath)).catch(() => null);
  if (real === null || !real.startsWith(root.repo + sep)) return null;
  const rel = relative(root.repo, real).split(sep).join("/");
  const ids: string[] = [];
  for (const d of await (await openLedger(root)).list("Decision")) {
    // As check does (changes/impact.ts): superseded and deprecated decisions are not re-checked.
    if (d.status === "superseded" || d.status === "deprecated") continue;
    // deps.code holds the code keys and, as review records them, every obligation's test file.
    if (Object.keys(d.deps.code).some((k) => posix.normalize(pathOfCodeDep(k)) === rel)) ids.push(d.id);
  }
  if (ids.length === 0) return null;
  const named = ids.length > MAX_IDS ? `${ids.slice(0, MAX_IDS).join(", ")} and ${ids.length - MAX_IDS} more` : ids.join(", ");
  return `FlarePlan: the file just edited is a recorded input of ${named}. flareplan check --json${repoArg} re-checks the decisions whose inputs changed; run it before finishing.`;
}

async function respond(stdin: Readable, now: string, signal: AbortSignal): Promise<string> {
  const raw = await readCapped(stdin, MAX_STDIN_BYTES);
  if (raw === null) return "";
  const input: unknown = JSON.parse(raw);
  if (!isRecord(input)) return "";
  const event = input.hook_event_name;
  const cwd = input.cwd;
  if ((event !== "SessionStart" && event !== "PostToolUse") || !isPath(cwd) || !isAbsolute(cwd)) return "";
  const repo = await findRepo(cwd);
  if (repo === null) return "";
  const { isTrusted } = await import("../commands/trust.ts");
  // Asked before resolveStateRoot, which creates the private state directory: an untrusted repository leaves no trace.
  if (!(await isTrusted({ repo, root: join(repo, ".flareplan") }))) return "";
  const { resolveStateRoot } = await import("../core/paths.ts");
  const root = await resolveStateRoot({ repo });
  // The CLI never looks upward for .flareplan, so from a sub-directory the commands named below need --repo. The
  // value is only ".." segments (repo is an ancestor of the real cwd): fixed words, never text from the repository.
  const up = relative(await realpath(cwd), repo);
  const repoArg = up === "" ? "" : ` --repo ${up.split(sep).join("/")}`;
  const text = event === "SessionStart" ? await sessionBrief(root, now, repoArg, signal) : await editNotice(root, input.tool_input, cwd, repoArg);
  if (text === null) return "";
  const { redactOutput } = await import("../core/redact.ts");
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: redactOutput(text, { accountIds: [] }) } })}\n`;
}

/** What to print: "" or one JSON object. Never throws, and settles within `deadlineMs`, stdin that never closes included. */
export async function hook(stdin: Readable, opts: { now: string; deadlineMs: number }): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  const deadline = new Promise<string>((done) => {
    timer = setTimeout(() => {
      controller.abort();
      stdin.destroy();
      done("");
    }, Math.max(0, opts.deadlineMs));
  });
  try {
    return await Promise.race([respond(stdin, opts.now, controller.signal).catch(() => ""), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function isEntryPoint(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

export async function runFromStdin(): Promise<void> {
  const out = await hook(process.stdin, { now: new Date().toISOString(), deadlineMs: DEADLINE_MS - performance.now() });
  // The deadline has already signaled any active parser before this process exits.
  if (out === "") process.exit(0);
  else process.stdout.write(out, () => process.exit(0));
}

if (isEntryPoint()) await runFromStdin();
