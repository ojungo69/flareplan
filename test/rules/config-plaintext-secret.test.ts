import { describe, expect, it } from "vitest";
import { actionsOf } from "../../src/core/actions.ts";
import { PLAIN_VAR_KEY, ProjectSettings } from "../../src/core/schema/inputs.ts";
import { configPlaintextSecret } from "../../src/rules/config-plaintext-secret.ts";
import { config, model, settings, withBindings } from "./deterministic-model.ts";

const vars = (names: string[]) => withBindings("default", names.map((name) => ({ type: "var", name, kept_value: null, value_type: "string", length: 40 })));
const flagged = (names: string[]) =>
  configPlaintextSecret
    .evaluate(model({ config: vars(names) }))
    .map((r) => r.subject);

describe("config.plaintext-secret", () => {
  it("reads the public markers as whole name segments, not as parts of words", () => {
    expect(flagged(["REPUBLIC_BANK_API_KEY", "NONPUBLIC_TOKEN"])).toEqual(["default.REPUBLIC_BANK_API_KEY", "default.NONPUBLIC_TOKEN"]);
    expect(flagged(["NEXT_PUBLIC_API_KEY", "PUBLIC_TOKEN", "STRIPE_PUBLISHABLE_KEY", "TURNSTILE_SITE_KEY_TOKEN", "AUTH_TOKEN_URL"])).toEqual([]);
  });

  // Decision 12 (docs/superpowers/specs/2026-12-10-dogfood-decisions.md): without a place to record "not a secret",
  // the unknown of a false positive could never be resolved.
  it("returns not_applicable, with no Action, for a var a person listed under plain_vars", () => {
    const results = configPlaintextSecret.evaluate(model({ config: vars(["API_TOKEN", "BANK_SECRET"]), settings: { ...settings, plain_vars: ["default.API_TOKEN"] } }));
    const listed = results.find((r) => r.subject === "default.API_TOKEN");
    expect(listed).toMatchObject({ status: "not_applicable", severity: "info", provenance: "observed", actions: [] });
    expect(listed?.message).toContain("plain_vars");
    expect(results.find((r) => r.subject === "default.BANK_SECRET")).toMatchObject({ status: "unknown" });
  });

  it("asks the person, and its Action can be done by moving the var or by listing it under plain_vars", () => {
    const [r] = configPlaintextSecret.evaluate(model({ config: vars(["API_TOKEN"]) }));
    expect(r).toMatchObject({ status: "unknown", actions: [{ actor: "user", options: ["secret", "not-a-secret"] }] });
    // The result's subject is the entry to list; done_when points at it rather than repeating the config's var name.
    expect(r!.subject).toBe("default.API_TOKEN");
    expect(r!.actions[0]!.done_when).toContain(".flareplan/flareplan.yaml lists this result's subject under plain_vars");
    expect(r!.actions[0]!.done_when).not.toContain("API_TOKEN");
  });

  it("matches plain_vars per environment: a listing for default does not cover a named environment", () => {
    const config = withBindings("staging", [{ type: "var", name: "API_TOKEN", kept_value: null, value_type: "string", length: 40 }]);
    const results = configPlaintextSecret.evaluate(model({ config, settings: { ...settings, plain_vars: ["default.API_TOKEN"] } }));
    expect(results.find((r) => r.subject === "staging.API_TOKEN")).toMatchObject({ status: "unknown" });
  });

  it("reads the settings, so a change to plain_vars is never answered from the check cache", () => {
    expect(configPlaintextSecret.reads).toContain("settings");
  });

  it("refuses a plain_vars entry that is not <environment>.<NAME>", () => {
    for (const bad of ["API_TOKEN", "default.", ".API_TOKEN"]) {
      expect(ProjectSettings.safeParse({ project: "demo", plain_vars: [bad] }).success, bad).toBe(false);
    }
    expect(ProjectSettings.safeParse({ project: "demo", plain_vars: ["default.API_TOKEN", "staging-eu.SIGNING_SECRET"] }).success).toBe(true);
  });

  // The config allows any environment or var name, so the subject may hold a hyphen or a dot. flareplan.yaml has to
  // take every subject the Action asks to list there, or the person's answer could not be recorded.
  it("takes every subject it asks to list under plain_vars, and then matches it", () => {
    const env = config.environments[0]!;
    const named = (name: string, vars: string[]) => ({ ...env, name, bindings: vars.map((v) => ({ type: "var" as const, name: v, kept_value: null, value_type: "string" as const, length: 40 })) });
    const m = model({ config: { ...config, environments: [named("default", ["my-app_token"]), named("prod.eu", ["stripe.api_token", "API_TOKEN"])] } });
    const subjects = configPlaintextSecret.evaluate(m).map((r) => r.subject);
    expect(subjects).toEqual(["default.my-app_token", "prod.eu.stripe.api_token", "prod.eu.API_TOKEN"]);
    const listed = ProjectSettings.parse({ ...settings, plain_vars: subjects });
    expect(configPlaintextSecret.evaluate({ ...m, settings: listed }).map((r) => r.status)).toEqual(["not_applicable", "not_applicable", "not_applicable"]);
  });

  const apiToken = (name: string) => ({ ...config.environments[0]!, name, bindings: [{ type: "var" as const, name: "API_TOKEN", kept_value: null, value_type: "string" as const, length: 40 }] });

  // A result's subject is cut at 300 characters, so a longer one cannot be copied into plain_vars: none is offered,
  // though an entry with the whole subject still counts.
  it("offers plain_vars only for a subject a result shows whole", () => {
    const asked = (env: string) => {
      const [r] = configPlaintextSecret.evaluate(model({ config: { ...config, environments: [apiToken(env)] } }));
      return [r!.actions[0]!.options, r!.actions[0]!.done_when.includes("plain_vars")];
    };
    // Control: "<290 x>.API_TOKEN" is 300 characters, and JSON keeps a line break. ("x", not "a": 32 a's may be an
    // account ID's hex digits.)
    expect(asked("x".repeat(290))).toEqual([["secret", "not-a-secret"], true]);
    expect(asked("prod\nblue")).toEqual([["secret", "not-a-secret"], true]);
    expect(asked("x".repeat(291))).toEqual([["secret"], false]);
    // Output redacts what looks like a secret or an account ID the run knows, so the subject shown is not the one compared.
    for (const env of ["AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCd", "preview-0123456789abcdef0123456789abcdef"]) expect(asked(env), env).toEqual([["secret"], false]);
    const listed = ProjectSettings.parse({ ...settings, plain_vars: [`${"x".repeat(291)}.API_TOKEN`] });
    const m = model({ config: { ...config, environments: [apiToken("x".repeat(291))] }, settings: listed });
    expect(configPlaintextSecret.evaluate(m)[0]).toMatchObject({ status: "not_applicable" });
  });

  it("takes a subject whose environment name holds a line break", () => {
    const m = model({ config: { ...config, environments: [apiToken("prod\nblue")] } });
    const [r] = configPlaintextSecret.evaluate(m);
    expect(r!.subject).toBe("prod\nblue.API_TOKEN");
    const listed = ProjectSettings.parse({ ...settings, plain_vars: [r!.subject] });
    expect(configPlaintextSecret.evaluate({ ...m, settings: listed })[0]).toMatchObject({ status: "not_applicable" });
  });

  // The top level and a named environment called default give their vars one subject, so one entry would name the vars
  // of both, maybe in two accounts. plain_vars is read for neither, and no done_when offers an entry it could never read.
  it("reads no entry, and offers none, when the top level and a named environment are both called default", () => {
    const m = model({ config: { ...config, environments: [apiToken("default"), apiToken("default")] }, settings: { ...settings, plain_vars: ["default.API_TOKEN"] } });
    const rs = configPlaintextSecret.evaluate(m);
    expect(rs.map((r) => [r.subject, r.status])).toEqual([["default.API_TOKEN", "unknown"], ["default.API_TOKEN", "unknown"]]);
    for (const r of rs) expect([r.actions[0]!.done_when.includes("plain_vars"), r.actions[0]!.options]).toEqual([false, ["secret"]]);
  });

  // The index form of the seed must never equal a plain subject: an environment may be called "1:default".
  it("gives every var its own Action, even where an environment name looks like the index form of another's seed", () => {
    const m = model({ config: { ...config, environments: [apiToken("default"), apiToken("default"), apiToken("1:default")] } });
    const rs = configPlaintextSecret.evaluate(m);
    expect(rs.map((r) => [r.subject, r.actions[0]!.options])).toEqual([
      ["default.API_TOKEN", ["secret"]],
      ["default.API_TOKEN", ["secret"]],
      ["1:default.API_TOKEN", ["secret", "not-a-secret"]],
    ]);
    // Merged by ID, two would become one Action, offering not-a-secret for a var no entry can name.
    expect(new Set(rs.map((r) => r.actions[0]!.id)).size).toBe(3);
    const merged = actionsOf(rs);
    expect(merged.filter((a) => a.options?.includes("not-a-secret")).map((a) => a.id)).toEqual([rs[2]!.actions[0]!.id]);
    expect(merged.filter((a) => a.id !== rs[2]!.actions[0]!.id).map((a) => a.options)).not.toContainEqual(expect.arrayContaining(["not-a-secret"]));
  });

  it("offers no plain_vars entry for a subject two vars give, and asks about each var apart", () => {
    // prod.eu + API_TOKEN and prod + eu.API_TOKEN join to one subject: an entry for it would settle both.
    const varIn = (name: string, v: string) => ({ ...apiToken(name), bindings: [{ type: "var" as const, name: v, kept_value: null, value_type: "string" as const, length: 40 }] });
    const environments = [varIn("prod.eu", "API_TOKEN"), varIn("prod", "eu.API_TOKEN")];
    const listed = { ...settings, plain_vars: ["prod.eu.API_TOKEN"] };
    const rs = configPlaintextSecret.evaluate(model({ config: { ...config, environments }, settings: listed }));
    expect(rs.map((r) => [r.subject, r.status, r.actions[0]?.options, r.actions[0]?.done_when.includes("plain_vars")])).toEqual([
      ["prod.eu.API_TOKEN", "unknown", ["secret"], false],
      ["prod.eu.API_TOKEN", "unknown", ["secret"], false],
    ]);
    expect(new Set(rs.map((r) => r.actions[0]!.id)).size).toBe(2);
  });

  it("offers no plain_vars entry for a var in an environment with an empty name, since none can be recorded", () => {
    const [r] = configPlaintextSecret.evaluate(model({ config: { ...config, environments: [apiToken("")] } }));
    expect(r?.subject).toBe(".API_TOKEN");
    expect(ProjectSettings.safeParse({ plain_vars: [r!.subject] }).success).toBe(false); // control: the schema refuses it
    expect([r!.actions[0]!.done_when.includes("plain_vars"), r!.actions[0]!.options]).toEqual([false, ["secret"]]);
    // A dot in the var name makes a subject the schema takes, but an empty environment name still names no entry.
    const dotted = { ...apiToken(""), bindings: [{ type: "var" as const, name: "prod.API_TOKEN", kept_value: null, value_type: "string" as const, length: 40 }] };
    const listed = { ...settings, plain_vars: [".prod.API_TOKEN"] };
    const [d] = configPlaintextSecret.evaluate(model({ config: { ...config, environments: [dotted] }, settings: listed }));
    expect([d?.subject, d?.status, d?.actions[0]?.options, d?.actions[0]?.done_when.includes("plain_vars")]).toEqual([".prod.API_TOKEN", "unknown", ["secret"], false]);
  });
});

// The entry pattern takes what /^.+\..+$/s took (a dot with a character before and after it), without its backtracking.
it("takes a plain_vars entry exactly where the earlier pattern did", () => {
  const before = /^.+\..+$/s;
  for (const s of ["a.b", "a.", ".a", "...", "a..", "..a", "a\n.b", "a.\nb", "", ".", "ab", "a.b.c", "\n.\n", ". ."]) {
    expect(PLAIN_VAR_KEY.test(s), JSON.stringify(s)).toBe(before.test(s));
  }
});
