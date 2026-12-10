import { describe, expect, it } from "vitest";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { configPlaintextSecret } from "../../src/rules/config-plaintext-secret.ts";
import { model, settings, withBindings } from "./deterministic-model.ts";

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
    for (const bad of ["API_TOKEN", "default.", ".API_TOKEN", "default.API TOKEN", "default.API_TOKEN.x"]) {
      expect(ProjectSettings.safeParse({ project: "demo", plain_vars: [bad] }).success, bad).toBe(false);
    }
    expect(ProjectSettings.safeParse({ project: "demo", plain_vars: ["default.API_TOKEN", "staging-eu.SIGNING_SECRET"] }).success).toBe(true);
  });
});
