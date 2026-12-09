import { ALLOWLIST } from "../collect/account/allowlist.ts";
import { snapshotStaleReason, snapshotStaleness } from "../collect/account/inventory.ts";
import { listingAction } from "../collect/account/listing.ts";
import { makeAction } from "../core/actions.ts";
import { type OpCoverage, OpName } from "../core/schema/account.ts";
import type { Action } from "../core/schema/actions.ts";
import type { Binding } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configQuestion } from "./binding-declared-vs-used.ts";
import { result, type Rule } from "./types.ts";

const OP_OF: Partial<Record<Binding["type"], OpName>> = {
  kv: "kv.namespaces.list",
  d1: "d1.databases.list",
  r2: "r2.buckets.list",
  queue_producer: "queues.list",
  durable_object: "do.namespaces.list",
};

// Salted per op: one constant salt gave every refresh the same ID, so actionsOf collapsed distinct ops into one Action.
export const noSnapshotAction = (op: OpName, template: string) =>
  makeAction(`snapshot.coverage:${op}`, {
    kind: "refresh_snapshot",
    actor: "agent",
    template,
    params: { op },
    argv: ["inspect", "--account"],
    doneWhen: `a current account snapshot contains a complete listing for ${op}`,
  });

/**
 * What to do about a listing that is not complete, the same as inspect says (listing.ts reads the permission and its
 * fact from ALLOWLIST); a listing the snapshot lacks needs a new snapshot. One salt per op for both account rules, so
 * check shows each Action once.
 */
export function coverageAction(op: OpName, coverage: OpCoverage | undefined, cfVersion: string | null): Action {
  return (coverage && listingAction(coverage, `snapshot.coverage:${op}`, cfVersion)) || noSnapshotAction(op, "listing_not_taken");
}

export const snapshotCoverage: Rule = {
  id: "snapshot.coverage",
  summary:
    "The account snapshot holds a complete listing, under 7 days old, of every kind of resource the config binds; a denied, partial or old listing is unknown with the step that fixes it.",
  version: 9,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  // The permission facts the Actions cite, from the same table inspect uses.
  sources: [...new Set(OpName.options.flatMap((op) => ALLOWLIST[op].fact ?? []))],
  limitations: ["Which listings are needed is read from the bindings of every environment in the config; service bindings and queue consumers of other workers are not followed."],
  reads: ["config", "account", "settings"],
  evaluate(m: Model): CheckResult[] {
    if (!m.config) {
      return [
        result(snapshotCoverage, {
          subject: "config",
          status: "unknown",
          freshness: "unavailable",
          provenance: "observed",
          severity: "medium",
          message: "No Wrangler config could be read, so it is not known which account listings are needed.",
          evidence: [],
          scope: { examined: [], not_examined: [{ item: "wrangler config", reason: "not_configured" }] },
          // Without the candidate files: they come from the code snapshot, which this rule does not read (reading it would
          // re-run the rule on every code edit). binding.declared-vs-used asks the same question, same ID, with them.
          actions: [configQuestion(m.settings)],
        }),
      ];
    }
    const ops = new Set<OpName>();
    for (const env of m.config.environments) {
      if (env.worker_name) ops.add("workers.list");
      for (const b of env.bindings) {
        const op = OP_OF[b.type];
        if (op) ops.add(op);
      }
      if (env.queue_consumers.length > 0) ops.add("queues.list");
    }
    const account = m.account;
    const scope = {
      examined: [m.config!.file, ...(account ? [`account snapshot ${account.id}`] : [])],
      not_examined: account ? [] : [{ item: "account", reason: "not_configured" as const }],
    };
    // A complete listing older than 7 days (or dated inconsistently with `now`) may miss resources created or removed since.
    const staleIssue = account !== null ? snapshotStaleness(account, m.now) : null;
    const stale = staleIssue !== null;
    return [...ops].sort().map((op) => {
      const coverage = account?.operations.find((o) => o.op === op);
      // Only a complete listing is evidence; anything else means the listing itself is unavailable.
      const freshness = coverage?.status !== "complete" ? ("unavailable" as const) : stale ? ("stale" as const) : ("current" as const);
      const base = { subject: op, freshness, provenance: "observed" as const, scope };
      if (!account || !coverage) {
        return result(snapshotCoverage, {
          ...base,
          status: "unknown",
          severity: "medium",
          message: `${op} has not been observed${account ? " in the account snapshot" : ": there is no account snapshot"}.`,
          evidence: [],
          actions: [noSnapshotAction(op, account ? "listing_not_taken" : "no_account_snapshot")],
        });
      }
      const evidence = [{ type: "observation" as const, snapshot: account.id, resource: op }];
      if (coverage.status === "complete") {
        if (stale) {
          return result(snapshotCoverage, {
            ...base,
            status: "unknown",
            severity: "medium",
            message: `${op} was listed completely, but ${snapshotStaleReason(staleIssue!)}.`,
            evidence,
            actions: [noSnapshotAction(op, "listing_stale")],
          });
        }
        return result(snapshotCoverage, { ...base, status: "pass", severity: "info", message: `${op} was listed completely.`, evidence, actions: [] });
      }
      // A denied or cut-off listing is never read as "the resource is absent" (spec §8.2).
      const action = coverageAction(op, coverage, account.cf_version);
      return result(snapshotCoverage, {
        ...base,
        status: "unknown",
        severity: "medium",
        message: `${op} was not listed completely (${coverage.status}); resources missing from it may still exist.`,
        evidence,
        actions: [action],
      });
    });
  },
};
