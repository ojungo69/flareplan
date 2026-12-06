import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureTransport } from "../../../src/collect/account/fixture.ts";
import { type AccountTarget, resolveAccountTarget, unconfirmedLabelAction } from "../../../src/collect/account/identity.ts";
import type { Identity } from "../../../src/collect/account/transport.ts";
import { COMMANDS } from "../../../src/commands/index.ts";
import { digestText } from "../../../src/core/canonical.ts";
import type { Action } from "../../../src/core/schema/actions.ts";
import { ProjectConfig } from "../../../src/core/schema/config.ts";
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
  expect(a).toMatchObject({ actor: "user", blocking: ["account-snapshot"] });
  return a;
}

const REMEDIES = ["wrangler-account-id", "single-account-cf-profile"];

describe("resolveAccountTarget", () => {
  it("two accounts and no mapping: asks the user with a count only, never IDs or names", async () => {
    const identity = await fixtureTransport(fileURLToPath(new URL("../../../fixtures/account/two-accounts", import.meta.url))).whoami();
    expect(identity).toMatchObject(two);
    const a = action(resolveAccountTarget(bare, configWith(null), identity, noRegistry));
    expect(a).toMatchObject({ kind: "ask_user", actor: "user", why: { params: { count: 2 } }, options: REMEDIES });
  });

  it("two accounts with a settings label but no registry hash: names remedies that work, not the mapping it already has", () => {
    const a = action(resolveAccountTarget(mapped, configWith(null), two, noRegistry));
    expect(a).toMatchObject({ kind: "ask_user", why: { template: "account_ambiguous", params: { count: 2 } }, options: REMEDIES });
    expect(a.done_when).toMatch(/^the Wrangler config sets account_id/);
    expect(a.done_when).not.toContain("maps the default environment");
  });

  it("two accounts: offers the registry labels of the accessible accounts first", () => {
    const reg = registry([
      { label: "main", hash: digestText(A) },
      { label: "elsewhere", hash: digestText("0000000000000000000000000000ffff") },
    ]);
    const a = action(resolveAccountTarget(bare, null, two, reg));
    expect(a).toMatchObject({ kind: "ask_user", why: { params: { count: 2, labels: "main" } }, options: ["main", ...REMEDIES] });
    // Naming an offered label works because registry.json already maps it; done_when says so.
    expect(a.done_when).toMatch(/offered labels/);
    expect(action(resolveAccountTarget(bare, null, two, noRegistry)).done_when).not.toMatch(/offered labels/);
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
  });

  it("without account_id, the settings label maps to an account through the registry", () => {
    expect(resolveAccountTarget(mapped, configWith(null), two, registry([{ label: "main", hash: digestText(B) }]))).toEqual({ label: "main", accountId: B, profile: "default" });
    const a = action(resolveAccountTarget(mapped, null, one, registry([{ label: "main", hash: digestText(B) }])));
    expect(a).toMatchObject({ kind: "confirm_account", why: { template: "mapped_account_not_accessible" } });
  });

  it("without account_id or a mapping, the only account is the target, but never under the settings label", () => {
    // A login to the wrong single account (a personal one, say) must not be read as `main` (spec §8.2, §14).
    // cf_profile does not confirm it either: `default` is simply whatever `cf auth login` signed in to.
    expect(resolveAccountTarget(mapped, null, one, noRegistry)).toEqual({ label: "unlabeled", accountId: A, profile: "default" });
    const noProfile: ProjectSettings = { ...mapped, accounts: {} };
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
    expect(action(resolveAccountTarget(bare, null, two, reg))).toMatchObject({ why: { params: { count: 2 } }, options: REMEDIES });
    expect(resolveAccountTarget(bare, null, one, reg)).toEqual({ label: "unlabeled", accountId: A, profile: null });
  });

  it("without a cf_profile, says that cf runs outside the repository and ignores a profile bound to it", () => {
    // The user's own `cf auth whoami` in the repository may use a `cf auth activate` binding that FlarePlan's cf cannot see.
    const noProfile: ProjectSettings = { ...mapped, accounts: {} };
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

  it("an unconfirmed sign-in is a user action; FlarePlan never runs an auth command itself", () => {
    const a = action(resolveAccountTarget(mapped, configWith(A), { authenticated: false, accounts: [], reason: "not_signed_in" }, noRegistry));
    expect(a).toMatchObject({ kind: "grant_permission", actor: "user", why: { template: "cf_sign_in_unconfirmed", params: { reason: "not_signed_in", profile: "default" } } });
    expect(a.do.argv).toEqual(["flareplan", "inspect", "--account"]);
  });

  it("a sign-in with no accounts asks the user to confirm the account", () => {
    expect(action(resolveAccountTarget(bare, null, { authenticated: true, accounts: [] }, noRegistry))).toMatchObject({ kind: "confirm_account", why: { params: { count: 0 } } });
  });
});
