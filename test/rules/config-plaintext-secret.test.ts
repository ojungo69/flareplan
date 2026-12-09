import { describe, expect, it } from "vitest";
import { configPlaintextSecret } from "../../src/rules/config-plaintext-secret.ts";
import { model, withBindings } from "./deterministic-model.ts";

const flagged = (names: string[]) =>
  configPlaintextSecret
    .evaluate(model({ config: withBindings("default", names.map((name) => ({ type: "var", name, kept_value: null, value_type: "string", length: 40 }))) }))
    .map((r) => r.subject);

describe("config.plaintext-secret", () => {
  it("reads the public markers as whole name segments, not as parts of words", () => {
    expect(flagged(["REPUBLIC_BANK_API_KEY", "NONPUBLIC_TOKEN"])).toEqual(["default.REPUBLIC_BANK_API_KEY", "default.NONPUBLIC_TOKEN"]);
    expect(flagged(["NEXT_PUBLIC_API_KEY", "PUBLIC_TOKEN", "STRIPE_PUBLISHABLE_KEY", "TURNSTILE_SITE_KEY_TOKEN", "AUTH_TOKEN_URL"])).toEqual([]);
  });
});
