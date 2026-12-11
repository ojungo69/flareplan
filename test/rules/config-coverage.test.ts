import { describe, expect, it } from "vitest";
import { DYNAMIC_REASON, HOME_PATH_REASON } from "../../src/collect/config/normalize.ts";
import type { EnvConfig, ProjectConfig } from "../../src/core/schema/config.ts";
import { configCoverage } from "../../src/rules/config-coverage.ts";
import { config, model } from "./deterministic-model.ts";

// Decision 21, the addendum on the catch-all for unread parts: a part of the config left unread because it holds a home path is unknown
// for its environment, whichever rule would have read it. Never a pass, and never the config's text.

const HOME = { reason: HOME_PATH_REASON };
const env = (name: string, unresolved: EnvConfig["unresolved"]): EnvConfig => ({ ...config.environments[0]!, name, unresolved });
const withEnvs = (...environments: EnvConfig[]): ProjectConfig => ({ ...config, environments });
const evaluate = (c: ProjectConfig | null) => configCoverage.evaluate(model({ config: c }));

describe("config.coverage", () => {
  it("an inherited main is the top-level main, in what it lists and in what it asks (round 3, C8)", () => {
    // The reader marks a home-path entry it copied from the top level as inherited (round 4, C4).
    const prod = { ...env("prod", [{ key: "main", ...HOME, inherited: true as const }]), main_inherited: true as const };
    const [result] = evaluate(withEnvs(env("default", [{ key: "main", ...HOME }]), prod)).filter((r) => r.subject === "environments[1]");
    expect(result!.scope.not_examined).toEqual([{ item: "wrangler.jsonc#main", reason: "outside_root" }]);
    expect(result!.actions[0]!.done_when).toBe("the top-level main this environment inherits holds no home-directory path");
  });

  it("says nothing about literal settings or dynamic fields outside the checked sections", () => {
    expect(evaluate(withEnvs(env("default", [])))).toEqual([]);
    expect(evaluate(withEnvs(env("default", [{ key: "custom_setting", reason: DYNAMIC_REASON }])))).toEqual([]);
    expect(evaluate(null)).toEqual([]);
  });

  it("one unknown per environment that leaves a part unread for a home path, with an Action that can become true", () => {
    const results = evaluate(withEnvs(env("default", [{ key: "vars", ...HOME }, { key: "kv_namespaces.id", ...HOME }, { key: "vars", reason: DYNAMIC_REASON }]), env("staging", []), env("prod", [{ key: "env", ...HOME }])));
    // By position, never by name: no config text in the subject, and no two subjects alike (round 3, C3 and C7).
    expect(results.map((r) => [r.subject, r.status])).toEqual([["environments[0]", "unknown"], ["environments[2]", "unknown"], ["dynamic settings", "unknown"]]);
    expect(JSON.stringify(results)).not.toContain("prod");
    const [top, prod] = results;
    expect(top!.actions).toEqual([expect.objectContaining({ kind: "ask_user", actor: "user", do: { argv: ["flareplan", "check"] } })]);
    expect(top!.actions[0]!.why.params).toEqual({ env_index: 0, keys: "kv_namespaces.id, vars", key_count: 2 });
    expect(top!.actions[0]!.done_when).toBe("the names and values in kv_namespaces.id and vars of this environment's Wrangler config hold no home-directory path");
    expect(prod!.actions[0]!.why.params).toEqual({ env_index: 2, keys: "env", key_count: 1 });
    // Seeded by position, so two environments never share an Action.
    expect(top!.actions[0]!.id).not.toBe(prod!.actions[0]!.id);
  });

  it("names a key the reader does not list as unknown_keys, with fixed wording, never the key itself", () => {
    const results = evaluate(withEnvs(env("default", [{ key: "custom_from_config", ...HOME }, { key: "unknown_keys", ...HOME }])));
    expect(JSON.stringify(results)).not.toContain("custom_from_config");
    expect(results[0]!.actions[0]!.why.params).toEqual({ env_index: 0, keys: "unknown_keys", key_count: 1 });
    expect(results[0]!.actions[0]!.done_when).toBe("the key names of this environment's Wrangler config hold no home-directory path (rename or remove the key that does)");
  });

  it("an environment that shares its name with another, or one named like a position, is named by its position", () => {
    const results = evaluate(withEnvs(env("default", [{ key: "vars", ...HOME }]), env("default", [{ key: "vars", ...HOME }]), env("environments[0]", [{ key: "vars", ...HOME }])));
    expect(results.map((r) => r.subject)).toEqual(["environments[0]", "environments[1]", "environments[2]"]);
    expect(new Set(results.map((r) => r.actions[0]!.id)).size).toBe(3);
  });
});

describe("review of PR #19", () => {
  it("a config path longer than a scope entry is cut in what was examined, kept whole in the evidence (C20)", () => {
    const file = `${"deep/".repeat(70)}wrangler.jsonc`;
    const [r] = evaluate({ ...withEnvs(env("default", [{ key: "main", ...HOME }])), file });
    expect(r!.scope.examined).toEqual([file.slice(0, 300)]);
    expect(r!.evidence).toEqual([{ type: "config", file, path: "environments[0]" }]);
  });
});
