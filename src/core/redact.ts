import { digestText } from "./canonical.ts";
import { currentHome, hidesHomePath } from "./home-path.ts";
import { ID_RE } from "./ids.ts";
import { UNSAFE_CHARS } from "./schema/common.ts";

// Hidden separators must count before a renderer strips them or turns them into spaces.
const BEARER = new RegExp(`\\bbearer[\\s${UNSAFE_CHARS}]+[A-Za-z0-9._~+/=-]+`, "giu");
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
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

/** Last filter before anything is printed. Account IDs become "<account>"; resource IDs such as KV namespace IDs are kept. */
export function redactOutput(text: string, known: { accountIds: string[]; canaries?: string[] }): string {
  let out = text;
  const literal = (s: string, flags: string) => new RegExp(
    text.search(HIDDEN) === -1 ? escapeRe(s) : [...s].map(escapeRe).join(`[${UNSAFE_CHARS}]*`), flags,
  );
  for (const id of known.accountIds) if (id) out = out.replace(literal(id, "giu"), "<account>");
  for (const canary of known.canaries ?? []) if (canary) out = out.replace(literal(canary, "gu"), "<redacted>");
  return out
    .replace(BEARER, "Bearer <redacted>")
    .replace(JWT, "<redacted>")
    .replace(SK, "<redacted>")
    .replace(CF_PREFIXED, "<redacted>")
    .replace(GLOBAL_KEY_CTX, "$1<redacted>")
    .replace(GLOBAL_KEY_HEX, "<redacted>")
    .replace(TOKEN40, (m) => (ID_RE.test(m) ? m : "<redacted>"));
}

const HIDDEN = new RegExp(`[${UNSAFE_CHARS}]`, "gu");
const VISIBLE = new RegExp(`[^${UNSAFE_CHARS}]+`, "gu");
const WORDS = /^[A-Z]?[a-z]+(?:[-_][a-z]+)+[0-9]*$/;
const FIXED_LENGTHS = [37, 38, 39, 40, 41, 42, 43, 44, 45, 52, 53];
const FIXED = new RegExp("^(?:" + [TOKEN40, CF_PREFIXED, GLOBAL_KEY_HEX].map((p) => p.source).join("|") + ")$");
const HEADER = new RegExp("^" + KEY_HEADER.source + "[0-9a-f]{37,45}", "i");
const BEARER_JOINED = /^bearer(\s*)(?=[A-Za-z0-9._~+/=-])/i;
const SK_JOINED = /^sk-(?=[\w-]{20})/;
const JWT_JOINED = /^eyJ[\w-]+\.[\w-]+\./;
const PREFIX_START = /^(?:bearer|sk-|eyJ|x-auth-key|(?:cloudflare|cf)[_-]api)/i;
const PROSE = /^[A-Za-z][a-z]{1,14}$/;
const NEXT_LINE = /^(?:[A-Za-z][a-z]{1,14}|[A-Z][A-Z0-9_]{1,63})(?:[^\w-]|$)/;
// In an overlap, a prefix is strongest, then an exact token, then a token that borrows a plain word across lines.
type Span = { start: number; end: number; mask: string; rank: number };

function prefixSpan(text: string, joined: string, original: Uint32Array, i: number): Span | null {
  const tail = joined.slice(i);
  const header = HEADER.exec(tail);
  if (header) {
    const first = i + header[1]!.length;
    // A following line can start with a hex letter. Try each permitted length against the original boundary.
    for (let j = i + header[0].length; j >= first + 37; j--) {
      const end = original[j - 1]! + 1;
      if (end === text.length || !/[\w-]/.test(text[end]!)) return { start: original[first]!, end, mask: "<redacted>", rank: 2 };
    }
    return null;
  }
  const bearer = BEARER_JOINED.exec(tail);
  if (bearer && !bearer[1] && original[i + 6] === original[i + 5]! + 1) return null;
  const prefix = bearer ?? SK_JOINED.exec(tail) ?? JWT_JOINED.exec(tail);
  if (!prefix) return null;
  const allowed = bearer ? /[A-Za-z0-9._~+/=-]/ : /[\w-]/;
  const body = i + prefix[0].length;
  let j = body;
  // Read the tail once. After a full token, a new prefix or ordinary word across a line break starts a new field.
  while (j < joined.length && allowed.test(joined[j]!)) {
    const at = original[j]!;
    if (j - body >= 40 && original[j - 1]! + 1 !== at && /[\r\n\t]/.test(text.slice(original[j - 1]! + 1, at)) &&
        (PREFIX_START.test(joined.slice(j, j + 16)) || NEXT_LINE.test(text.slice(at, at + 65)))) break;
    j++;
  }
  return { start: original[i]!, end: original[j - 1]! + 1, mask: bearer ? "Bearer <redacted>" : "<redacted>", rank: 2 };
}

/** A break can split a credential or separate it from the previous or next word. Match on the original
 * boundaries as well as the joined text, keeping the original offsets so no other control character changes. */
function protectSplits(text: string): string {
  if (text.search(HIDDEN) === -1) return text;
  const parts = [...text.matchAll(VISIBLE)];
  if (parts.length < 2) return text;
  const joined = parts.map((m) => m[0]).join("");
  const original = new Uint32Array(joined.length);
  let offset = 0;
  for (const m of parts) {
    for (let i = 0; i < m[0].length; i++) original[offset++] = m.index + i;
  }
  const spans: Span[] = [];
  function note(span: Span) {
    const last = spans.at(-1);
    if (!last || span.start >= last.end) spans.push(span);
    else if (span.rank > last.rank) spans[spans.length - 1] = span;
    else if (span.rank === last.rank) last.end = Math.max(last.end, span.end);
  }
  let skipJwt = 0;
  for (let i = 0; i < joined.length; i++) {
    const start = original[i]!;
    if (!/[\w-]/.test(joined[i]!) || (start && /\w/.test(text[start - 1]!))) continue;
    // Avoid scanning the same invalid JWT header once per embedded prefix.
    if ((i >= skipJwt || !joined.startsWith("eyJ", i)) && PREFIX_START.test(joined.slice(i, i + 16))) {
      const prefixed = prefixSpan(text, joined, original, i);
      if (prefixed) {
        note(prefixed);
        while (i + 1 < joined.length && original[i + 1]! < prefixed.end) i++;
        continue;
      }
      if (joined.startsWith("eyJ", i)) skipJwt = i + /^[\w-]+/.exec(joined.slice(i))![0].length;
    }
    // A neighbouring word across a break is a possible boundary, even in the middle of the joined text.
    for (const n of FIXED_LENGTHS) {
      if (i + n > joined.length) break;
      const end = original[i + n - 1]! + 1;
      if (end < text.length && /[\w-]/.test(text[end]!)) continue;
      const run = joined.slice(i, i + n);
      if (!FIXED.test(run) || ID_RE.test(run)) continue;
      const pieces = text.slice(start, end).split(/[\t\n\r]+/);
      if (n === 40 && pieces.length > 1 && pieces.every((piece) => WORDS.test(piece))) continue;
      const plainEdge = pieces.length > 1 && (PROSE.test(pieces[0]!) || PROSE.test(pieces.at(-1)!));
      note({ start, end, mask: "<redacted>", rank: plainEdge ? 0 : 1 });
    }
  }
  let result = "", cursor = 0;
  for (const { start, end, mask } of spans) {
    result += text.slice(cursor, start) + mask;
    cursor = end;
  }
  return result + text.slice(cursor);
}

/** With a JSON API-key header, mask the joined key before a standalone 37-39 digit fragment can hide its context. */
export function protectSplitKeyValue(prefix: string, value: string): string {
  if (!KEY_HEADER.test(prefix.replace(HIDDEN, "")) || value.search(HIDDEN) === -1) return value;
  const masked = protectSplits(prefix + value);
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
export function redactField(value: string, redact = (text: string) => redactOutput(text, { accountIds: [] })): string {
  // A legacy key can be embedded in an action's completion condition. Keep the surrounding instruction intact.
  if (value.includes("$") && hidesHomePath(value)) {
    value = protectCodePaths(value, true);
  }
  return hidesHomePath(value) ? "<redacted>" : redact(protectSplits(value));
}

const EMAIL_RE = /(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi;
const HOME_PATH_TOKEN =
  /(^|[\s"'=,:;({[])((?:file:\/\/)?(?:[\\/]+(?:Users|home)[\\/]+[^/\\\s"'<>|;,)\]}]+(?:[\\/][^\s"'<>|;,)\]}]*)?|[\\/]+root(?:[\\/][^\s"'<>|;,)\]}]*)?|[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"'<>|;,)\]}]+(?:[\\/][^\s"'<>|;,)\]}]*)?))/gi;
const HOME_NORM = currentHome().replaceAll("\\", "/").replace(/\/+$/, "");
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
  const scrubbed = redactAccountIds(redactOutput(text, { accountIds: [...(opts?.accountIds ?? [])] }), opts?.accountHashes)
    .replace(EMAIL_RE, "<redacted>")
    .replace(HOME_PATH_TOKEN, "$1<redacted>");
  return LOCAL_HOME_RE ? scrubbed.replace(LOCAL_HOME_RE, "$1<redacted>") : scrubbed;
}

/** Strips hidden characters, collapses whitespace, and redacts credentials, account IDs, emails, and home paths before persisting reasons. */
export function cleanStoredReason(reason: string, opts?: StoredReasonRedactOpts): string {
  const first = redactPiiAndSecrets(protectSplits(reason), opts).replace(HIDDEN, "").replace(/\s+/g, " ").trim();
  return redactPiiAndSecrets(first, opts);
}
