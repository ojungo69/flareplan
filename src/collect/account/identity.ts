import { makeAction } from "../../core/actions.ts";
import { digestText } from "../../core/canonical.ts";
import type { Action } from "../../core/schema/actions.ts";
import { Key } from "../../core/schema/common.ts";
import type { ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import type { Registry } from "../../core/schema/user.ts";
import type { Identity } from "./transport.ts";

/** The raw ID stays in memory for cf's environment; snapshots keep only `label` and digestText(accountId). */
export type AccountTarget = { label: string; accountId: string; profile: string | null };

/** The label of an account that neither flareplan.yaml nor registry.json names. */
const UNLABELED = "unlabeled";

// Labels reach Action params and the inspect summary, so only key-shaped ones are used (spec §13.2).
const isLabel = (s: string) => Key.safeParse(s).success;

/** The account label inspect targets: the default environment's, else the one label every environment uses. */
export function targetLabel(settings: ProjectSettings): string | null {
  const envs = settings.environments ?? {};
  if (envs.default) return envs.default.account;
  const labels = [...new Set(Object.values(envs).map((e) => e.account))];
  return labels.length === 1 ? labels[0]! : null;
}

export function profileOf(settings: ProjectSettings, label: string | null): string | null {
  return label === null ? null : (settings.accounts?.[label]?.cf_profile ?? null);
}

const RETRY = ["inspect", "--account"];
// Not a record ID: each of these user actions leaves the account snapshot untaken or unusable until the user acts.
const BLOCKING = ["account-snapshot"];
// How the user can name the project's account. account_id also confirms the label; a cf profile that reaches one
// account only ends the ambiguity, and that snapshot stays unlabeled (nothing writes registry.json yet).
const REMEDIES = ["wrangler-account-id", "single-account-cf-profile"];

// Params hold labels, counts and reason codes only: never an account ID, name or email (spec §8.2, §14).
const userAction = (kind: "ask_user" | "confirm_account" | "grant_permission", template: string, params: Action["why"]["params"], doneWhen: string, options?: string[]) =>
  makeAction(`inspect:account:${template}`, { kind, actor: "user", blocking: BLOCKING, template, params, argv: RETRY, doneWhen, ...(options ? { options } : {}) });

const invalidLabel = () =>
  userAction("confirm_account", "account_label_invalid", {}, "flareplan.yaml names the default environment's account with a key: lowercase letters and digits joined by single hyphens, at most 60 characters");

// cf runs in an empty directory outside the repository with a minimal environment (cf.ts). Without --profile it
// uses its default profile or one bound to a parent of that directory (such as the home directory), never a
// `cf auth activate` binding on the repository, which the user's own cf may use there.
const withProfileHint = (doneWhen: string, profile: string | null) =>
  profile === null ? `${doneWhen}; FlarePlan runs cf outside the repository, so a profile bound to it with cf auth activate is not used: name the profile as accounts.<label>.cf_profile in flareplan.yaml` : doneWhen;

/**
 * A confirm_account Action when a snapshot's label is not the one flareplan.yaml gives the default environment:
 * the snapshot cannot stand for that account, so inspect does not save it and account checks stay unknown until
 * the user confirms the account. Settings that name no label claim no account, so there is nothing to confirm.
 */
export function unconfirmedLabelAction(settings: ProjectSettings, label: string): Action | null {
  const expected = targetLabel(settings);
  if (expected === null) return null;
  if (!isLabel(expected)) return invalidLabel();
  if (label === expected) return null;
  return userAction(
    "confirm_account",
    "account_label_unconfirmed",
    { label, expected },
    withProfileHint("the Wrangler config's account_id names the account flareplan.yaml labels for the default environment", profileOf(settings, expected)),
  );
}

/**
 * Picks the account to read (spec §8.2): the Wrangler config's account_id wins; else the settings label mapped
 * through registry.json; else the only account the sign-in reaches; else the user chooses. An account the
 * config or the mapping names but the sign-in cannot reach is never swapped for another one, and the settings
 * label is given only to an account one of those two names: the only account could be any login's.
 */
export function resolveAccountTarget(settings: ProjectSettings, config: ProjectConfig | null, identity: Identity, registry: Registry): AccountTarget | Action {
  const label = targetLabel(settings);
  if (label !== null && !isLabel(label)) return invalidLabel();
  // An unconfirmed account carries this label, so a settings label spelled the same would pass for confirmed.
  if (label === UNLABELED) return userAction("confirm_account", "account_label_reserved", { label }, `flareplan.yaml labels accounts with a name other than "${UNLABELED}"`);
  const profile = profileOf(settings, label);
  if (!identity.authenticated) {
    return userAction(
      "grant_permission",
      "cf_sign_in_unconfirmed",
      { reason: identity.reason ?? "not_signed_in", ...(profile === null ? {} : { profile }) },
      withProfileHint("cf auth whoami reports a valid sign-in (run it in a terminal; sign in with cf auth login if needed)", profile),
    );
  }
  const accounts = identity.accounts.map((a) => ({ id: a.id, hash: digestText(a.id) }));
  const count = accounts.length;
  const reach = (hash: string) => accounts.find((a) => a.hash === hash);
  const registryLabel = (hash: string) => registry.accounts.find((r) => r.hash === hash && isLabel(r.label))?.label;
  const target = (a: { id: string; hash: string }, confirmed: boolean): AccountTarget => ({
    label: (confirmed ? label : null) ?? registryLabel(a.hash) ?? UNLABELED,
    accountId: a.id,
    profile,
  });
  const confirm = (template: string) =>
    userAction(
      "confirm_account",
      template,
      { count, ...(label === null ? {} : { label }) },
      withProfileHint("the cf sign-in reaches the project's account and flareplan.yaml and the Wrangler config agree on it", profile),
    );
  const mapped = label === null ? undefined : registry.accounts.find((r) => r.label === label)?.hash;

  const configHash = config?.environments[0]?.account_id_hash ?? null;
  if (configHash !== null) {
    const hit = reach(configHash);
    if (!hit) return confirm("config_account_not_accessible");
    if (mapped !== undefined && mapped !== configHash) return confirm("account_mapping_conflict");
    return target(hit, true);
  }
  if (mapped !== undefined) {
    const hit = reach(mapped);
    return hit ? target(hit, true) : confirm("mapped_account_not_accessible");
  }
  if (count === 1) return target(accounts[0]!, false);
  if (count === 0) return confirm("no_accessible_account");
  // Registry labels of reachable accounts come first: naming one as the default environment's account resolves it.
  const labels = [...new Set(registry.accounts.filter((r) => isLabel(r.label) && reach(r.hash)).map((r) => r.label))].sort();
  const remedies = "the Wrangler config sets account_id (this also confirms the label), or flareplan.yaml names a cf_profile that reaches only one account";
  return userAction(
    "ask_user",
    "account_ambiguous",
    { count, ...(labels.length > 0 ? { labels: labels.join(", ") } : {}) },
    withProfileHint(labels.length > 0 ? `${remedies}, or names one of the offered labels (registry.json maps them) as the default environment's account` : remedies, profile),
    [...labels, ...REMEDIES],
  );
}
