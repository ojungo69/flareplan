import { describe, expect, it } from "vitest";
import { DYNAMIC_REASON, HOME_PATH_REASON } from "../../src/collect/config/normalize.ts";
import type { EnvConfig, ProjectConfig } from "../../src/core/schema/config.ts";
import { configCoverage } from "../../src/rules/config-coverage.ts";
import { config, model } from "./deterministic-model.ts";

// Decision 21, "追記: 読まなかった部分の受け皿": a part of the config left unread because it holds a home path is unknown
// for its environment, whichever rule would have read it. Never a pass, and never the config's text.

const HOME = { reason: HOME_PATH_REASON };
const env = (name: string, unresolved: EnvConfig["unresolved"]): EnvConfig => ({ ...config.environments[0]!, name, unresolved });
const withEnvs = (...environments: EnvConfig[]): ProjectConfig => ({ ...config, environments });
const evaluate = (c: ProjectConfig | null) => configCoverage.evaluate(model({ config: c }));

describe("config.coverage", () => {
  it("says nothing when every part was read, or when a part is unread for another reason", () => {
    expect(evaluate(withEnvs(env("default", [])))).toEqual([]);
    expect(evaluate(withEnvs(env("default", [{ key: "vars", reason: DYNAMIC_REASON }])))).toEqual([]);
    expect(evaluate(null)).toEqual([]);
  });

  it("one unknown per environment that leaves a part unread for a home path, with an Action that can become true", () => {
    const results = evaluate(withEnvs(env("default", [{ key: "vars", ...HOME }, { key: "kv_namespaces.id", ...HOME }, { key: "vars", reason: DYNAMIC_REASON }]), env("staging", []), env("prod", [{ key: "env", ...HOME }])));
    expect(results.map((r) => [r.subject, r.status])).toEqual([["default", "unknown"], ["prod", "unknown"]]);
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

  it("an environment that shares its name with another is named by its position", () => {
    const results = evaluate(withEnvs(env("default", [{ key: "vars", ...HOME }]), env("default", [{ key: "vars", ...HOME }])));
    expect(results.map((r) => r.subject)).toEqual(["environments[0]", "environments[1]"]);
    expect(new Set(results.map((r) => r.actions[0]!.id)).size).toBe(2);
  });
});
