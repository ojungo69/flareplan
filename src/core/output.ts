import { EXIT, exitCodeFor } from "./errors.ts";
import { redactOutput } from "./redact.ts";
import { UNSAFE_CHARS } from "./schema/common.ts";
import type { Action, Envelope, EnvelopeState, ErrorInfo, Untrusted } from "./schema/actions.ts";

export const VERSION = "0.1.0";

export interface EnvelopeParts {
  results: unknown[];
  actions: Action[];
  errors: ErrorInfo[];
  untrusted?: Untrusted[];
  summary: string;
  /** The results hold a fail that counts toward exit 1 (under --strict, only fails from reviewed rules). */
  failed?: boolean;
}

// Controls, bidi, zero-width, tag and unassigned characters, astral ones included (spec §13.2).
const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  // Do not leave half of a surrogate pair at the end.
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

const clean = (s: string, max: number) => clip(s.replace(/[\t\n\r]+/g, " ").replace(UNSAFE, ""), max);

/**
 * State: an internal error → failed; else a user action that blocks something → blocked_on_human; else any
 * action (including an error's fix) → needs_input; else any error → failed (never complete); else complete.
 * Exit precedence: internal 5 > conflict 3 > usage 2 > needs 4 (0 with allowNeeds) > counted fail 1 > 0.
 * `ok` is false only for an internal error: it says the tool itself worked, not that the input was good.
 */
export function buildEnvelope(
  command: string,
  parts: EnvelopeParts,
  opts: { allowNeeds?: boolean } = {},
): { envelope: Envelope; exitCode: number } {
  const internal = parts.errors.some((e) => e.code === "E_INTERNAL");
  const pending = [...parts.actions, ...parts.errors.flatMap((e) => (e.fix ? [e.fix] : []))];
  const state: EnvelopeState = internal
    ? "failed"
    : pending.some((a) => a.actor === "user" && a.blocking.length > 0)
      ? "blocked_on_human"
      : pending.length > 0
        ? "needs_input"
        : parts.errors.length > 0
          ? "failed"
          : "complete";
  const exitCode = internal
    ? EXIT.internal
    : parts.errors.length > 0
      ? Math.max(...parts.errors.map((e) => exitCodeFor(e.code)))
      : pending.length > 0 && !opts.allowNeeds
        ? EXIT.needs
        : parts.failed
          ? EXIT.fail
          : EXIT.complete;
  const envelope: Envelope = {
    flareplan: VERSION,
    schema_version: 1,
    command,
    ok: !internal,
    state,
    done: state === "complete",
    summary: clip(parts.summary, 300),
    results: parts.results,
    actions: parts.actions,
    errors: parts.errors,
    untrusted: (parts.untrusted ?? []).map((u) => ({ source: clean(u.source, 200), provenance: u.provenance, text: clean(u.text, 300) })),
  };
  return { envelope, exitCode };
}

/** Text mode echoes input (YAML values, paths in errors): every field goes through clean(), as untrusted[] does. */
function textLines(env: Envelope): string[] {
  const next = (a: Action) => `next (${a.actor}): ${clean(a.do.argv.join(" "), 500)}`;
  return [
    `${clean(env.command, 100)}: ${env.state} - ${clean(env.summary, 300)}`,
    ...env.actions.map(next),
    ...env.errors.flatMap((e) => [
      `error ${e.code}${e.path ? ` at ${clean(e.path, 300)}` : ""}${e.expected ? `: expected ${clean(e.expected, 300)}` : ""}${e.got !== undefined ? `, got ${clean(String(e.got), 300)}` : ""}`,
      // The fix decides the state, so it is shown like any other next step.
      ...(e.fix ? [next(e.fix)] : []),
    ]),
    ...env.untrusted.map((u) => `untrusted [${u.source}] ${u.text}`),
  ];
}

/** Renders for stdout; everything passes through redactOutput. */
export function printEnvelope(
  env: Envelope,
  format: "json" | "text",
  known: { accountIds: string[]; canaries?: string[] } = { accountIds: [] },
): string {
  const text = format === "json" ? JSON.stringify(env, null, 2) : textLines(env).join("\n");
  return redactOutput(`${text}\n`, known);
}
