import { jsonShowsAsIs } from "../core/output.ts";
import { cleanStoredReason } from "../core/redact.ts";
import { Digest } from "../core/schema/common.ts";

/** Reject private text before a request becomes a stored input, an outbound URL, or a returned draft. */
export function shareable(value: unknown): boolean {
  if (typeof value === "string") {
    if (Digest.safeParse(value).success) return true;
    return jsonShowsAsIs(value) && cleanStoredReason(value) === value.replace(/\s+/g, " ").trim();
  }
  if (Array.isArray(value)) return value.every(shareable);
  if (value && typeof value === "object") return Object.values(value).every(shareable);
  return true;
}
