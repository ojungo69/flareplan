import { ID_RE } from "./ids.ts";

const BEARER = /\bbearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g;
const SK = /\bsk-[A-Za-z0-9_-]{20,}/g;
// A standalone 40-char run mixing upper case, lower case and digits, like a Cloudflare API token.
// Git SHAs and digests (lower-case hex), env var names (no lower case) and FlarePlan IDs survive.
const TOKEN40 = /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])/g;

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
    .replace(TOKEN40, (m) => (ID_RE.test(m) ? m : "<redacted>"));
}
