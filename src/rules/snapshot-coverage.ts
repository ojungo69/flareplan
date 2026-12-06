import { makeAction } from "../core/actions.ts";
import type { OpName, OpStatus } from "../core/schema/account.ts";
import type { Binding } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { configUnreadableAction } from "./binding-declared-vs-used.ts";
import { result, type Rule } from "./types.ts";

const OP_OF: Partial<Record<Binding["type"], OpName>> = {
  kv: "kv.namespaces.list",
  d1: "d1.databases.list",
  r2: "r2.buckets.list",
  queue_producer: "queues.list",
  durable_object: "do.namespaces.list",
};

// The least-privileged read permission each listing accepts, from the api-*-perms facts. No fact covers DO listing.
const PERMISSION: Record<OpName, { name: string; fact: string } | null> = {
  "workers.list": { name: "Workers Scripts Read", fact: "SF-api-workers-scripts-perms" },
  "workers.settings": { name: "Workers Scripts Read", fact: "SF-api-workers-scripts-perms" },
  "kv.namespaces.list": { name: "Workers KV Storage Metadata Read", fact: "SF-api-kv-perms" },
  "d1.databases.list": { name: "D1 Metadata Read", fact: "SF-api-d1-perms" },
  "r2.buckets.list": { name: "Workers R2 Storage Metadata Read", fact: "SF-api-r2-perms" },
  "queues.list": { name: "Queues Metadata Read", fact: "SF-api-queues-perms" },
  "do.namespaces.list": null,
};

// Salted per op: one constant salt gave every refresh the same ID, so actionsOf collapsed distinct ops into one Action.
const refresh = (template: string, op: OpName, params: Record<string, string> = {}) =>
  makeAction(`snapshot.coverage:${op}`, {
    kind: "refresh_snapshot",
    actor: "agent",
    template,
    params,
    argv: ["inspect", "--account"],
    doneWhen: "an account snapshot lists every resource kind the config references",
  });

/** What to do about a listing that is not complete: a denied one needs a permission, any other one needs a new snapshot. */
export function coverageAction(op: OpName, status: OpStatus) {
  const permission = PERMISSION[op];
  // A 403 repeats on every refresh, so a denied listing never gets a refresh action, even when no fact names the permission.
  if (status === "denied" && !permission) {
    return makeAction(`snapshot.coverage:${op}`, {
      kind: "ask_user",
      actor: "user",
      template: "listing_denied_unknown_permission",
      params: { op },
      argv: ["inspect", "--account"],
      doneWhen: `${op} is listed completely`,
    });
  }
  return status === "denied" && permission
    ? makeAction(`snapshot.coverage:${op}`, {
        kind: "grant_permission",
        actor: "user",
        template: "listing_denied",
        params: { op, permission: permission.name, fact: permission.fact },
        argv: ["inspect", "--account"],
        doneWhen: `${op} is listed completely`,
      })
    : refresh("listing_incomplete", op, { op, status });
}

export const noSnapshotAction = (op: OpName, template: string) => refresh(template, op, { op });

export const snapshotCoverage: Rule = {
  id: "snapshot.coverage",
  version: 2,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers"],
  sources: ["SF-api-workers-scripts-perms", "SF-api-kv-perms", "SF-api-d1-perms", "SF-api-r2-perms", "SF-api-queues-perms"],
  limitations: ["Which listings are needed is read from the bindings of every environment in the config; service bindings and queue consumers of other workers are not followed."],
  reads: ["config", "account"],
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
          actions: [configUnreadableAction()],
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
    return [...ops].sort().map((op) => {
      const coverage = account?.operations.find((o) => o.op === op);
      // Only a complete listing is current evidence; anything else means the listing itself is unavailable.
      const freshness = coverage?.status === "complete" ? ("current" as const) : ("unavailable" as const);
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
        return result(snapshotCoverage, { ...base, status: "pass", severity: "info", message: `${op} was listed completely.`, evidence, actions: [] });
      }
      // A denied or cut-off listing is never read as "the resource is absent" (spec §8.2).
      const action = coverageAction(op, coverage.status);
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
