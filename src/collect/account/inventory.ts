import { type Digest, digest, digestText } from "../../core/canonical.ts";
import { makeId } from "../../core/ids.ts";
import { AccountSnapshot, type OpCoverage, type OpName, type Resource } from "../../core/schema/account.ts";
import type { AccountTarget } from "./identity.ts";
import { paginate } from "./paginate.ts";
import type { Identity, Transport } from "./transport.ts";

/**
 * What was observed, not when or how fast: an unchanged account keeps its digest and ID, so the rules that read
 * it are reused (the engine keys reuse on this digest, and the clock alone must not block reuse).
 */
export function accountDigest(s: Omit<AccountSnapshot, "id" | "digest">): Digest {
  const { taken_at: _at, operations, ...rest } = s;
  return digest({ ...rest, operations: operations.map(({ duration_ms: _ms, ...o }) => o) });
}

// shortcut: one fixed threshold, make it a setting if projects need another.
const STALE_AFTER_MS = 7 * 24 * 3600 * 1000;

export type SnapshotFreshnessIssue = "expired" | "future" | "invalid";

/**
 * Classifies why an account snapshot cannot be relied upon at `now`, or null when it falls within 7 days of `taken_at`.
 * The engine folds this issue (not the raw clock) into the account reuse digest so crossing any boundary re-evaluates.
 */
export function snapshotStaleness(s: Pick<AccountSnapshot, "taken_at">, now: string): SnapshotFreshnessIssue | null {
  const takenMs = Date.parse(s.taken_at);
  const nowMs = Date.parse(now);
  if (!Number.isFinite(takenMs) || !Number.isFinite(nowMs)) return "invalid";
  const age = nowMs - takenMs;
  if (age < 0) return "future";
  if (age > STALE_AFTER_MS) return "expired";
  return null;
}

export function snapshotStaleReason(issue: SnapshotFreshnessIssue): string {
  switch (issue) {
    case "expired":
      return "the snapshot is older than 7 days";
    case "future":
      return "the snapshot timestamp is in the future";
    case "invalid":
      return "the snapshot timestamp is invalid";
  }
}

/**
 * Whether a result that rests on the snapshot cannot be relied upon at `now` (expired, future-dated or invalid).
 */
export const snapshotStale = (s: Pick<AccountSnapshot, "taken_at">, now: string): boolean => snapshotStaleness(s, now) !== null;

const reaches = (i: Identity, accountId: string) => i.authenticated && i.accounts.some((a) => a.id === accountId);
const sameIdentity = (a: Identity, b: Identity) =>
  a.principal === b.principal && a.accounts.length === b.accounts.length && a.accounts.every((x) => b.accounts.some((y) => y.id === x.id));

/**
 * Lists `ops` for the target account (spec §8.2). The sign-in is checked before and after listing; if the
 * target is out of reach before (`target_unreachable`), or the signed-in principal or its accounts differ after
 * (`identity_changed`), nothing listed can be attributed to the target, so every operation is skipped and no
 * resource kept.
 */
export async function takeAccountSnapshot(t: Transport, target: AccountTarget, ops: OpName[], now: string): Promise<AccountSnapshot> {
  const cfVersion = await t.version();
  const before = await t.whoami();
  let operations: OpCoverage[] = [];
  let resources: Resource[] = [];
  let consistent = false;
  const reachable = reaches(before, target.accountId);
  if (reachable) {
    for (const op of ops) {
      const { items, coverage } = await paginate(t, op, { accountId: target.accountId });
      operations.push(coverage);
      resources.push(...items);
    }
    const after = await t.whoami();
    consistent = reaches(after, target.accountId) && sameIdentity(before, after);
  }
  if (!consistent) {
    const reason = reachable ? "identity_changed" : "target_unreachable";
    operations = ops.map((op) => ({ op, status: "skipped", pages_fetched: 0, pages_total: null, reason, error_codes: [], duration_ms: 0 }));
    resources = [];
  }
  const body = {
    kind: "AccountSnapshot" as const,
    taken_at: now,
    transport: t.kind,
    cf_version: cfVersion,
    account: { label: target.label, hash: digestText(target.accountId) },
    profile: target.profile,
    identity_consistent: consistent,
    operations,
    resources,
  };
  const d = accountDigest(body);
  return AccountSnapshot.parse({ ...body, id: makeId("SNAP", "account", d), digest: d });
}
