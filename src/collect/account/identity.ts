import { makeAction } from "../../core/actions.ts";
import { digestText } from "../../core/canonical.ts";
import type { Action } from "../../core/schema/actions.ts";
import { Key } from "../../core/schema/common.ts";
import type { EnvConfig, ProjectConfig } from "../../core/schema/config.ts";
import type { ProjectSettings } from "../../core/schema/inputs.ts";
import type { Registry } from "../../core/schema/user.ts";
import type { Identity } from "./transport.ts";

/** The raw ID stays in memory for cf's environment; snapshots keep only `label` and digestText(accountId). */
export type AccountTarget = { label: string; accountId: string; profile: string | null };

/** The label of an account that neither flareplan.yaml nor registry.json names. */
export const UNLABELED = "unlabeled";

// Labels reach Action params and the inspect summary, so only key-shaped ones are used (spec §13.2).
const isLabel = (s: string) => Key.safeParse(s).success;

/** The labels flareplan.yaml names for accounts: its environments' ones, else (no environment names one) the keys of accounts. */
function namedLabels(settings: ProjectSettings): { labels: string[]; perEnvironment: boolean } {
  const labels = [...new Set(Object.values(settings.environments ?? {}).map((e) => e.account))];
  return labels.length > 0 ? { labels, perEnvironment: true } : { labels: Object.keys(settings.accounts ?? {}), perEnvironment: false };
}

/** The account label inspect targets: the default environment's, else the only label flareplan.yaml names. */
export function targetLabel(settings: ProjectSettings): string | null {
  const envs = settings.environments ?? {};
  if (envs.default) return envs.default.account;
  const { labels } = namedLabels(settings);
  return labels.length === 1 ? labels[0]! : null;
}

export function profileOf(settings: ProjectSettings, label: string | null): string | null {
  return label === null ? null : (settings.accounts?.[label]?.cf_profile ?? null);
}

/** Labels a person may confirm: key-shaped ones that flareplan.yaml gives a cf_profile (the account is the one it reaches). */
export function confirmableLabels(settings: ProjectSettings): string[] {
  return Object.keys(settings.accounts ?? {}).filter((l) => isLabel(l) && l !== UNLABELED).sort();
}

// The config keys that name an account: Wrangler's account_id, and cf's accountId in cloudflare.config.ts.
const ACCOUNT_KEYS = ["account_id", "accountId"];

/**
 * Whether the config leaves an environment's account unknown (spec §8.1): a non-literal value, or a spread that
 * empties the environment (a hash may still be present then, from an account_id written after the spread; the top
 * level's is not copied into it, as the spread may override it). A person may say which account it is (the label mapping).
 */
export function configAccountUnreadable(config: ProjectConfig, env: EnvConfig): boolean {
  const at = config.environments[0] === env && env.name === "default" ? "" : `env.${env.name}`;
  const paths = new Set([at, ...ACCOUNT_KEYS.map((k) => (at === "" ? k : `${at}.${k}`))]);
  return env.unresolved.some((u) => u.key === "*" || u.key === "account_id") || config.dynamic.some((d) => paths.has(d.path));
}

/**
 * Whether the config states the environment's account as a literal accountId (cf's key in cloudflare.config.ts)
 * while no hash was read: the config reader does not map it, so it lands in unknown_keys (and, inherited by a named
 * environment, in that environment's unresolved). The account is stated, yet FlarePlan cannot compare it with any
 * other, so neither a label mapping nor the only reachable account may stand for it (spec §0, §14).
 */
export function configAccountUnmapped(config: ProjectConfig, env: EnvConfig): boolean {
  if (env.account_id_hash !== null || configAccountUnreadable(config, env)) return false;
  const path = config.environments[0] === env && env.name === "default" ? "accountId" : `env.${env.name}.accountId`;
  return config.unknown_keys.some((k) => k.path === path) || env.unresolved.some((u) => u.key === "accountId");
}

const RETRY = ["inspect", "--account"];
/**
 * The human-only command that writes a label's hash to registry.json (plan, wave-2 pinned decisions). It takes only
 * a label that flareplan.yaml gives a cf_profile (inspect's checkConfirmable), so other labels get the plain retry.
 */
const confirmArgv = (label: string, profile: string | null) => (profile === null ? RETRY : [...RETRY, "--confirm-label", label]);
const confirmHow = (label: string) =>
  `a person confirms in a terminal that ${label} is the single account its cf_profile reaches (flareplan inspect --account --confirm-label ${label} records it in registry.json, whose labels every project on this machine shares)`;
// The scope token of the account snapshot: each of these user actions leaves it untaken or unusable until the user acts.
const BLOCKING = ["account"];

// Params hold labels, counts and reason codes only: never an account ID, name or email (spec §8.2, §14).
const userAction = (kind: "ask_user" | "confirm_account" | "grant_permission", template: string, params: Action["why"]["params"], doneWhen: string, argv: string[] = RETRY) =>
  makeAction(`inspect:account:${template}`, { kind, actor: "user", blocking: BLOCKING, template, params, argv, doneWhen });

const invalidLabel = () =>
  userAction("confirm_account", "account_label_invalid", {}, "flareplan.yaml names the account inspect reads with a key: lowercase letters and digits joined by single hyphens, at most 60 characters");

/** The config states an account FlarePlan cannot compare: no sign-in, mapping or confirmation can settle it. */
const unmappedAction = (label: string | null) =>
  userAction(
    "confirm_account",
    "config_account_unmapped",
    label === null ? {} : { label },
    "inspect --account runs on a FlarePlan version that reads the accountId of cloudflare.config.ts as an account it can compare (this one leaves it unread), so the account stays unknown until then",
  );

// cf runs in an empty directory outside the repository with a minimal environment (cf.ts). Without --profile it
// uses its default profile or one bound to a parent of that directory (such as the home directory), never a
// `cf auth activate` binding on the repository, which the user's own cf may use there.
const withProfileHint = (doneWhen: string, profile: string | null) =>
  profile === null ? `${doneWhen}; FlarePlan runs cf outside the repository, so a profile bound to it with cf auth activate is not used: name the profile as accounts.<label>.cf_profile in flareplan.yaml` : doneWhen;

/** cf could not confirm a sign-in. Output in a shape FlarePlan does not read is cf drift: signing in again would not change it. */
function signInAction(identity: Identity, profile: string | null, argv: string[]): Action {
  const params = { reason: identity.reason ?? "not_signed_in", ...(profile === null ? {} : { profile }) };
  if (identity.reason === "unexpected_output") {
    return userAction("ask_user", "cf_whoami_unrecognized", params, "cf auth whoami prints its result in a shape FlarePlan reads (a cf version FlarePlan supports)", argv);
  }
  return userAction(
    "grant_permission",
    "cf_sign_in_unconfirmed",
    params,
    withProfileHint("cf auth whoami reports a valid sign-in (run it in a terminal; sign in with cf auth login if needed)", profile),
    argv,
  );
}

/**
 * What flareplan.yaml must settle before cf runs at all; null when it names one usable label for the default
 * environment, or none. Several labels (of environments, or else under accounts) and no default environment name no
 * account to read: the only account the sign-in reaches would otherwise be listed under no label, without any
 * label's cf_profile, and saved as the project's (spec §8.2, §14).
 */
export function labelAction(settings: ProjectSettings): Action | null {
  const label = targetLabel(settings);
  if (label === null) {
    const { labels, perEnvironment } = namedLabels(settings);
    if (labels.length < 2) return null;
    const keys = labels.filter(isLabel).sort();
    return userAction(
      "confirm_account",
      perEnvironment ? "account_per_environment_ambiguous" : "account_label_ambiguous",
      { count: labels.length, ...(keys.length > 0 ? { labels: keys.join(", ") } : {}) },
      "flareplan.yaml names the default environment's account (environments.default.account); inspect reads that one account, and check reports the environments on other accounts as unknown",
    );
  }
  if (!isLabel(label)) return invalidLabel();
  // An unconfirmed account carries this label, so a settings label spelled the same would pass for confirmed.
  if (label === UNLABELED) return userAction("confirm_account", "account_label_reserved", { label }, `flareplan.yaml labels accounts with a name other than "${UNLABELED}"`);
  return null;
}

/**
 * A confirm_account Action when a snapshot's label is not the one inspect targets (targetLabel):
 * the snapshot cannot stand for that account, so inspect does not save it and account checks stay unknown until
 * the user confirms the account. Settings that name no label claim no account, so there is nothing to confirm.
 */
export function unconfirmedLabelAction(settings: ProjectSettings, label: string): Action | null {
  const blocked = labelAction(settings);
  if (blocked) return blocked;
  const expected = targetLabel(settings);
  if (expected === null || label === expected) return null;
  return userAction(
    "confirm_account",
    "account_label_unconfirmed",
    { label, expected },
    withProfileHint(`${confirmHow(expected)}, or the Wrangler config's account_id names that account`, profileOf(settings, expected)),
    confirmArgv(expected, profileOf(settings, expected)),
  );
}

/**
 * Picks the account to read (spec §8.2): the Wrangler config's account_id wins; else the settings label mapped
 * through registry.json; else, when the config states no account at all, the only account the sign-in reaches;
 * else the user chooses. An account the config or the mapping names but the sign-in cannot reach is never swapped
 * for another one, and the settings label is given only to an account one of those two names: the only account
 * could be any login's. An account the config states but FlarePlan cannot compare is never resolved at all.
 */
export function resolveAccountTarget(settings: ProjectSettings, config: ProjectConfig | null, identity: Identity, registry: Registry): AccountTarget | Action {
  const blocked = labelAction(settings);
  if (blocked) return blocked;
  const label = targetLabel(settings);
  const profile = profileOf(settings, label);
  if (config && configAccountUnmapped(config, config.environments[0]!)) return unmappedAction(label);
  if (!identity.authenticated) return signInAction(identity, profile, RETRY);
  const accounts = identity.accounts.map((a) => ({ id: a.id, hash: digestText(a.id) }));
  const count = accounts.length;
  const reach = (hash: string) => accounts.find((a) => a.hash === hash);
  const registryLabel = (hash: string) => registry.accounts.find((r) => r.hash === hash && isLabel(r.label))?.label;
  const target = (a: { id: string; hash: string }, confirmed: boolean): AccountTarget => ({
    label: (confirmed ? label : null) ?? registryLabel(a.hash) ?? UNLABELED,
    accountId: a.id,
    profile,
  });
  const agreeing = "the cf sign-in reaches the project's account and flareplan.yaml and the Wrangler config agree on it";
  const confirm = (template: string, doneWhen = agreeing, argv = RETRY) =>
    userAction("confirm_account", template, { count, ...(label === null ? {} : { label }) }, withProfileHint(doneWhen, profile), argv);
  const mapped = label === null ? undefined : registry.accounts.find((r) => r.label === label)?.hash;
  // Only a person re-confirming the label can correct registry.json (nothing else writes it).
  const reconfirm = (template: string, doneWhen: string) => (label === null ? confirm(template) : confirm(template, `${doneWhen}, or ${confirmHow(label)}`, confirmArgv(label, profile)));

  const configHash = config?.environments[0]?.account_id_hash ?? null;
  if (configHash !== null) {
    const hit = reach(configHash);
    if (!hit) return confirm("config_account_not_accessible");
    if (mapped !== undefined && mapped !== configHash) return reconfirm("account_mapping_conflict", "the Wrangler config's account_id is the account registry.json maps the label to");
    return target(hit, true);
  }
  if (mapped !== undefined) {
    const hit = reach(mapped);
    return hit ? target(hit, true) : reconfirm("mapped_account_not_accessible", "the cf sign-in reaches the account registry.json maps the label to");
  }
  // A non-literal account_id may name any account (spec §8.1: dynamic means unknown), so not the only one by default.
  if (config && configAccountUnreadable(config, config.environments[0]!)) {
    const literal = "the Wrangler config sets account_id as a literal";
    return label === null
      ? confirm("config_account_unreadable", `${literal}, or flareplan.yaml labels the default environment's account with a cf_profile and ${confirmHow("<label>")}`)
      : confirm("config_account_unreadable", `${confirmHow(label)}, or ${literal}`, confirmArgv(label, profile));
  }
  if (count === 1) return target(accounts[0]!, false);
  if (count === 0) return confirm("no_accessible_account");
  // Registry labels of reachable accounts come first: naming one as the default environment's account resolves it.
  const labels = [...new Set(registry.accounts.filter((r) => isLabel(r.label) && reach(r.hash)).map((r) => r.label))].sort();
  const single = label === null ? `flareplan.yaml labels the default environment's account with a cf_profile that reaches only that account and ${confirmHow("<label>")}` : `a cf_profile for ${label} reaches only that account and ${confirmHow(label)}`;
  const remedies = `the Wrangler config sets account_id (this also confirms the label), or ${single}`;
  return userAction(
    "ask_user",
    "account_ambiguous",
    { count, ...(labels.length > 0 ? { labels: labels.join(", ") } : {}) },
    withProfileHint(labels.length > 0 ? `${remedies}, or flareplan.yaml names one of the offered labels (registry.json maps them) as the default environment's account` : remedies, profile),
  );
}

/**
 * Records that `label` is the single account its cf_profile reaches (spec §6.6: labels in flareplan.yaml, hashes in
 * registry.json); returns the new registry, or the Action that stops it. Only `inspect --account --confirm-label`
 * calls this, after requireTty: the terminal check deters an agent from vouching for the account, but does not prove
 * that a person ran it (a pseudo-terminal passes). An account that the Wrangler
 * config's account_id for one of the label's environments contradicts is never recorded, nor any while the config
 * states an account FlarePlan cannot compare: nothing would show the two are the same.
 */
export function confirmAccountLabel(settings: ProjectSettings, config: ProjectConfig | null, label: string, identity: Identity, registry: Registry): Registry | Action {
  const profile = profileOf(settings, label);
  const argv = confirmArgv(label, profile);
  const envs = new Set(Object.entries(settings.environments ?? {}).flatMap(([name, e]) => (e.account === label ? [name] : [])));
  if (targetLabel(settings) === label) envs.add("default");
  // The top level's accountId is the one cf uses for every command, whichever environment the label is for.
  if (config?.environments.some((e) => (e.name === "default" || envs.has(e.name)) && configAccountUnmapped(config, e))) return unmappedAction(label);
  if (!identity.authenticated) return signInAction(identity, profile, argv);
  const [only, ...more] = identity.accounts;
  if (!only || more.length > 0) {
    return userAction("confirm_account", "confirm_label_not_single", { label, count: identity.accounts.length }, `the cf_profile flareplan.yaml names for ${label} reaches exactly one account`, argv);
  }
  const hash = digestText(only.id);
  const contradicted = config?.environments.some((e) => envs.has(e.name) && e.account_id_hash !== null && e.account_id_hash !== hash && !configAccountUnreadable(config, e));
  if (contradicted) {
    return userAction("confirm_account", "account_mapping_conflict", { label }, `the Wrangler config's account_id for ${label}'s environments is the account its cf_profile reaches`, argv);
  }
  // A new object: loadRegistry hands out one shared empty registry.
  return { ...registry, accounts: [...registry.accounts.filter((a) => a.label !== label), { label, hash }] };
}

/**
 * Environments that flareplan.yaml or the Wrangler config puts on another account than the snapshot's. One snapshot
 * stands for one account, so these were not inspected; check reports them as unknown.
 */
export function envsElsewhere(settings: ProjectSettings, config: ProjectConfig | null, account: { label: string; hash: string }): string[] {
  const names = new Set([...Object.keys(settings.environments ?? {}), ...(config?.environments.map((e) => e.name) ?? [])]);
  return [...names]
    .filter((name) => {
      const label = settings.environments?.[name]?.account;
      const hash = config?.environments.find((e) => e.name === name)?.account_id_hash ?? null;
      return (label !== undefined && label !== account.label) || (hash !== null && hash !== account.hash);
    })
    .sort();
}
