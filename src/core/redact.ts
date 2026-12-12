import { digestText } from "./canonical.ts";
import { currentHome, hidesHomePath, normalizeHome } from "./home-path.ts";
import { ID_RE } from "./ids.ts";
import { UNSAFE_CHARS } from "./schema/common.ts";

// Hidden separators must count before a renderer strips them or turns them into spaces.
const BEARER = new RegExp(`\\bbearer[\\s${UNSAFE_CHARS}]+[A-Za-z0-9._~+/=-]+`, "giu");
// Consume a malformed header too, so each embedded "-eyJ" cannot restart the same search.
const JWT = /\beyJ[\w-]+(?:\.[\w-]+\.[\w-]*)?/g;
const SK = /\bsk-[A-Za-z0-9_-]{20,}/g;
// Cloudflare's prefixed tokens and keys: cfut_/cfat_/cfk_ + 40 alphanumerics, then (tokens) an 8-hex checksum.
const CF_PREFIXED = /\bcf(?:ut|at|k)_[A-Za-z0-9]{40}(?:[0-9a-f]{8})?(?![A-Za-z0-9_])/g;
// A standalone 40-char run mixing upper and lower case, like a Cloudflare API token. A digit is not required: a random
// token lacks one now and then. Git SHAs and digests (lower-case hex), env var names (no lower case) and FlarePlan IDs survive.
const TOKEN40 = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/g;
// Legacy Cloudflare global API keys are 37-45 lower-case hex characters. Redact 37-39 and 41-45 standalone
// (leaving 40-char git SHAs untouched), and redact 37-45 including 40 when preceded by an API key header/var name.
const GLOBAL_KEY_HEX = /(?<![A-Za-z0-9_-])(?:[0-9a-f]{37,39}|[0-9a-f]{41,45})(?![A-Za-z0-9_-])/g;
const KEY_HEADER = /\b((?:x-auth-key|(?:cloudflare|cf)[_-]api[_-](?:key|token))["'`\\]*\s*[:=]\s*["'`\\]*)/i;
const GLOBAL_KEY_CTX = new RegExp(KEY_HEADER.source + "[0-9a-f]{37,45}(?![A-Za-z0-9_-])", "gi");

export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type Known = { accountIds: string[]; canaries?: string[] };
export type FieldRedactor = Known | ((value: string) => string);
const EMPTY_KNOWN: Known = { accountIds: [] };

/** Last filter before anything is printed. Account IDs become "<account>"; resource IDs such as KV namespace IDs are kept. */
export function redactOutput(text: string, known: Known): string {
  let out = text;
  if (known.accountIds.length || known.canaries?.length) out = maskSpans(text, known);
  return out
    .replace(BEARER, "Bearer <redacted>")
    .replace(JWT, (m) => m.includes(".") ? "<redacted>" : m)
    .replace(SK, "<redacted>")
    .replace(CF_PREFIXED, "<redacted>")
    .replace(GLOBAL_KEY_CTX, "$1<redacted>")
    .replace(GLOBAL_KEY_HEX, "<redacted>")
    .replace(TOKEN40, (m) => (ID_RE.test(m) ? m : "<redacted>"));
}

const HIDDEN = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
const VISIBLE = new RegExp(`[^${UNSAFE_CHARS}]+`, "gu");
const WORDS = /^[A-Z]?[a-z]+(?:[-_][a-z]+)+\d*$/;
const FIXED_LENGTHS = [37, 38, 39, 40, 41, 42, 43, 44, 45, 52, 53];
const FIXED = new RegExp("^(?:" + [TOKEN40, CF_PREFIXED, GLOBAL_KEY_HEX].map((p) => p.source).join("|") + ")$");
const HEADER = new RegExp("^" + KEY_HEADER.source + "[0-9a-f]{37,45}", "i");
const BEARER_JOINED = /^bearer(\s*)(?=[\w.~+/=-])/i;
const SK_JOINED = /^sk-(?=[\w-]{20})/;
const JWT_JOINED = /^eyJ[\w-]+\.[\w-]+\./;
const PREFIX_START = /^(?:bearer|sk-|eyJ|x-auth-key|(?:cloudflare|cf)[_-]api|cf(?:ut|at|k)_)/i;
const PROSE = /^[A-Za-z][a-z]{1,14}$/;
const NEXT_LINE = /^(?:[A-Za-z][a-z]{1,14}|[A-Z][A-Z0-9_]{1,63})(?:[^\w-]|$)/;
// Inferred matches rank prefixes above fixed tokens and tokens borrowing a plain word. Known values outrank all three.
type Span = { start: number; end: number; mask: string; rank: number };
type JoinedText = { text: string; joined: string; original: Uint32Array; skipJwt: number; knownEnds?: Map<number, number> };

/** Retain the UTF-16 offset of every visible code unit, including both halves of a surrogate pair. */
function joinVisible(text: string, includePlain: boolean): JoinedText | null {
  if (!includePlain && text.search(HIDDEN) === -1) return null;
  const parts = [...text.matchAll(VISIBLE)];
  if (!includePlain && parts.length < 2) return null;
  const joined = parts.map((m) => m[0]).join("");
  const original = new Uint32Array(joined.length);
  let offset = 0;
  for (const m of parts) {
    for (let i = 0; i < m[0].length; i++) original[offset++] = m.index + i;
  }
  return { text, joined, original, skipJwt: 0 };
}

// A following line can start with a hex letter. Try each permitted length against the original boundary.
function headerSpan({ text, original }: JoinedText, first: number, limit: number): Span | null {
  for (let j = limit; j >= first + 37; j--) {
    const end = original[j - 1]! + 1;
    if (end === text.length || !/[\w-]/.test(text[end]!)) return { start: original[first]!, end, mask: "<redacted>", rank: 2 };
  }
  return null;
}

function bearerPrefix({ joined, original }: JoinedText, i: number): RegExpExecArray | null {
  const bearer = BEARER_JOINED.exec(joined.slice(i));
  return bearer && !bearer[1] && original[i + 6] === original[i + 5]! + 1 ? null : bearer;
}

// A later start inside the same invalid header cannot change where its first segment ends.
function jwtPrefix(input: JoinedText, i: number): RegExpExecArray | null {
  if (i < input.skipJwt || !input.joined.startsWith("eyJ", i)) return null;
  const tail = input.joined.slice(i);
  const prefix = JWT_JOINED.exec(tail);
  if (!prefix) input.skipJwt = i + /^[\w-]+/.exec(tail)![0].length;
  return prefix;
}

/** Check new labels even after short values. Ordinary words can still complete a split 40-character body. */
function startsNextField(input: JoinedText, body: number, minimumEnd: number, j: number): boolean {
  const { text, joined, original } = input;
  const at = original[j]!;
  const previous = original[j - 1]! + 1;
  if (previous === at) return false;
  const tail = joined.slice(j);
  if (/^authorization\s*:/i.test(tail)) return true;
  const label = PREFIX_START.test(tail);
  if (label && isNewCredential(input, j)) return true;
  const prose = j > body && /[\r\n\t]/.test(text.slice(previous, at)) && NEXT_LINE.test(text.slice(at, at + 65));
  if (!label && !prose) return false;
  if (input.knownEnds?.get(original[body]!) === previous) return true;
  if (j < minimumEnd) return false;
  const end = body + 40;
  return j >= end || !/^[\w-]{40}$/.test(joined.slice(body, end)) || /[\w-]/.test(text[original[end - 1]! + 1] ?? "");
}

function isNewCredential(input: JoinedText, j: number): boolean {
  const tail = input.joined.slice(j);
  return bearerPrefix(input, j) !== null || HEADER.test(tail) || SK_JOINED.test(tail) || jwtPrefix(input, j) !== null;
}

// A word-like tail inside a known credential is data even after a line break.
function protectedLength(prefix: string, value: string): number {
  if (prefix === "sk-") return 20;
  if (SK_JOINED.test(value)) return 23;
  return /^cf(?:ut|at|k)_[A-Za-z0-9]{40}(?:[\da-fA-F]{8})?/.exec(value)?.[0].length ?? 0;
}

function prefixSpan(input: JoinedText, i: number): Span | null {
  const { joined, original } = input;
  if (!PREFIX_START.test(joined.slice(i, i + 16))) return null;
  const tail = joined.slice(i);
  const header = HEADER.exec(tail);
  if (header) return headerSpan(input, i + header[1]!.length, i + header[0].length);
  const bearer = bearerPrefix(input, i);
  const prefix = bearer ?? SK_JOINED.exec(tail) ?? jwtPrefix(input, i);
  if (!prefix) return null;
  const allowed = bearer ? /[\w.~+/=-]/ : /[\w-]/;
  const body = i + prefix[0].length;
  const minimumEnd = body + protectedLength(prefix[0], joined.slice(body));
  let j = body;
  // A hidden separator immediately after Bearer belongs to its prefix.
  while (j < joined.length && allowed.test(joined[j]!)) {
    if ((j > body || !bearer) && startsNextField(input, body, minimumEnd, j)) break;
    j++;
  }
  return { start: original[i]!, end: original[j - 1]! + 1, mask: bearer ? "Bearer <redacted>" : "<redacted>", rank: 2 };
}

// A neighbouring word across a break is a possible boundary, even in the middle of the joined text.
function fixedSpan({ text, joined, original }: JoinedText, i: number, n: number): Span | null {
  if (i + n > joined.length) return null;
  const start = original[i]!;
  const end = original[i + n - 1]! + 1;
  if (end < text.length && /[\w-]/.test(text[end]!)) return null;
  const run = joined.slice(i, i + n);
  if (!FIXED.test(run) || ID_RE.test(run)) return null;
  const pieces = text.slice(start, end).split(/[\t\n\r]+/);
  if (n === 40 && pieces.length > 1 && pieces.every((piece) => WORDS.test(piece))) return null;
  const plainEdge = pieces.length > 1 && (PROSE.test(pieces[0]!) || PROSE.test(pieces.at(-1)!));
  return { start, end, mask: "<redacted>", rank: plainEdge ? 0 : 1 };
}

function recordSpan(spans: Span[], span: Span | null): void {
  if (!span) return;
  const last = spans.at(-1);
  if (!last || span.start >= last.end) spans.push(span);
  else if (span.rank > last.rank) spans[spans.length - 1] = span;
  else if (span.rank === last.rank) last.end = Math.max(last.end, span.end);
}

function credentialSpans(input: JoinedText): Span[] {
  const { text, joined, original } = input;
  const spans: Span[] = [];
  let covered = 0;
  for (let i = 0; i < joined.length; i++) {
    const start = original[i]!;
    if (start < covered || !/[\w-]/.test(joined[i]!) || /\w/.test(text[start - 1] ?? "")) continue;
    const prefixed = prefixSpan(input, i);
    if (prefixed) {
      recordSpan(spans, prefixed);
      covered = prefixed.end;
      continue;
    }
    for (const n of FIXED_LENGTHS) recordSpan(spans, fixedSpan(input, i, n));
  }
  return spans;
}

function knownSpans(text: string, known?: Known): Span[] {
  if (!known || (!known.accountIds.length && !known.canaries?.length)) return [];
  const spans: Span[] = [];
  const hidden = text.search(HIDDEN) !== -1;
  const exact = (s: string, flags: string, mask: string) => {
    if (!s) return;
    const literal = hidden ? [...s].map(escapeRe).join(`[${UNSAFE_CHARS}]*`) : escapeRe(s);
    // The same literal may also start inside its preceding match.
    for (const m of text.matchAll(new RegExp(`(?=(${literal}))`, flags))) {
      spans.push({ start: m.index, end: m.index + m[1]!.length, mask, rank: 3 });
    }
  };
  for (const id of known.accountIds) exact(id, "giu", "<account>");
  for (const canary of known.canaries ?? []) exact(canary, "gu", "<redacted>");
  return spans;
}

function fieldSpans(text: string, exact: Span[], split: boolean): Span[] {
  // Even an unsplit credential can contain a known fragment that would destroy its pattern.
  if (!split && !exact.length) return [];
  const input = joinVisible(text, exact.length > 0);
  if (!input) return exact;
  if (!exact.length) return credentialSpans(input);
  input.knownEnds = new Map();
  for (const { start, end } of exact) input.knownEnds.set(start, Math.max(end, input.knownEnds.get(start) ?? 0));
  let inferred = credentialSpans(input);
  if (!split) {
    // Raw output only needs inferred ranges intersecting a known value. Both lists advance once.
    exact.sort((a, b) => a.start - b.start);
    let i = 0;
    inferred = inferred.filter(({ start, end }) => {
      while (i < exact.length && exact[i]!.end <= start) i++;
      return i < exact.length && exact[i]!.start < end;
    });
  }
  return inferred.concat(exact).sort((a, b) => a.start - b.start || b.rank - a.rank);
}

/** Resolve exact matches on the original text. Never let a shorter match expose another's suffix. */
function maskSpans(text: string, known?: Known, split = false): string {
  const spans = fieldSpans(text, knownSpans(text, known), split);
  let result = "", cursor = 0;
  for (const { start, end, mask } of spans) {
    if (start >= cursor) result += text.slice(cursor, start) + mask;
    cursor = Math.max(cursor, end);
  }
  return result + text.slice(cursor);
}

export function protectSplits(text: string, known?: Known): string {
  return maskSpans(text, known, true);
}

/** With a JSON API-key header, mask the joined key before a standalone 37-39 digit fragment can hide its context. */
export function protectSplitKeyValue(prefix: string, value: string, known?: Known): string {
  if (!KEY_HEADER.test(prefix.replace(HIDDEN, ""))) return value;
  const masked = protectSplits(prefix + value, known);
  return masked.startsWith(prefix) ? masked.slice(prefix.length) : "<redacted>";
}

/** A code key has no whitespace. Keep the other files and fixed wording in a merged completion condition. */
export function protectCodePaths(value: string, encodedOnly = false): string {
  return value.replace(/\S+/g, (word) => {
    if ((encodedOnly && !word.includes("$")) || !hidesHomePath(word)) return word;
    return word.endsWith(",") ? "<redacted>," : "<redacted>";
  });
}

/** Use on each original key or value, before clipping, normalizing whitespace or escaping markup. */
export function redactField(value: string, redact: FieldRedactor = EMPTY_KNOWN, prefix?: string): string {
  // A legacy key can be embedded in an action's completion condition. Keep the surrounding instruction intact.
  if (value.includes("$") && hidesHomePath(value)) {
    value = protectCodePaths(value, true);
  }
  if (hidesHomePath(value)) return "<redacted>";
  const known = typeof redact === "function" ? undefined : redact;
  if (prefix) value = protectSplitKeyValue(prefix, value, known);
  const protectedValue = protectSplits(value, known);
  return typeof redact === "function" ? redact(protectedValue) : redactOutput(protectedValue, { accountIds: [] });
}

const EMAIL_RE = /(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi;
const HOME_PATH_TOKEN =
  /(^|[\s"'=,:;({[])((?:file:\/\/)?(?:[\\/]+(?:Users|home)[\\/]+[^/\\\s"'<>|;,)\]}]+(?:[\\/][^\s"'<>|;,)\]}]*)?|[\\/]+root(?:[\\/][^\s"'<>|;,)\]}]*)?|[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"'<>|;,)\]}]+(?:[\\/][^\s"'<>|;,)\]}]*)?))/gi;
const HOME_NORM = normalizeHome(currentHome());
const LOCAL_HOME_RE =
  HOME_NORM.length > 1 && !/^[A-Za-z]:$/.test(HOME_NORM)
    ? new RegExp(
        `(^|[\\s"'=,:;({\\[]|file:\\/\\/)(${HOME_NORM.split("/").map(escapeRe).join("[\\\\/]+")}(?:[\\\\/][^\\s"'<>|;,)\\]}]*)?)`,
        "gi",
      )
    : null;

const ACCOUNT_ID_CTX = /((?:\b|(?<=_)|(?:cloudflare|cf))account(?:[\s_-]*id)?["'`\\]*(?:\s*[:=]\s*|\s+)["'`\\]*)[0-9a-f]{32}(?![0-9a-f])/gi;
const ACCOUNT_URL_ID = /(dash\.cloudflare\.com\/|\/accounts\/)[0-9a-f]{32}(?![0-9a-f])/gi;
const HEX32 = /\b[0-9a-f]{32}\b/gi;

export interface StoredReasonRedactOpts {
  accountIds?: readonly string[];
  accountHashes?: ReadonlySet<string>;
  canaries?: readonly string[];
}

function redactAccountIds(text: string, accountHashes?: ReadonlySet<string>): string {
  const scrubbed = text
    .replace(ACCOUNT_ID_CTX, "$1<account>")
    .replace(ACCOUNT_URL_ID, "$1<account>");
  if (!accountHashes || accountHashes.size === 0) return scrubbed;
  return scrubbed.replace(HEX32, (m) =>
    accountHashes.has(digestText(m)) || accountHashes.has(digestText(m.toLowerCase())) ? "<account>" : m,
  );
}

function redactPiiAndSecrets(text: string, opts?: StoredReasonRedactOpts): string {
  const scrubbed = redactAccountIds(
    redactOutput(text, { accountIds: [...(opts?.accountIds ?? [])], canaries: opts?.canaries ? [...opts.canaries] : undefined }),
    opts?.accountHashes,
  )
    .replace(EMAIL_RE, "<redacted>")
    .replace(HOME_PATH_TOKEN, "$1<redacted>");
  return LOCAL_HOME_RE ? scrubbed.replace(LOCAL_HOME_RE, "$1<redacted>") : scrubbed;
}

/** Redacts credentials, account IDs, emails, and home paths while preserving normal punctuation and spacing. */
export function redactText(text: string, opts?: StoredReasonRedactOpts): string {
  const known = { accountIds: [...(opts?.accountIds ?? [])], canaries: opts?.canaries ? [...opts.canaries] : undefined };
  let value = text;
  if (value.includes("$") && hidesHomePath(value)) {
    value = protectCodePaths(value, true);
  }
  const first = redactPiiAndSecrets(protectSplits(value, known), opts);
  const cleaned = first.replace(HIDDEN, (c) => (c === "\n" ? "\n" : c === "\r" || c === "\t" ? " " : ""));
  const out = redactPiiAndSecrets(cleaned, opts);
  return hidesHomePath(out) ? "<redacted>" : out;
}

/** Strips hidden characters, collapses whitespace, and redacts credentials, account IDs, emails, and home paths before persisting reasons. */
export function cleanStoredReason(reason: string, opts?: StoredReasonRedactOpts): string {
  // Keep a word boundary after a protected value. Other controls may still be splitting an email or account ID.
  const known = { accountIds: [...(opts?.accountIds ?? [])] };
  const first = redactPiiAndSecrets(protectSplits(reason, known), opts)
    .replace(/(<redacted>|<account>)[\r\n\t]+/g, "$1 ")
    .replace(HIDDEN, "").replace(/\s+/g, " ").trim();
  return redactPiiAndSecrets(first, opts);
}
