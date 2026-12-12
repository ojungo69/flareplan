import { homedir } from "node:os";
import { digestText } from "./canonical.ts";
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
const GLOBAL_KEY_CTX = /\b((?:x-auth-key|(?:cloudflare|cf)[_-]api[_-](?:key|token))["'`\\]*\s*[:=]\s*["'`\\]*)[0-9a-f]{37,45}(?![A-Za-z0-9_-])/gi;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Last filter before anything is printed. Account IDs become "<account>"; resource IDs such as KV namespace IDs are kept. */
export function redactOutput(text: string, known: { accountIds: string[]; canaries?: string[] }): string {
  let out = text;
  for (const id of known.accountIds) if (id) out = out.replace(new RegExp(escapeRe(id), "gi"), "<account>");
  for (const canary of known.canaries ?? []) if (canary) out = out.replaceAll(canary, "<redacted>");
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
const EMAIL_RE = /(?:mailto:)?[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gi;
const HOME_PATH_TOKEN =
  /(^|[\s"'=,:;({[])((?:file:\/\/)?(?:[\\/]+(?:Users|home)[\\/]+[^/\\\s"'<>|;,)\]}]+(?:[\\/][^\s"'<>|;,)\]}]*)?|[\\/]+root(?:[\\/][^\s"'<>|;,)\]}]*)?|[A-Za-z]:[\\/]+Users[\\/]+[^/\\\s"'<>|;,)\]}]+(?:[\\/][^\s"'<>|;,)\]}]*)?))/gi;
const HOME_NORM = homedir().replaceAll("\\", "/").replace(/\/+$/, "");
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
  const first = redactPiiAndSecrets(text, opts);
  const cleaned = first.replace(HIDDEN, (c) => (c === "\n" ? "\n" : c === "\r" || c === "\t" ? " " : ""));
  return redactPiiAndSecrets(cleaned, opts);
}

/** Strips hidden characters, collapses whitespace, and redacts credentials, account IDs, emails, and home paths before persisting reasons. */
export function cleanStoredReason(reason: string, opts?: StoredReasonRedactOpts): string {
  const first = redactPiiAndSecrets(reason, opts).replace(HIDDEN, "").replace(/\s+/g, " ").trim();
  return redactPiiAndSecrets(first, opts);
}
