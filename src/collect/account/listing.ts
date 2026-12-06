import { makeAction } from "../../core/actions.ts";
import type { OpCoverage } from "../../core/schema/account.ts";
import type { Action } from "../../core/schema/actions.ts";
import { ALLOWLIST } from "./allowlist.ts";

// Reasons a later run can clear: a per-call timeout, a listing that changed while it was read, cf not starting this
// once, a sign-in that changed during the run. Every other reason comes back on every run: cf output FlarePlan does
// not read (drift), or FlarePlan's own page limit. snapshot.coverage and account.resource-exists give these Actions
// and cache their results by rule version, so a change here (or to ALLOWLIST's permissions) needs both versions bumped.
const TRANSIENT = new Set(["timeout", "count_mismatch", "cursor_repeat", "listing_changed", "cf_not_run", "identity_changed", "target_unreachable"]);

const ARGV = ["inspect", "--account"];

/**
 * The Action for a listing that is not complete (spec §8.2), shared by `inspect` and the account rules: a denied
 * listing names its permission and fact from ALLOWLIST; a transient failure is the agent's to retry; anything a
 * re-run cannot change goes to the user, so an agent does not loop on it. null for a complete listing.
 */
export function listingAction(o: Pick<OpCoverage, "op" | "status" | "reason" | "error_codes">, salt: string, cfVersion: string | null): Action | null {
  if (o.status === "complete") return null;
  const doneWhen = `${o.op} is listed completely`;
  // paginate reports a 403 on a later page as partial with this reason; the permission is the same.
  if (o.status === "denied" || o.reason === "access_denied") {
    const { requiredPermission: permission, fact } = ALLOWLIST[o.op];
    const params = { op: o.op, permission, ...(fact === null ? {} : { fact }) };
    return makeAction(salt, { kind: "grant_permission", actor: "user", template: "listing_denied", params, argv: ARGV, doneWhen });
  }
  const params = { op: o.op, status: o.status, ...(o.reason === null ? {} : { reason: o.reason }) };
  // An exit with no API error code is cf refusing the call itself (a renamed flag, say), not a failed API request.
  const transient = o.status !== "unsupported" && (o.reason === null || TRANSIENT.has(o.reason) || (o.reason === "exit_nonzero" && o.error_codes.length > 0));
  if (transient) return makeAction(salt, { kind: "refresh_snapshot", actor: "agent", template: "listing_incomplete", params, argv: ARGV, doneWhen });
  const user = (template: string, why: string) =>
    makeAction(salt, { kind: "ask_user", actor: "user", template, params: { ...params, ...(cfVersion === null ? {} : { cf_version: cfVersion }) }, argv: ARGV, doneWhen: `${doneWhen}: ${why}` });
  if (o.reason === "no_cf_command") return user("listing_unsupported", "cf has no command for it, so it stays unknown until cf has one");
  if (o.reason === "max_pages") return user("listing_limit", "the account has more pages of it than FlarePlan reads in one run (100), so it stays unknown");
  // Not necessarily drift: a failed network call exits the same way, and only the user can tell the two apart.
  if (o.reason === "exit_nonzero") return user("cf_call_failed", "cf exited with an error but no API error code, as when it refuses a flag (a cf version FlarePlan does not support) or cannot reach the API (a network failure)");
  return user("cf_output_unrecognized", "cf prints it in a shape FlarePlan reads (a cf version FlarePlan supports)");
}
