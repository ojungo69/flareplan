#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { pathOfCodeDep } from "../changes/predicates.ts";
import { briefText, countsOf, planNext } from "../commands/next.ts";
import { isTrusted } from "../commands/trust.ts";
import { openLedger } from "../core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../core/paths.ts";
import { redactOutput } from "../core/redact.ts";
import { templatesFor } from "../protocol/next.ts";

// The FlarePlan plugin's Claude Code hooks (spec §13.6; the semantics relied on are quoted in
// docs/research/2026-12-07-claude-code-hooks.md). Run by plugin/scripts/flareplan-hook with the hook's JSON on stdin.
// They act only in a repository whose .flareplan/flareplan.yaml `flareplan trust` recorded, never block, never write
// in the repository, and print either nothing or one hookSpecificOutput object: IDs and fixed words, never text
// from the repository.

/** Stdin carries Write's whole content and the tool's response, so the cap is in megabytes. */
export const MAX_STDIN_BYTES = 8 * 1024 * 1024;
/**
 * Counted from process start; plugin/hooks/hooks.json gives each hook 10 s.
 * shortcut: a timer, so long synchronous work (rules over a huge repository) can run past it, and Claude Code's
 * timeout then cancels the hook, output and all; run planNext in a child process if that shows up.
 */
export const DEADLINE_MS = 8000;
const MAX_PATH = 4096;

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
async function sessionBrief(root: StateRoot, now: string): Promise<string | null> {
  const { m, results, plan, waived } = await planNext(root, now);
  const agent = plan.agent;
  const user = plan.waiting_on_user;
  if (agent.length + user.length === 0) return null;
  const templates = templatesFor(m, results, [...agent, ...user], ["next"]);
  return briefText({ agent, user, counts: countsOf({ agent, user, stuck: [], templates, waived }) });
}

/** PostToolUse: the decisions whose recorded inputs include the file just written. Read from the ledger only. */
async function editNotice(root: StateRoot, toolInput: unknown, cwd: string): Promise<string | null> {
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
  return `FlarePlan: the file just edited is a recorded input of ${ids.join(", ")}. flareplan check --json re-checks the decisions whose inputs changed; run it before finishing.`;
}

async function respond(stdin: Readable, now: string): Promise<string> {
  const raw = await readCapped(stdin, MAX_STDIN_BYTES);
  if (raw === null) return "";
  const input: unknown = JSON.parse(raw);
  if (!isRecord(input)) return "";
  const event = input.hook_event_name;
  const cwd = input.cwd;
  if ((event !== "SessionStart" && event !== "PostToolUse") || !isPath(cwd) || !isAbsolute(cwd)) return "";
  const repo = await findRepo(cwd);
  // Asked before resolveStateRoot, which creates the private state directory: an untrusted repository leaves no trace.
  if (repo === null || !(await isTrusted({ repo, root: join(repo, ".flareplan") }))) return "";
  const root = await resolveStateRoot({ repo });
  const text = event === "SessionStart" ? await sessionBrief(root, now) : await editNotice(root, input.tool_input, cwd);
  if (text === null) return "";
  return `${JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: redactOutput(text, { accountIds: [] }) } })}\n`;
}

/** What to print: "" or one JSON object. Never throws, and settles within `deadlineMs`, stdin that never closes included. */
export async function hook(stdin: Readable, opts: { now: string; deadlineMs: number }): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<string>((done) => {
    timer = setTimeout(() => done(""), Math.max(0, opts.deadlineMs));
  });
  try {
    return await Promise.race([respond(stdin, opts.now).catch(() => ""), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

// Runs only as the entry point, so tests can import hook().
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await hook(process.stdin, { now: new Date().toISOString(), deadlineMs: DEADLINE_MS - performance.now() });
  // Exit at once: a scanner child still running past the deadline, or stdin left open, must not hold the hook.
  // shortcut: that child is not killed (scan.ts owns it; it holds none of the hook's stdio) and runs until its parse
  // ends; kill it here if orphaned parsers ever pile up.
  if (out === "") process.exit(0);
  else process.stdout.write(out, () => process.exit(0));
}
