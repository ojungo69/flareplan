import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureTransport } from "../../../src/collect/account/fixture.ts";
import {
  type AccountTarget,
  configAccountUnmapped,
  configAccountUnreadable,
  confirmAccountLabel,
  labelAction,
  resolveAccountTarget,
  targetLabel,
  unconfirmedLabelAction,
} from "../../../src/collect/account/identity.ts";
import type { Identity } from "../../../src/collect/account/transport.ts";
import { COMMANDS } from "../../../src/commands/index.ts";
import { digestText } from "../../../src/core/canonical.ts";
import type { Action } from "../../../src/core/schema/actions.ts";
import { type EnvConfig, ProjectConfig } from "../../../src/core/schema/config.ts";
import type { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import type { Registry } from "../../../src/core/schema/user.ts";

const A = "00000000000000000000000000000001"; // the canary planted as account_id in fixtures/workers
const B = "0000000000000000000000000000a002";
const two: Identity = { authenticated: true, accounts: [{ id: A }, { id: B }] };
const one: Identity = { authenticated: true, accounts: [{ id: A }] };
const noRegistry: Registry = { version: 1, projects: [], accounts: [] };
const registry = (accounts: Registry["accounts"]): Registry => ({ ...noRegistry, accounts });
const bare: ProjectSettings = { project: "booking-app" };
const mapped: ProjectSettings = { project: "booking-app", environments: { default: { account: "main", deployed: true } }, accounts: { main: { cf_profile: "default" } } };

const fixtureConfig = ProjectConfig.parse(JSON.parse(readFileSync(new URL("../../../fixtures/schema/ProjectConfig.json", import.meta.url), "utf8")));
const configWith = (accountId: string | null): ProjectConfig => ({
  ...fixtureConfig,
  environments: fixtureConfig.environments.map((e, i) => (i === 0 ? { ...e, account_id_hash: accountId === null ? null : digestText(accountId) } : e)),
});

const isAction = (v: unknown): v is Action => typeof v === "object" && v !== null && "kind" in v;

/**
 * Asserts an Action that names no raw account ID and no account name, runs a registered verb, and blocks the
 * account snapshot, so the envelope reads blocked_on_human.
 */
function action(v: unknown): Action {
  expect(isAction(v)).toBe(true);
  const a = v as Action;
  const text = JSON.stringify(a);
  for (const raw of [A, B, "example-account"]) expect(text).not.toContain(raw);
  expect(Object.keys(COMMANDS)).toContain(a.do.argv[1]);
  // The scope token of the account snapshot (plan, wave-2 pinned decisions), not a record ID.
  expect(a).toMatchObject({ actor: "user", blocking: ["account"] });
  return a;
}

const CONFIRM_MAIN = ["flareplan", "inspect", "--account", "--confirm-label", "main"];
const RETRY = ["flareplan", "inspect", "--account"];
/** A top level that is not a literal: the reader empties it and lists the non-literal path. */
const dynamicTop = (path: string): ProjectConfig => ({ ...configWith(null), dynamic: [{ path, line: 2 }], environments: [{ ...configWith(null).environments[0]!, unresolved: [{ key: "*", reason: "not a literal" }] }] });
/** cf's accountId as a literal in cloudflare.config.ts: the reader leaves it unhashed in unknown_keys. */
const literalAccountId: ProjectConfig = { ...configWith(null), format: "cloudflare-config-ts", file: "cloudflare.config.ts", unknown_keys: [{ path: "accountId", line: 3 }] };
const noProfile: ProjectSettings = { ...mapped, accounts: {} };
/** Two environments on two labels and no default one: inspect cannot tell which account to read. */
const perEnv: ProjectSettings = {
  project: "booking-app",
  environments: { staging: { account: "main", deployed: true }, production: { account: "prod", deployed: true, production: true } },
  accounts: { main: { cf_profile: "default" }, prod: { cf_profile: "prod" } },
};

describe("resolveAccountTarget", () => {
  it("two accounts and no mapping: asks the user with a count only, never IDs or names", async () => {
    const identity = await fixtureTransport(fileURLToPath(new URL("../../../fixtures/account/two-accounts", import.meta.url))).whoami();
    expect(identity).toMatchObject(two);
    const a = action(resolveAccountTarget(bare, configWith(null), identity, noRegistry));
    expect(a).toMatchObject({ kind: "ask_user", actor: "user", why: { params: { count: 2 } } });
    // Options stand for values of an argv placeholder (spec §13.2); the remedies are in done_when.
    expect(a.options).toBeUndefined();
  });

  it("two accounts with a settings label but no registry hash: names remedies that work, not the mapping it already has", () => {
    const a = action(resolveAccountTarget(mapped, configWith(null), two, noRegistry));
    expect(a).toMatchObject({ kind: "ask_user", why: { template: "account_ambiguous", params: { count: 2 } } });
    expect(a.done_when).toMatch(/^the Wrangler config sets account_id/);
    // The settings label can be confirmed once a cf_profile reaches only that account.
    expect(a.done_when).toMatch(/--confirm-label main/);
    expect(a.done_when).not.toContain("maps the default environment");
  });

  it("two accounts: offers the registry labels of the accessible accounts first", () => {
    const reg = registry([
      { label: "main", hash: digestText(A) },
      { label: "elsewhere", hash: digestText("0000000000000000000000000000ffff") },
    ]);
    const a = action(resolveAccountTarget(bare, null, two, reg));
    expect(a).toMatchObject({ kind: "ask_user", why: { params: { count: 2, labels: "main" } } });
    // Naming an offered label works because registry.json already maps it; done_when says so.
    expect(a.done_when).toMatch(/offered labels/);
    expect(action(resolveAccountTarget(bare, null, two, noRegistry)).done_when).not.toMatch(/offered labels/);
  });

  it("several labels and no default environment: asks before any account is read, with the labels only", () => {
    // Without a default label, the only reachable account would have been listed and saved as the project's (§8.2, §14).
    for (const config of [configWith(null), configWith(A)]) {
      const a = action(resolveAccountTarget(perEnv, config, one, noRegistry));
      expect(a).toMatchObject({ kind: "confirm_account", why: { template: "account_per_environment_ambiguous", params: { count: 2, labels: "main, prod" } } });
      expect(a.do.argv).toEqual(["flareplan", "inspect", "--account"]);
    }
    expect(labelAction(perEnv)).toEqual(action(resolveAccountTarget(perEnv, null, two, noRegistry)));
    // An unconfirmed snapshot cannot pass for any of them either.
    expect(action(unconfirmedLabelAction(perEnv, "unlabeled")).why.template).toBe("account_per_environment_ambiguous");
    // One label for every environment, or a default one, settles it.
    const oneLabel: ProjectSettings = { ...perEnv, environments: { staging: { account: "main", deployed: true }, production: { account: "main", deployed: true } } };
    expect(labelAction(oneLabel)).toBeNull();
    expect(labelAction({ ...perEnv, environments: { ...perEnv.environments, default: { account: "main", deployed: true } } })).toBeNull();
    expect(labelAction(bare)).toBeNull();
  });

  it("with no environment naming a label, reads the labels under accounts", () => {
    // The review's major: two accounts labels and no environments ran cf without --profile and saved the only account.
    const accountsOnly: ProjectSettings = { project: "booking-app", accounts: perEnv.accounts };
    const a = action(labelAction(accountsOnly));
    expect(a).toMatchObject({ kind: "confirm_account", why: { template: "account_label_ambiguous", params: { count: 2, labels: "main, prod" } }, do: { argv: RETRY } });
    expect(resolveAccountTarget(accountsOnly, configWith(A), one, noRegistry)).toEqual(a);
    expect(unconfirmedLabelAction(accountsOnly, "unlabeled")).toEqual(a);
    // One label is the target, with its cf_profile; the only account still needs a person to confirm it.
    const oneAccount: ProjectSettings = { project: "booking-app", accounts: { main: { cf_profile: "default" } } };
    expect(targetLabel(oneAccount)).toBe("main");
    expect(labelAction(oneAccount)).toBeNull();
    expect(resolveAccountTarget(oneAccount, configWith(null), one, noRegistry)).toEqual({ label: "unlabeled", accountId: A, profile: "default" });
    expect(action(unconfirmedLabelAction(oneAccount, "unlabeled"))).toMatchObject({ why: { template: "account_label_unconfirmed", params: { expected: "main" } }, do: { argv: CONFIRM_MAIN } });
    expect(resolveAccountTarget(oneAccount, configWith(A), two, noRegistry)).toEqual({ label: "main", accountId: A, profile: "default" });
    // A label an environment names wins over the other keys of accounts.
    expect(targetLabel({ ...accountsOnly, environments: { staging: { account: "prod", deployed: true } } })).toBe("prod");
  });

  it("keeps labels that are not keys out of the ambiguous-label params", () => {
    const odd: ProjectSettings = { ...perEnv, environments: { staging: { account: "main", deployed: true }, production: { account: "Prod Account‮", deployed: true } } };
    const a = action(labelAction(odd));
    expect(a.why.params).toEqual({ count: 2, labels: "main" });
    expect(JSON.stringify(a)).not.toContain("Prod Account");
  });

  it("a config whose account_id is not a literal is never resolved to the only account", () => {
    // spec §8.1: a non-literal value is unknown. Wrangler's account_id or cf's accountId (cloudflare.config.ts).
    for (const config of [dynamicTop("account_id"), dynamicTop("accountId"), dynamicTop("")]) {
      expect(configAccountUnmapped(config, config.environments[0]!)).toBe(false);
      const a = action(resolveAccountTarget(mapped, config, one, noRegistry));
      expect(a).toMatchObject({ kind: "confirm_account", why: { template: "config_account_unreadable", params: { label: "main" } } });
      expect(a.do.argv).toEqual(CONFIRM_MAIN);
      expect(action(resolveAccountTarget(bare, config, one, noRegistry)).do.argv).toEqual(["flareplan", "inspect", "--account"]);
      // A label a person confirmed in registry.json resolves it (spec §8.2: the mapping comes first).
      expect(resolveAccountTarget(mapped, config, two, registry([{ label: "main", hash: digestText(B) }]))).toEqual({ label: "main", accountId: B, profile: "default" });
    }
    // A non-literal part elsewhere in the config leaves the account alone.
    const otherDynamic: ProjectConfig = { ...configWith(null), dynamic: [{ path: "kv_namespaces[0].id", line: 4 }] };
    expect(resolveAccountTarget(mapped, otherDynamic, one, noRegistry)).toMatchObject({ label: "unlabeled", accountId: A });
  });

  it("a literal accountId the config reader leaves unhashed is never matched by a mapping, a confirmed label or the only account", () => {
    // cf's documented account field (cloudflare.config.ts) names an account FlarePlan cannot compare yet (spec §0, §14).
    expect(configAccountUnmapped(literalAccountId, literalAccountId.environments[0]!)).toBe(true);
    expect(configAccountUnreadable(literalAccountId, literalAccountId.environments[0]!)).toBe(false);
    const unmapped = { kind: "confirm_account", actor: "user", why: { template: "config_account_unmapped" }, do: { argv: ["flareplan", "inspect", "--account"] } };
    expect(action(resolveAccountTarget(mapped, literalAccountId, one, noRegistry))).toMatchObject({ ...unmapped, why: { params: { label: "main" } } });
    expect(action(resolveAccountTarget(bare, literalAccountId, one, noRegistry))).toMatchObject({ ...unmapped, why: { params: {} } });
    // Neither a label a person confirmed earlier nor a sign-in to fix first can stand for it.
    expect(action(resolveAccountTarget(mapped, literalAccountId, two, registry([{ label: "main", hash: digestText(A) }])))).toMatchObject(unmapped);
    expect(action(resolveAccountTarget(mapped, literalAccountId, { authenticated: false, accounts: [], reason: "not_signed_in" }, noRegistry))).toMatchObject(unmapped);
    // Its done_when states a condition, not a config edit to make.
    expect(action(resolveAccountTarget(mapped, literalAccountId, one, noRegistry)).done_when).toMatch(/accountId/);
    // A named environment inherits it (the reader lists it as unresolved there), or states its own.
    const inherited: EnvConfig = { ...literalAccountId.environments[0]!, name: "staging", unresolved: [{ key: "accountId", reason: "key is not in the inheritance table" }] };
    expect(configAccountUnmapped(literalAccountId, inherited)).toBe(true);
    const ownOnly: ProjectConfig = { ...configWith(null), unknown_keys: [{ path: "env.staging.accountId", line: 5 }] };
    expect(configAccountUnmapped(ownOnly, { ...ownOnly.environments[0]!, name: "staging" })).toBe(true);
    expect(configAccountUnmapped(ownOnly, ownOnly.environments[0]!)).toBe(false);
    expect(resolveAccountTarget(mapped, ownOnly, one, noRegistry)).toMatchObject({ label: "unlabeled", accountId: A });
  });

  it("an accountId the config reader maps to a hash is read like account_id", () => {
    // Should the config reader map cf's accountId, the key may still sit in unknown_keys beside the hash it gave.
    const mappedAccountId: ProjectConfig = { ...configWith(A), unknown_keys: [{ path: "accountId", line: 3 }] };
    expect(configAccountUnreadable(mappedAccountId, mappedAccountId.environments[0]!)).toBe(false);
    expect(configAccountUnmapped(mappedAccountId, mappedAccountId.environments[0]!)).toBe(false);
    expect(resolveAccountTarget(mapped, mappedAccountId, two, noRegistry)).toEqual({ label: "main", accountId: A, profile: "default" });
    expect(confirmAccountLabel(mapped, { ...configWith(B), unknown_keys: [{ path: "accountId", line: 3 }] }, "main", one, noRegistry)).toMatchObject({ why: { template: "account_mapping_conflict" } });
  });

  it("the config's account_id wins over the only-account rule and labels the target from the settings", () => {
    expect(resolveAccountTarget(mapped, configWith(A), two, noRegistry)).toEqual({ label: "main", accountId: A, profile: "default" });
    expect(resolveAccountTarget(bare, configWith(B), two, registry([{ label: "second", hash: digestText(B) }]))).toEqual({ label: "second", accountId: B, profile: null });
  });

  it("a config account the sign-in cannot reach is never replaced by another account", () => {
    const a = action(resolveAccountTarget(mapped, configWith("0000000000000000000000000000ffff"), one, noRegistry));
    expect(a).toMatchObject({ kind: "confirm_account", actor: "user", why: { template: "config_account_not_accessible" } });
  });

  it("a config account that the registry maps to another label's account is a conflict", () => {
    const a = action(resolveAccountTarget(mapped, configWith(A), two, registry([{ label: "main", hash: digestText(B) }])));
    expect(a).toMatchObject({ kind: "confirm_account", why: { template: "account_mapping_conflict" } });
    // Only a person re-confirming the label (or a corrected config) can change registry.json.
    expect(a.do.argv).toEqual(CONFIRM_MAIN);
  });

  it("without account_id, the settings label maps to an account through the registry", () => {
    expect(resolveAccountTarget(mapped, configWith(null), two, registry([{ label: "main", hash: digestText(B) }]))).toEqual({ label: "main", accountId: B, profile: "default" });
    const a = action(resolveAccountTarget(mapped, null, one, registry([{ label: "main", hash: digestText(B) }])));
    expect(a).toMatchObject({ kind: "confirm_account", why: { template: "mapped_account_not_accessible" } });
    expect(a.do.argv).toEqual(CONFIRM_MAIN);
  });

  it("without account_id or a mapping, the only account is the target, but never under the settings label", () => {
    // A login to the wrong single account (a personal one, say) must not be read as `main` (spec §8.2, §14).
    // cf_profile does not confirm it either: `default` is simply whatever `cf auth login` signed in to.
    expect(resolveAccountTarget(mapped, null, one, noRegistry)).toEqual({ label: "unlabeled", accountId: A, profile: "default" });
    expect(resolveAccountTarget(noProfile, configWith(null), { authenticated: true, accounts: [{ id: B }] }, noRegistry)).toEqual({
      label: "unlabeled",
      accountId: B,
      profile: null,
    });
    expect(resolveAccountTarget(bare, null, one, noRegistry)).toEqual({ label: "unlabeled", accountId: A, profile: null });
    // The registry's own label for the account is kept, so a check sees that it differs from `main`.
    expect(resolveAccountTarget(mapped, null, one, registry([{ label: "personal", hash: digestText(A) }]))).toEqual({ label: "personal", accountId: A, profile: "default" });
  });

  it("an unconfirmed target label gets a confirm_account action naming the settings label", () => {
    const labelOf = (settings: ProjectSettings, config: ProjectConfig | null) => (resolveAccountTarget(settings, config, one, noRegistry) as AccountTarget).label;
    const a = action(unconfirmedLabelAction(mapped, labelOf(mapped, null)));
    expect(a).toMatchObject({ kind: "confirm_account", why: { template: "account_label_unconfirmed", params: { label: "unlabeled", expected: "main" } } });
    expect(a.done_when).toMatch(/account_id/);
    // The registry's only writer: a person confirms the label in a terminal (plan, wave-2 pinned decisions).
    expect(a.do.argv).toEqual(CONFIRM_MAIN);
    expect(a.done_when).toMatch(/registry\.json/);
    expect(unconfirmedLabelAction(mapped, labelOf(mapped, configWith(A)))).toBeNull();
    // Settings that name no label claim no account: nothing to confirm, and inspect does not block.
    expect(unconfirmedLabelAction(bare, labelOf(bare, null))).toBeNull();
  });

  it("refuses a settings label spelled like the unconfirmed label, which would pass for a confirmed one", () => {
    const reserved: ProjectSettings = { ...mapped, environments: { default: { account: "unlabeled", deployed: true } } };
    expect(action(resolveAccountTarget(reserved, null, one, noRegistry))).toMatchObject({ kind: "confirm_account", why: { template: "account_label_reserved" } });
    expect(action(resolveAccountTarget(reserved, configWith(A), one, noRegistry))).toMatchObject({ why: { template: "account_label_reserved" } });
  });

  it("refuses an account label that is not a key, without echoing it into the action", () => {
    for (const bad of ["Main", "main account", "main\u202e", "x".repeat(61)]) {
      const settings: ProjectSettings = { ...mapped, environments: { default: { account: bad, deployed: true } } };
      for (const a of [resolveAccountTarget(settings, configWith(A), one, noRegistry), unconfirmedLabelAction(settings, "unlabeled")]) {
        expect(action(a)).toMatchObject({ kind: "confirm_account", why: { template: "account_label_invalid", params: {} } });
        expect(JSON.stringify(a)).not.toContain(bad);
      }
    }
    // A registry label that is not a key is neither offered nor given to a snapshot.
    const reg = registry([{ label: "Bad Label\u202e", hash: digestText(A) }]);
    expect(action(resolveAccountTarget(bare, null, two, reg)).why.params).toEqual({ count: 2 });
    expect(resolveAccountTarget(bare, null, one, reg)).toEqual({ label: "unlabeled", accountId: A, profile: null });
  });

  it("without a cf_profile, says that cf runs outside the repository and ignores a profile bound to it", () => {
    // The user's own `cf auth whoami` in the repository may use a `cf auth activate` binding that FlarePlan's cf cannot see.
    const signedOut: Identity = { authenticated: false, accounts: [], reason: "not_signed_in" };
    const hint = /cf auth activate.*cf_profile/;
    expect(action(resolveAccountTarget(noProfile, configWith(A), signedOut, noRegistry)).done_when).toMatch(hint);
    expect(action(resolveAccountTarget(noProfile, configWith("0000000000000000000000000000ffff"), one, noRegistry)).done_when).toMatch(hint);
    expect(action(resolveAccountTarget(bare, null, two, noRegistry)).done_when).toMatch(hint);
    expect(action(unconfirmedLabelAction(noProfile, "unlabeled")).done_when).toMatch(hint);
    // A named profile is passed with --profile, so the hint would only mislead.
    expect(action(resolveAccountTarget(mapped, configWith(A), signedOut, noRegistry)).done_when).not.toMatch(/cf auth activate/);
    expect(action(unconfirmedLabelAction(mapped, "unlabeled")).done_when).not.toMatch(/cf auth activate/);
  });

  it("offers --confirm-label only for a label that flareplan.yaml gives a cf_profile, which is all it takes", () => {
    // inspect refuses --confirm-label for any other label (checkConfirmable), so the argv would only fail.
    const offered = [
      unconfirmedLabelAction(noProfile, "unlabeled"),
      resolveAccountTarget(noProfile, configWith(A), two, registry([{ label: "main", hash: digestText(B) }])),
      resolveAccountTarget(noProfile, null, one, registry([{ label: "main", hash: digestText(B) }])),
      resolveAccountTarget(noProfile, dynamicTop("account_id"), one, noRegistry),
    ].map(action);
    expect(offered.map((a) => a.why.template)).toEqual(["account_label_unconfirmed", "account_mapping_conflict", "mapped_account_not_accessible", "config_account_unreadable"]);
    for (const a of offered) {
      expect(a.do.argv).toEqual(RETRY);
      expect(a.done_when).toMatch(/accounts\.<label>\.cf_profile/);
    }
    // With a cf_profile the same actions offer it, and say that registry.json labels serve every project on this machine.
    for (const a of [unconfirmedLabelAction(mapped, "unlabeled"), resolveAccountTarget(mapped, dynamicTop("account_id"), one, noRegistry)].map(action)) {
      expect(a.do.argv).toEqual(CONFIRM_MAIN);
      expect(a.done_when).toMatch(/every project on this machine/);
    }
  });

  it("an unconfirmed sign-in is a user action; FlarePlan never runs an auth command itself", () => {
    const a = action(resolveAccountTarget(mapped, configWith(A), { authenticated: false, accounts: [], reason: "not_signed_in" }, noRegistry));
    expect(a).toMatchObject({ kind: "grant_permission", actor: "user", why: { template: "cf_sign_in_unconfirmed", params: { reason: "not_signed_in", profile: "default" } } });
    expect(a.do.argv).toEqual(["flareplan", "inspect", "--account"]);
  });

  it("a sign-in with no accounts asks the user to confirm the account", () => {
    expect(action(resolveAccountTarget(bare, null, { authenticated: true, accounts: [] }, noRegistry))).toMatchObject({ kind: "confirm_account", why: { params: { count: 0 } } });
  });

  it("whoami output FlarePlan cannot read is cf drift, not a sign-in to repeat", () => {
    const a = action(resolveAccountTarget(mapped, configWith(A), { authenticated: false, accounts: [], reason: "unexpected_output" }, noRegistry));
    expect(a).toMatchObject({ kind: "ask_user", why: { template: "cf_whoami_unrecognized", params: { reason: "unexpected_output", profile: "default" } } });
    expect(a.done_when).not.toMatch(/sign in/);
  });
});

describe("confirmAccountLabel (inspect --account --confirm-label, human-only)", () => {
  const confirm = (identity: Identity, reg: Registry = noRegistry, config: ProjectConfig | null = configWith(null), settings: ProjectSettings = mapped) =>
    confirmAccountLabel(settings, config, "main", identity, reg);

  it("maps the label to the single account its cf_profile reaches, by hash only", () => {
    const reg = registry([{ label: "prod", hash: digestText(B) }]);
    const projects = [{ repo: "/repo", project: "booking-app", account_label: "main" }];
    const out = confirm(one, { ...reg, projects });
    expect(out).toEqual({ version: 1, projects, accounts: [{ label: "prod", hash: digestText(B) }, { label: "main", hash: digestText(A) }] });
    expect(JSON.stringify(out)).not.toContain(A);
    // The input registry is left as it was: loadRegistry hands out one shared empty registry.
    expect(reg.accounts).toHaveLength(1);
  });

  it("replaces the label's earlier mapping, leaving other labels alone", () => {
    const out = confirm(one, registry([{ label: "main", hash: digestText(B) }, { label: "other", hash: digestText(A) }]));
    expect(out).toMatchObject({ accounts: [{ label: "other", hash: digestText(A) }, { label: "main", hash: digestText(A) }] });
  });

  it("refuses unless exactly one account is reachable, and writes nothing", () => {
    expect(action(confirm(two))).toMatchObject({ kind: "confirm_account", why: { template: "confirm_label_not_single", params: { label: "main", count: 2 } }, do: { argv: CONFIRM_MAIN } });
    expect(action(confirm({ authenticated: true, accounts: [] }))).toMatchObject({ why: { params: { count: 0 } } });
    expect(action(confirm({ authenticated: false, accounts: [], reason: "not_signed_in" }))).toMatchObject({ kind: "grant_permission", why: { template: "cf_sign_in_unconfirmed" } });
  });

  it("refuses an account that the Wrangler config's account_id for the label's environment contradicts", () => {
    expect(action(confirm(one, noRegistry, configWith(B)))).toMatchObject({ why: { template: "account_mapping_conflict", params: { label: "main" } } });
    expect(confirm(one, noRegistry, configWith(A))).toMatchObject({ accounts: [{ label: "main", hash: digestText(A) }] });
    // The config's account for another label's environment says nothing about this one.
    const [top, staging] = configWith(B).environments;
    const prodElsewhere: ProjectConfig = { ...configWith(B), environments: [top!, { ...staging!, account_id_hash: null }, { ...staging!, name: "production" }] };
    expect(confirm(one, noRegistry, prodElsewhere, perEnv)).toMatchObject({ accounts: [{ label: "main", hash: digestText(A) }] });
    // An environment whose own account the config does not state as a literal is what confirming is for.
    const unreadable: ProjectConfig = { ...configWith(B), environments: [{ ...top!, unresolved: [{ key: "*", reason: "not a literal" }] }] };
    expect(confirm(one, noRegistry, unreadable)).toMatchObject({ accounts: [{ label: "main", hash: digestText(A) }] });
  });

  it("refuses while the config states an accountId it cannot compare, for any label, before any sign-in check", () => {
    // Probe p4 of the review: the label's cf_profile reached another account than cloudflare.config.ts names (§0, §14).
    const unmapped = { kind: "confirm_account", why: { template: "config_account_unmapped", params: { label: "main" } }, do: { argv: RETRY } };
    expect(action(confirm(one, registry([{ label: "main", hash: digestText(B) }]), literalAccountId))).toMatchObject(unmapped);
    expect(action(confirm({ authenticated: false, accounts: [], reason: "not_signed_in" }, noRegistry, literalAccountId))).toMatchObject(unmapped);
    // cf applies the top level's accountId to every command, so labels of named environments the config lacks too.
    expect(action(confirm(one, noRegistry, { ...literalAccountId, environments: [literalAccountId.environments[0]!] }, perEnv))).toMatchObject(unmapped);
  });
});
