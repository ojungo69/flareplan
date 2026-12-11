import { configAccountUnmapped, configAccountUnreadable, UNLABELED } from "../collect/account/identity.ts";
import { snapshotStaleReason, snapshotStaleness } from "../collect/account/inventory.ts";
import { makeAction } from "../core/actions.ts";
import type { OpName, Resource } from "../core/schema/account.ts";
import type { EvidenceRef } from "../core/schema/common.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { accountProblem, configKeyOf, configQuestion, envDeployed } from "./binding-declared-vs-used.ts";
import { coverageAction, noSnapshotAction } from "./snapshot-coverage.ts";
import { result, type Rule } from "./types.ts";

/** One thing the config refers to, and how to find it in a listing. */
interface Wanted {
  subject: string;
  op: OpName;
  /** The resource type in the snapshot. */
  type: Resource["type"];
  matches: (r: Resource) => boolean;
  configPath: string;
  /** The part of the account the resource is in, as a listing's coverage.target names it (an R2 jurisdiction). */
  target?: string;
}

function wantedOf(env: EnvConfig, deployed: boolean | null): { wanted: Wanted[]; skipped: string[] } {
  const wanted: Wanted[] = [];
  const skipped: string[] = [];
  const add = (w: Wanted | null, label: string) => (w ? wanted.push(w) : skipped.push(label));
  // An empty ID or name is one the config does not state literally (an entry a spread emptied): nothing to look up.
  const queue = (queue: string, subject: string, configPath: string): Wanted | null =>
    queue === ""
      ? null
      : {
          subject,
          op: "queues.list",
          type: "queue",
          // A queue binding names the queue, but the API also knows it by ID.
          matches: (r) => r.type === "queue" && (r.id === queue || r.name === queue),
          configPath,
        };
  env.bindings.forEach((b, i) => {
    const subject = `${env.name}.${b.name ?? `${b.type}#${i}`}`;
    const configPath = configKeyOf(b);
    const label = `${subject} (${b.type})`;
    switch (b.type) {
      case "kv":
        add(b.id ? { subject, op: "kv.namespaces.list", type: "kv_namespace", matches: (r) => r.type === "kv_namespace" && r.id === b.id, configPath } : null, label);
        break;
      case "d1":
        // An ID the config does not state ("") may be set, and it, not the name, decides the database.
        add(b.database_id !== "" && (b.database_id || b.database_name) ? { subject, op: "d1.databases.list", type: "d1_database", matches: (r) => r.type === "d1_database" && (b.database_id ? r.id === b.database_id : r.name === b.database_name), configPath } : null, label);
        break;
      case "r2": {
        const known = !!b.bucket_name && b.jurisdiction !== null;
        const target = `jurisdiction=${b.jurisdiction}`;
        add(known ? { subject, op: "r2.buckets.list", type: "r2_bucket", matches: (r) => r.type === "r2_bucket" && r.name === b.bucket_name, configPath, target } : null, label);
        break;
      }
      case "queue_producer":
        add(queue(b.queue, subject, configPath), label);
        break;
      case "durable_object": {
        // Declared in this worker unless script_name says otherwise ("": not stated, so not known); a DO class exists only
        // once the worker is deployed, and an inferred worker name is only a guess so it cannot identify the DO script.
        const script = b.script_name ?? (env.worker_name_provenance === "documented" ? env.worker_name : null);
        if (!script || !b.class_name || deployed !== true) skipped.push(label);
        else wanted.push({ subject, op: "do.namespaces.list", type: "do_namespace", matches: (r) => r.type === "do_namespace" && r.class === b.class_name && r.script === script, configPath });
        break;
      }
      default:
        break; // service, var and other bindings name no listed resource.
    }
  });
  for (const c of env.queue_consumers) add(queue(c.queue, `${env.name}.queue-consumer:${c.queue}`, "queues.consumers"), `${env.name}.queue-consumer (queue)`);
  // An inferred worker name is a guess, so its absence proves nothing.
  if (env.worker_name && deployed === true) {
    const name = env.worker_name;
    if (env.worker_name_provenance === "documented") wanted.push({ subject: `${env.name}.worker`, op: "workers.list", type: "worker", matches: (r) => r.type === "worker" && r.name === name, configPath: "name" });
    else skipped.push(`${env.name}.worker (name inferred)`);
  }
  return { wanted, skipped };
}

/**
 * What maps an environment that neither flareplan.yaml nor the config puts on an account. One snapshot covers one
 * account, so the label must be the snapshot's; an account no label names needs one, which only a person confirms.
 */
function unresolvedHow(label: string): string {
  // The environment is the one in the result's subject: its name is a config string, so the Action does not repeat it.
  const literal = "or the Wrangler config sets account_id for that environment as a literal";
  return label === UNLABELED
    ? `flareplan.yaml maps the environment in this result's subject to an account label with a cf_profile (environments.<name>.account, with deployed, and accounts.<label>.cf_profile), and a person runs flareplan inspect --account --confirm-label <label> in a terminal, which records the label and saves a snapshot of its account; ${literal}`
    : `flareplan.yaml maps the environment in this result's subject to the snapshot's account label (environments.<name>.account: ${label}, with deployed) if it runs on that account, ${literal}; an environment on another account stays unknown, as one snapshot covers one account`;
}

export const accountResourceExists: Rule = {
  id: "account.resource-exists",
  summary:
    "Every resource the config names is in a complete account listing, under 7 days old, of that environment's own account.",
  version: 12,
  kind: "deterministic",
  maturity: "reviewed",
  products: ["workers", "kv", "d1", "r2", "queues", "durable-objects"],
  sources: ["SF-api-kv-list", "SF-api-d1-list", "SF-api-r2-cursor", "SF-api-queues-list", "SF-api-do-list", "SF-api-workers-scripts-list", "SF-cf-pagination-total-pages", "SF-cf-pagination-cursor"],
  limitations: [
    "Absence is concluded only from a listing that was complete, and only for the account the environment maps to.",
    "A binding whose ID, name or script the config does not state literally, a Durable Object of an environment that is not known to be deployed, a worker whose name was inferred, and an R2 bucket outside the jurisdiction the listing covers (cf lists the default one) are not checked.",
    "Service bindings are not looked up.",
  ],
  reads: ["config", "account", "settings"],
  evaluate(m: Model): CheckResult[] {
    const account = m.account;
    // Without a snapshot, snapshot.coverage already reports every missing listing with its action.
    if (!account) return [];
    if (!m.config) {
      return [
        result(accountResourceExists, {
          subject: "config",
          status: "unknown",
          freshness: "unavailable",
          provenance: "observed",
          severity: "high",
          message: "No Wrangler config could be read, so no resource can be compared with the account snapshot.",
          evidence: [],
          scope: { examined: [`account snapshot ${account.id}`], not_examined: [{ item: "wrangler config", reason: "not_configured" }] },
          // Without the candidate files: they come from the code snapshot, which this rule does not read (reading it would
          // re-run the rule on every code edit). binding.declared-vs-used asks the same question, same ID, with them.
          actions: [configQuestion(m.settings)],
        }),
      ];
    }
    // A result that rests on a stale or future/invalid-timestamp snapshot is not current.
    const staleIssue = snapshotStaleness(account, m.now);
    const aged = staleIssue !== null;
    const reasonText = staleIssue ? snapshotStaleReason(staleIssue) : "";
    const out: CheckResult[] = [];
    for (const [envIndex, env] of m.config.environments.entries()) {
      const deployed = envDeployed(m, env);
      const { wanted, skipped } = wantedOf(env, deployed);
      if (wanted.length === 0 && skipped.length === 0) continue;
      const scope = {
        examined: [m.config.file, `account snapshot ${account.id}`],
        not_examined: skipped.map((item) => ({ item: item.slice(0, 300), reason: "other" as const })),
      };
      // An account the config states but FlarePlan cannot compare (cf's accountId, unhashed) may not be the snapshot's,
      // whatever the settings label says. With no settings label, the config's hash decides; it proves nothing when
      // the config does not state the environment's own account for certain (a spread over the environment may set
      // another).
      const unlabeled = m.settings.environments?.[env.name] === undefined;
      const problem =
        (configAccountUnmapped(m.config, env) ? "config_account_unmapped" : null) ??
        accountProblem(m, env, account) ??
        (unlabeled && configAccountUnreadable(m.config, env) ? "account_unresolved" : null);
      if (problem) {
        let doneWhen = "the environment in this result's subject maps to the account of the snapshot";
        if (problem === "config_account_unmapped") {
          doneWhen = "FlarePlan compares the accountId the config states for the environment in this result's subject with the snapshot's account (this version leaves cf's accountId unread)";
        } else if (problem === "account_unresolved") {
          doneWhen = unresolvedHow(account.account.label);
        }
        out.push(
          result(accountResourceExists, {
            subject: `${env.name}.account`,
            status: "unknown",
            freshness: "unavailable",
            provenance: "observed",
            severity: "high",
            message: `Which account the ${env.name} environment uses is not confirmed to be the snapshot's account (${problem.replaceAll("_", " ")}); no resource was compared.`,
            evidence: [{ type: "observation", snapshot: account.id, resource: "account" }],
            scope: { ...scope, not_examined: [...scope.not_examined, ...wanted.map((w) => ({ item: w.subject, reason: "other" as const }))] },
            actions: [
              // Seeded with the environment's position: the top level and an environment called default share a name.
              makeAction(`account.resource-exists#environments[${envIndex}]`, {
                kind: "confirm_account",
                actor: "user",
                template: problem,
                // The environment by position (decision 16); the label comes only from flareplan.yaml or the registry.
                params: { env_index: envIndex, account: account.account.label },
                // Re-running inspect never maps an environment to an account: the user's mapping does, then check shows it.
                argv: problem === "account_unresolved" ? ["check"] : ["inspect", "--account"],
                doneWhen,
              }),
            ],
          }),
        );
        continue;
      }
      // Never silently dropped: a resource that cannot be looked up is reported, not treated as present or absent.
      for (const item of skipped) {
        out.push(
          result(accountResourceExists, {
            subject: item.slice(0, 300),
            status: "not_applicable",
            freshness: "current",
            provenance: "observed",
            severity: "info",
            message: "Not checked against the account: the config does not state literally what to look up, or the target is not known to exist yet.",
            evidence: [{ type: "config", file: m.config.file, path: env.name === "default" ? "." : `env.${env.name}` }],
            scope,
            actions: [],
          }),
        );
      }
      for (const w of wanted) {
        const coverage = account.operations.find((o) => o.op === w.op);
        const config: EvidenceRef = { type: "config", file: m.config.file, path: w.configPath };
        const base = { subject: w.subject, provenance: "observed" as const, scope };
        if (w.target !== undefined && coverage?.status === "complete" && coverage.target === undefined) {
          out.push(result(accountResourceExists, {
            ...base,
            status: "unknown",
            freshness: "unavailable",
            severity: "high",
            message: "The R2 listing has no recorded jurisdiction, so it cannot establish whether this bucket exists in the configured jurisdiction.",
            evidence: [config, { type: "observation", snapshot: account.id, resource: w.op }],
            actions: [makeAction(`account.resource-exists:${w.subject}:r2-target`, {
              kind: "refresh_snapshot",
              actor: "agent",
              template: "r2_listing_jurisdiction_unknown",
              argv: ["inspect", "--account"],
              doneWhen: "a new account snapshot records a complete R2 listing for the default jurisdiction, so check can determine whether the listing covers the binding",
            })],
          }));
          continue;
        }
        // A listing of another part of the account (cf lists R2's default jurisdiction only) cannot show this resource,
        // complete or not, and nothing FlarePlan runs lists the other part: not checked, never absent.
        if (coverage?.target !== undefined && w.target !== undefined && coverage.target !== w.target) {
          out.push(
            result(accountResourceExists, {
              ...base,
              status: "not_applicable",
              freshness: "current",
              severity: "info",
              message: "The R2 listing covers a different jurisdiction from the one in the binding.",
              evidence: [config, { type: "observation", snapshot: account.id, resource: w.op }],
              actions: [],
            }),
          );
          continue;
        }
        if (coverage?.status !== "complete") {
          // A 403, a cut-off listing or a missing listing says nothing about the resource (spec §8.2).
          out.push(
            result(accountResourceExists, {
              ...base,
              status: "unknown",
              freshness: "unavailable",
              severity: "high",
              message: `${w.type} could not be checked: ${w.op} was ${coverage ? `not complete (${coverage.status})` : "not taken"}.`,
              evidence: [config, { type: "observation", snapshot: account.id, resource: w.op }],
              actions: [coverageAction(w.op, coverage, account.cf_version)],
            }),
          );
          continue;
        }
        const found = account.resources.find(w.matches);
        if (aged) {
          // Decision 2 (docs/superpowers/specs/2026-12-10-decisions.md): a listing older than 7 days (or dated
          // inconsistently with now) says nothing about what the account holds now, so neither presence nor absence is
          // claimed from it. The message keeps what it showed; the Action is snapshot.coverage's refresh (one per op).
          out.push(
            result(accountResourceExists, {
              ...base,
              status: "unknown",
              freshness: "stale",
              severity: "medium",
              message: `${w.type} ${found ? "was" : "was not"} in the complete ${w.op} listing of account ${account.account.label}, but ${reasonText}.`,
              evidence: [config, { type: "observation", snapshot: account.id, resource: w.op }],
              actions: [noSnapshotAction(w.op, "listing_stale")],
            }),
          );
          continue;
        }
        if (found) {
          const id = "id" in found ? found.id : "name" in found ? found.name : found.worker;
          out.push(
            result(accountResourceExists, {
              ...base,
              status: "pass",
              freshness: "current",
              severity: "info",
              message: `${w.type} is in the complete ${w.op} listing of account ${account.account.label}.`,
              evidence: [config, { type: "observation", snapshot: account.id, resource: `${found.type}/${id}`.slice(0, 200) }],
              actions: [],
            }),
          );
        } else {
          out.push(
            result(accountResourceExists, {
              ...base,
              status: "fail",
              freshness: "current",
              severity: "high",
              message: `${w.type} is not in the complete ${w.op} listing of account ${account.account.label}.`,
              evidence: [config, { type: "observation", snapshot: account.id, resource: w.op }],
              actions: [],
            }),
          );
        }
      }
    }
    return out;
  },
};
