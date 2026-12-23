import { EXIT, exitCodeFor } from "./errors.ts";
import { hidesHomePath } from "./home-path.ts";
import { type FieldRedactor, protectCodePaths, redactField, redactOutput } from "./redact.ts";
import { UNSAFE_CHARS } from "./schema/common.ts";
import type { Action, Envelope, EnvelopeState, ErrorInfo, Untrusted } from "./schema/actions.ts";

export const VERSION = "0.10.1";

export interface EnvelopeParts {
  results: unknown[];
  actions: Action[];
  errors: ErrorInfo[];
  untrusted?: Untrusted[];
  summary: string;
  /** The results hold a fail that counts toward exit 1 (under --strict, a fail from a draft rule does not count). */
  failed?: boolean;
}

// Controls, bidi, zero-width, tag and unassigned characters, astral ones included (spec §13.2).
const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
export type Known = Parameters<typeof redactOutput>[1];
const NO_KNOWN_SECRETS: Known = { accountIds: [] };

function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  // Do not leave half of a surrogate pair at the end.
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function cleaned(s: string, known: Known): string {
  return redactOutput(redactField(s, known).replace(/[\t\n\r]+/g, " ").replace(UNSAFE, ""), known);
}

function clean(s: string, max: number, known: Known): string {
  const text = cleaned(s, known);
  let cut = clip(text, max);
  // Clipping can turn /rooted into /root. The preflight checks below still see and refuse the unsafe cut.
  while (cut.length < text.length && hidesHomePath(cut)) cut = clip(cut, cut.length - 1);
  return cut;
}

/** The most characters an untrusted[] entry shows of its text. */
export const UNTRUSTED_TEXT_MAX = 300;

/** Use the final account-aware display form when deduplicating configuration diagnostics. */
export function untrustedText(value: string, known: Known = NO_KNOWN_SECRETS): string {
  return clean(value, UNTRUSTED_TEXT_MAX, known);
}

// Without the run's known account IDs, any run of 32 hex digits could be hidden.
const mayBeHidden = (s: string) => /[0-9a-f]{32}/i.test(s);

/**
 * The first cut an untrusted[] entry would show. Preflight checks must see even an unsafe cut (/root from /rooted)
 * so they can withhold that line or require inspection of the original input.
 */
export const shownText = (s: string): string => clip(cleaned(s, NO_KNOWN_SECRETS), UNTRUSTED_TEXT_MAX);

/**
 * What an error's `path` shows, as the JSON printer prints a raw path. One of 300 characters or fewer goes out as it is,
 * for the printers to redact. A longer one is redacted whole, as the JSON printer redacts a field, and only then cut to
 * the 300 characters text output shows, so the cut leaves no part of a secret only the whole path shows (one a tab or a
 * line break splits, say). Unlike shownText, it never shows a line break as a space; the JSON printer's redaction drops
 * one only where that joins a secret.
 */
export const shownErrorPath = (s: string): string => (s.length <= 300 ? s : clip(redactField(s), 300));

/**
 * Whether an untrusted[] entry shows `s` in full: nothing clipped, no line break or hidden character replaced, nothing
 * a pattern redacts. Unlike shownAsIs, a run of 32 hex digits (a KV namespace ID, say) passes.
 */
export function shownInFull(s: string): boolean {
  return shownText(s) === s;
}

/**
 * Whether an untrusted[] entry shows `s` exactly as it is: nothing redacted or hidden, no line break or hidden
 * character replaced, nothing clipped. An answer a person copies from it is then the string FlarePlan compares.
 */
export function shownAsIs(s: string): boolean {
  return !mayBeHidden(s) && shownInFull(s);
}

/** Whether a JSON field (a result's subject, say) shows `s` exactly as it is; JSON keeps line breaks, escaped. */
export function jsonShowsAsIs(s: string): boolean {
  return !mayBeHidden(s) && redactField(s) === s;
}

/**
 * State: an internal error → failed; else a user action that blocks something → blocked_on_human; else any
 * action (including an error's fix) → needs_input; else any error → failed (never complete); else complete.
 * Exit precedence: internal 5 > conflict 3 > usage 2 > needs 4 (0 with allowNeeds) > counted fail 1 > 0.
 * `ok` is false only for an internal error: it says the tool itself worked, not that the input was good.
 */
export function buildEnvelope(
  command: string,
  parts: EnvelopeParts,
  opts: { allowNeeds?: boolean; known?: Known } = {},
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
  const known = opts.known ?? NO_KNOWN_SECRETS;
  const untrusted = new Map<string, Untrusted>();
  for (const u of parts.untrusted ?? []) {
    const entry = { source: clean(u.source, 200, known), provenance: u.provenance, text: untrustedText(u.text, known) };
    untrusted.set(JSON.stringify(entry), entry);
  }
  const envelope: Envelope = {
    flareplan: VERSION,
    schema_version: 1,
    command,
    ok: !internal,
    state,
    done: state === "complete",
    summary: clean(parts.summary, 300, known),
    results: parts.results,
    actions: parts.actions,
    errors: parts.errors,
    untrusted: [...untrusted.values()],
  };
  return { envelope, exitCode };
}

/** Rewrites the citations in a result: a string, or a list of strings, under a key such as quote_ref or condition_refs. */
function mapCitations(value: unknown, rename: (source: string) => string, key = ""): unknown {
  if (typeof value === "string") return /(?:^|_)refs?$/.test(key) ? rename(value) : value;
  if (Array.isArray(value)) return value.map(item => mapCitations(item, rename, key));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, mapCitations(field, rename, name)]));
}

/**
 * Names each text the results cite t1, t2 … and lists it once. Its location repeats what the citing field already says,
 * and spelled out twice per text it filled more of an agent's context than the texts themselves. A text nothing cites
 * keeps its location, and so does a location that stands for more than one text.
 */
export function shortReferences(env: Envelope): Envelope {
  const cited = new Set<string>();
  const rewrite = (rename: (source: string) => string) => env.results.map(result => mapCitations(result, rename));
  rewrite(source => {
    cited.add(source);
    return source;
  });
  const places = Map.groupBy(env.untrusted, u => u.source);
  const names = new Map<string, string>();
  const renamed = new Map<string, string>();
  const untrusted = env.untrusted.flatMap(entry => {
    if (!cited.has(entry.source) || places.get(entry.source)!.length > 1) return [entry];
    const text = JSON.stringify([entry.provenance, entry.text]);
    const known = names.get(text);
    const source = known ?? "t" + (names.size + 1);
    names.set(text, source);
    renamed.set(entry.source, source);
    return known ? [] : [{ ...entry, source }];
  });
  if (!renamed.size) return env;
  return { ...env, results: rewrite(source => renamed.get(source) ?? source), untrusted };
}

/** Text mode echoes input (YAML values, paths in errors): redact each field before shortening it. */
function textLines(env: Envelope, known: Known): string[] {
  const short = (s: string, max: number) => clean(s, max, known);
  const next = (a: Action) => {
    const step = a.do.argv.length === 1 && a.options ? a.options.join(" ") : a.do.argv.join(" ");
    return `next (${a.actor}): ${short(step, 500)}`;
  };
  return [
    `${short(env.command, 100)}: ${env.state} - ${short(env.summary, 300)}`,
    ...env.actions.map(next),
    ...env.errors.flatMap((e) => [
      `error ${e.code}${e.path ? ` at ${short(e.path, 300)}` : ""}${e.expected ? `: expected ${short(e.expected, 300)}` : ""}${e.got !== undefined ? `, got ${short(String(e.got), 300)}` : ""}`,
      // The fix decides the state, so it is shown like any other next step.
      ...(e.fix ? [next(e.fix)] : []),
    ]),
    ...env.untrusted.map((u) => `untrusted [${u.source}] ${u.text}`),
  ];
}

/** Redact keys and values before JSON escapes characters that can be part of a secret or its separator. */
export function stringifyRedactedJson(value: object, redact: FieldRedactor): string {
  const cleanField = (s: string) => redactField(s, redact);
  // A pattern may need the key beside the value, as the serialized text shows them ("CLOUDFLARE_API_KEY": "<hex>"), so a
  // value is also redacted with its key in front. An array element's key is its index, which no pattern reads.
  const cleanValue = (key: string, s: string) => {
    if (key === "") return cleanField(s);
    const prefix = `"${cleanField(key)}": "`;
    const own = key === "done_when" ? cleanField(protectCodePaths(s)) : redactField(s, redact, prefix);
    const inContext = cleanField(`${prefix}${own}"`);
    if (inContext === `${prefix}${own}"`) return own;
    return inContext.startsWith(prefix) && inContext.endsWith('"') ? inContext.slice(prefix.length, -1) : "<redacted>";
  };
  return JSON.stringify(value, (key: string, field: unknown) => {
    if (typeof field === "string") return cleanValue(key, field);
    if (field === null || typeof field !== "object" || Array.isArray(field)) return field;

    const entries = Object.entries(field).map(([key, v]) => ({ key, clean: cleanField(key), v }));
    if (entries.every(({ key, clean }) => key === clean)) return field;
    const reserved = new Set(entries.map(({ clean }) => clean));
    const out: Record<string, unknown> = Object.create(null);
    const nextSuffix = new Map<string, number>();
    for (const { clean, v } of entries) {
      let name = clean;
      if (Object.hasOwn(out, name)) {
        let n = nextSuffix.get(clean) ?? 2;
        do name = `${clean} [${n++}]`;
        while (reserved.has(name) || Object.hasOwn(out, name));
        nextSuffix.set(clean, n);
      }
      out[name] = v;
    }
    return out;
  }, 2);
}

/** Renders for stdout; every string passes through redactOutput. */
export function printEnvelope(
  env: Envelope,
  format: "json" | "text",
  known: Known = NO_KNOWN_SECRETS,
): string {
  const redact = (s: string) => redactOutput(s, known);
  // JSON redacts every key and string before it is serialized. A pass over the serialized text would read an escape's
  // letter (the n of \n) as part of the next word, redact across it and leave JSON no parser takes.
  if (format === "json") return `${stringifyRedactedJson(env, known)}\n`;
  // Each line apart: a pattern that read across the line break would change the next line (an untrusted[] entry).
  return `${textLines(env, known).map(redact).join("\n")}\n`;
}
