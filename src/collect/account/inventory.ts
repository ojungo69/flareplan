import { digest, digestText } from "../../core/canonical.ts";
import { makeId } from "../../core/ids.ts";
import { AccountSnapshot, type OpCoverage, type OpName, type Resource } from "../../core/schema/account.ts";
import type { AccountTarget } from "./identity.ts";
import { paginate } from "./paginate.ts";
import type { Identity, Transport } from "./transport.ts";

const reaches = (i: Identity, accountId: string) => i.authenticated && i.accounts.some((a) => a.id === accountId);
const sameAccounts = (a: Identity, b: Identity) =>
  a.accounts.length === b.accounts.length && a.accounts.every((x) => b.accounts.some((y) => y.id === x.id));

/**
 * Lists `ops` for the target account (spec §8.2). The sign-in is checked before and after listing; if it
 * changed, nothing listed can be attributed to the target, so every operation is skipped and no resource kept.
 */
export async function takeAccountSnapshot(t: Transport, target: AccountTarget, ops: OpName[], now: string): Promise<AccountSnapshot> {
  const cfVersion = await t.version();
  const before = await t.whoami();
  let operations: OpCoverage[] = [];
  let resources: Resource[] = [];
  let consistent = false;
  if (reaches(before, target.accountId)) {
    for (const op of ops) {
      const { items, coverage } = await paginate(t, op, { accountId: target.accountId });
      operations.push(coverage);
      resources.push(...items);
    }
    const after = await t.whoami();
    consistent = reaches(after, target.accountId) && sameAccounts(before, after);
  }
  if (!consistent) {
    operations = ops.map((op) => ({ op, status: "skipped", pages_fetched: 0, pages_total: null, reason: "identity_changed", error_codes: [], duration_ms: 0 }));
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
  const d = digest(body);
  return AccountSnapshot.parse({ ...body, id: makeId("SNAP", "account", d), digest: d });
}
