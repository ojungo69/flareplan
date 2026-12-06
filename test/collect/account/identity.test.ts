import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureTransport } from "../../../src/collect/account/fixture.ts";
import { resolveAccountTarget } from "../../../src/collect/account/identity.ts";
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

/** Asserts an Action that names no raw account ID and no account name, and that runs a registered verb. */
function action(v: unknown): Action {
  expect(isAction(v)).toBe(true);
  const a = v as Action;
  const text = JSON.stringify(a);
  for (const raw of [A, B, "example-account"]) expect(text).not.toContain(raw);
  expect(Object.keys(COMMANDS)).toContain(a.do.argv[1]);
  return a;
}

describe("resolveAccountTarget", () => {
  it("two accounts and no mapping: asks the user with a count only, never IDs or names", async () => {
    const identity = await fixtureTransport(fileURLToPath(new URL("../../../fixtures/account/two-accounts", import.meta.url))).whoami();
    expect(identity).toEqual(two);
    const a = action(resolveAccountTarget(bare, configWith(null), identity, noRegistry));
    expect(a).toMatchObject({ kind: "ask_user", actor: "user", why: { params: { count: 2 } } });
    expect(a.options).toBeUndefined();
  });

  it("two accounts: offers the registry labels of the accessible accounts", () => {
    const reg = registry([
      { label: "main", hash: digestText(A) },
      { label: "elsewhere", hash: digestText("0000000000000000000000000000ffff") },
    ]);
    const a = action(resolveAccountTarget(bare, null, two, reg));
    expect(a).toMatchObject({ kind: "ask_user", why: { params: { count: 2, labels: "main" } }, options: ["main"] });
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

  it("without account_id or a mapping, the only account is the target", () => {
    expect(resolveAccountTarget(mapped, null, one, noRegistry)).toEqual({ label: "main", accountId: A, profile: "default" });
    expect(resolveAccountTarget(bare, null, one, noRegistry)).toEqual({ label: "unlabeled", accountId: A, profile: null });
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
