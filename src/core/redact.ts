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
// The legacy Cloudflare global API key: exactly 37 lower-case hex characters. No git SHA or digest has that length.
const GLOBAL_KEY37 = /(?<![A-Za-z0-9_-])[0-9a-f]{37}(?![A-Za-z0-9_-])/g;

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
    .replace(GLOBAL_KEY37, "<redacted>")
    .replace(TOKEN40, (m) => (ID_RE.test(m) ? m : "<redacted>"));
}
