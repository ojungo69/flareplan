import { type Digest, digest, digestText } from "../../core/canonical.ts";
import { makeId } from "../../core/ids.ts";
import { AccountSnapshot, type OpCoverage, type OpName, type Resource } from "../../core/schema/account.ts";
import type { AccountTarget } from "./identity.ts";
import { createLimiter, DEFAULT_ACCOUNT_CONCURRENCY, paginate } from "./paginate.ts";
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

export interface SnapshotOptions {
  /** Pre-fetched sign-in identity from the same Transport and cf_profile immediately before snapshotting. */
  before?: Identity;
  /** Maximum concurrent transport calls across operations and pages (defaults to DEFAULT_ACCOUNT_CONCURRENCY). */
  concurrency?: number;
}

/**
 * Lists `ops` for the target account (spec §8.2). The sign-in is checked before and after listing; if the
 * target is out of reach before (`target_unreachable`), or the signed-in principal or its accounts differ after
 * (`identity_changed`), nothing listed can be attributed to the target, so every operation is skipped and no
 * resource kept.
 */
export async function takeAccountSnapshot(
  t: Transport,
  target: AccountTarget,
  ops: OpName[],
  now: string,
  options: SnapshotOptions = {},
): Promise<AccountSnapshot> {
  const limit = createLimiter(options.concurrency ?? DEFAULT_ACCOUNT_CONCURRENCY);
  let cfVersion: string | null;
  let before: Identity;
  let operations: OpCoverage[] = [];
  let resources: Resource[] = [];
  let consistent = false;
  let reachable: boolean;
  if (options.before === undefined) {
    [cfVersion, before] = await Promise.all([limit(() => t.version()), limit(() => t.whoami())]);
    reachable = reaches(before, target.accountId);
    if (reachable) {
      const settled = await Promise.all(
        ops.map((op) => paginate(t, op, { accountId: target.accountId }, { maxPages: 100, limit })),
      );
      operations = settled.map((r) => r.coverage);
      resources = settled.flatMap((r) => r.items);
    }
  } else {
    before = options.before;
    reachable = reaches(before, target.accountId);
    if (reachable) {
      const [version, settled] = await Promise.all([
        limit(() => t.version()),
        Promise.all(ops.map((op) => paginate(t, op, { accountId: target.accountId }, { maxPages: 100, limit }))),
      ]);
      cfVersion = version;
      operations = settled.map((r) => r.coverage);
      resources = settled.flatMap((r) => r.items);
    } else {
      cfVersion = await limit(() => t.version());
    }
  }
  if (reachable) {
    const after = await limit(() => t.whoami());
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
