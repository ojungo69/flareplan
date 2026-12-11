import { describe, expect, it } from "vitest";
import { analyzeConfig } from "../../src/collect/code/config-literal.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { normalizeConfig } from "../../src/collect/config/normalize.ts";
import { digestText } from "../../src/core/canonical.ts";
import { runChecks, type CheckCache } from "../../src/core/engine.ts";
import { InheritanceTable, ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { bindingDeclaredVsUsed } from "../../src/rules/binding-declared-vs-used.ts";
import { account, codeUsing, model, settings, withBindings, withEnv, withOp, withoutResources } from "./deterministic-model.ts";

const run = (m: Model, subject: string) => bindingDeclaredVsUsed.evaluate(m).find((r) => r.subject === subject);
/** A cloudflare.config.ts read by the parser child's own reader and normalized with the catalog's inheritance table. */
const fromConfigTs = (text: string) => {
  const p = analyzeConfig({ path: "cloudflare.config.ts", text });
  return ProjectConfig.parse(normalizeConfig({ value: p.value, dynamic: p.dynamic, lineOf: () => null, errors: [] }, "cloudflare.config.ts", "cloudflare-config-ts", loadInheritanceTable(), digestText(text)));
};
const mappedWithout = (env: string) => ProjectSettings.parse({ ...settings, environments: Object.fromEntries(Object.entries(settings.environments!).filter(([k]) => k !== env)) });
const noKv = withBindings("staging", []);

describe("binding.declared-vs-used (spec §9.2)", () => {
  it("asks once about unresolved binding reads without a config, keeping unrelated gaps out of that question", () => {
    const m = model({ code: codeUsing([]), config: null });
    const gap = { item: "src/index.ts:4", reason: "unresolved_binding_read" as const };
    m.code.scope.not_examined = [{ item: "src/index.ts:3", reason: "other" }];
    expect(run(m, "binding reads")).toBeUndefined();
    m.code.scope.not_examined.push(gap);
    expect(run(m, "binding reads")).toMatchObject({
      status: "unknown",
      scope: { not_examined: [gap] },
      actions: [{ why: { template: "code_binding_read_unresolved", params: {} }, do: { argv: ["flareplan", "check"] } }],
    });
  });

  it("1: passes a binding that the environment declares itself", () => {
    expect(run(model({ code: codeUsing(["BOOKINGS"]) }), "staging.BOOKINGS")).toMatchObject({ status: "pass", severity: "info" });
  });

  // assets is inherited (catalog/wrangler-keys.json): the config reader gives an environment that inherits it for
  // certain the top level's binding.
  it("1: passes a binding that the environment inherits from the top level", () => {
    const c = fromConfigTs('export default { name: "example-worker", assets: { binding: "ASSETS" }, env: { staging: {} } };');
    expect(run(model({ config: c, code: codeUsing(["ASSETS"]) }), "staging.ASSETS")).toMatchObject({ status: "pass" });
  });

  it.each([
    ["version_metadata", "{ binding: 'METADATA' }", "METADATA"],
    ["k2", "[{ binding: 'STREAM', stream: 'events' }]", "STREAM"],
  ])("2: a deployed environment must redeclare %s", (key, value, name) => {
    const config = fromConfigTs(`export default { name: "example-worker", ${key}: ${value}, env: { staging: {} } };`);
    const deployed = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true } } });
    const m = model({ config, settings: deployed, inheritance: loadInheritanceTable(), code: codeUsing([name]) });
    expect(run(m, `default.${name}`)).toMatchObject({ status: "pass" });
    expect(run(m, `staging.${name}`)).toMatchObject({ status: "fail", severity: "high" });
  });

  it("1: does not pass an inherited binding that the environment overrides, or may override with a spread", () => {
    const deployed = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true, production: false } } });
    const m = (text: string) => model({ config: fromConfigTs(text), settings: deployed, inheritance: loadInheritanceTable(), code: codeUsing(["ASSETS"]) });
    const overrides = m('export default { name: "example-worker", assets: { binding: "ASSETS" }, env: { staging: { assets: { binding: "STATIC" } } } };');
    expect(run(overrides, "staging.ASSETS")).toMatchObject({ status: "fail" });
    const spread = m('const base = { assets: { binding: "STATIC" } };\nexport default { name: "example-worker", assets: { binding: "ASSETS" }, env: { staging: { ...base } } };');
    expect(run(spread, "staging.ASSETS")).toMatchObject({ status: "unknown", actions: [{ why: { template: "config_unresolved" } }] });
  });

  it.each(["queues.consumers", "kv_namespaces.id"])("2: still fails when only %s, which declares no binding, could not be read", (key) => {
    const config = withEnv("staging", { bindings: [], unresolved: [{ key, reason: "dynamic" }] });
    const m = model({ config, settings: ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true } } }), code: codeUsing(["BOOKINGS"]) });
    expect(run(m, "staging.BOOKINGS")).toMatchObject({ status: "fail" });
  });

  it("2: fails a top-level binding that a deployed environment does not inherit", () => {
    const m = model({ config: noKv, settings: ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true } } }), code: codeUsing(["BOOKINGS"]) });
    expect(run(m, "staging.BOOKINGS")).toMatchObject({ status: "fail", severity: "high", actions: [] });
  });

  it("2: is not applicable while the environment is not deployed", () => {
    expect(run(model({ config: noKv, code: codeUsing(["BOOKINGS"]) }), "staging.BOOKINGS")).toMatchObject({ status: "not_applicable" });
  });

  it("2: is unknown, with an ask_user action, when deployment is not known", () => {
    const r = run(model({ config: noKv, settings: mappedWithout("staging"), account: null, code: codeUsing(["BOOKINGS"]) }), "staging.BOOKINGS");
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user", why: { template: "env_deployment_unknown" } }] });
  });

  it("2: learns deployment from a complete workers.list when the mapping is silent", () => {
    const m = (a: typeof account, hash: `sha256:${string}` | null = account.account.hash) => model({ config: withEnv("staging", { bindings: [], worker_name: "example-worker-production", worker_name_provenance: "documented", account_id_hash: hash }), settings: mappedWithout("staging"), account: a, code: codeUsing(["BOOKINGS"]) });
    expect(run(m(account), "staging.BOOKINGS")?.status).toBe("fail");
    expect(run(m(withoutResources((r) => r.type === "worker" && r.name === "example-worker-production")), "staging.BOOKINGS")?.status).toBe("not_applicable");
    // A cut-off worker listing proves nothing either way.
    expect(run(m(withOp("workers.list", "partial")), "staging.BOOKINGS")?.status).toBe("unknown");
    // The listing belongs to an account the environment is not known to use: it must not decide deployment.
    expect(run(m(account, null), "staging.BOOKINGS")?.status).toBe("unknown");
    expect(run(m(account, `sha256:${"9".repeat(64)}` as const), "staging.BOOKINGS")?.status).toBe("unknown");
  });

  it("2: asks whether an unmapped environment is deployed when its inferred name is absent from a fresh complete listing", () => {
    const config = withEnv("staging", { bindings: [], account_id_hash: account.account.hash });
    const m = model({ config, settings: mappedWithout("staging"), code: codeUsing(["BOOKINGS"]) });
    expect(run(m, "staging.BOOKINGS")).toMatchObject({
      status: "unknown",
      actions: [{ why: { template: "env_deployment_unknown" }, options: ["deployed", "not-deployed"] }],
    });
  });

  it("2: cites the workers.list it learned deployment from, and does not learn it from a snapshot older than 7 days", () => {
    const m = (now?: string) => model({ config: withEnv("staging", { bindings: [], worker_name: "example-worker-production", worker_name_provenance: "documented", account_id_hash: account.account.hash }), settings: mappedWithout("staging"), code: codeUsing(["BOOKINGS"]), ...(now ? { now } : {}) });
    expect(run(m(), "staging.BOOKINGS")?.evidence).toContainEqual({ type: "observation", snapshot: account.id, resource: "workers.list" });
    // The worker may have been deployed or deleted since: a month-old listing does not say whether staging runs now.
    const stale = run(m("2027-01-06T12:00:00.000Z"), "staging.BOOKINGS");
    expect(stale).toMatchObject({ status: "unknown", actions: [{ why: { template: "env_deployment_unknown" } }] });
    // The stale snapshot lists the worker, so "an account snapshot shows the worker" would already hold: it must not settle it.
    expect(stale?.actions[0]?.done_when).toContain("under 7 days old");
  });

  it("does not reuse a negative deployment inference as the same snapshot crosses seven days", async () => {
    const snapshot = withoutResources((r) => r.type === "worker");
    const m = model({
      config: withEnv("staging", { bindings: [], worker_name: "example-staging", worker_name_provenance: "documented", account_id_hash: account.account.hash }),
      settings: mappedWithout("staging"),
      account: snapshot,
      code: codeUsing(["BOOKINGS"]),
    });
    const entries = new Map<string, Awaited<ReturnType<typeof runChecks>>>();
    const cache: CheckCache = {
      get: async (_, key) => entries.get(key) ?? null,
      put: async (_, key, results) => { entries.set(key, results); },
    };
    const checkAt = async (days: number) => {
      const now = new Date(Date.parse(snapshot.taken_at) + days * 86_400_000).toISOString();
      return (await runChecks({ ...m, now }, [bindingDeclaredVsUsed], cache)).find((r) => r.subject === "staging.BOOKINGS");
    };
    expect(await checkAt(6)).toMatchObject({ status: "not_applicable", reused: false });
    expect(await checkAt(6)).toMatchObject({ status: "not_applicable", reused: true });
    expect(await checkAt(8)).toMatchObject({ status: "unknown", reused: false });
  });

  // A spread or a non-literal part of the environment may declare the binding there: never a fail or "not needed".
  it.each([
    ["any key", "*"],
    ["the binding's own key", "kv_namespaces"],
    // Any key that may declare a binding of some kind may declare this one: a var is a binding too (PR #19, C7).
    ["vars", "vars"],
    ["producer list", "queues.producers"],
    ["key FlarePlan does not know", "unknown_keys"],
  ])("2: is unknown, not fail, when the environment's %s could not be read", (_, key) => {
    const config = withEnv("staging", { bindings: [], unresolved: [{ key, reason: "dynamic" }] });
    for (const deployed of [true, false]) {
      const m = model({ config, settings: ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed } } }), code: codeUsing(["BOOKINGS"]) });
      const r = run(m, "staging.BOOKINGS");
      expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user", why: { template: "config_unresolved" } }] });
      expect(r?.scope.not_examined).toContainEqual({ item: key, reason: "unsupported_syntax" });
    }
  });

  it("2: is unknown when the inheritance of the key is not known", () => {
    const inheritance = InheritanceTable.parse({ wrangler_version: "x", schema_sha256: "x", keys: {} });
    const r = run(model({ config: noKv, inheritance, settings: ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true } } }), code: codeUsing(["BOOKINGS"]) }), "staging.BOOKINGS");
    expect(r).toMatchObject({ status: "unknown", actions: [{ why: { template: "inheritance_unknown" } }] });
  });

  it("3: a name declared nowhere is unknown, never fail, and a secret candidate says so", () => {
    const r = run(model({ code: codeUsing(["STRIPE_KEY"]) }), "staging.STRIPE_KEY");
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user", options: ["secret", "missing-binding"], why: { template: "binding_secret_candidate" } }] });
    expect(run(model({ code: codeUsing(["OTHER"]) }), "staging.OTHER")).toMatchObject({ status: "unknown", actions: [{ why: { template: "binding_undeclared" } }] });
  });

  it("2: asks how to settle an unknown inheritance, not whether the environment is deployed", () => {
    const inheritance = InheritanceTable.parse({ wrangler_version: "x", schema_sha256: "x", keys: {} });
    const deployed = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: true } } });
    const [a] = run(model({ config: noKv, inheritance, settings: deployed, code: codeUsing(["BOOKINGS"]) }), "staging.BOOKINGS")?.actions ?? [];
    expect(a).toMatchObject({ why: { template: "inheritance_unknown" } });
    expect(a).not.toHaveProperty("options");
    // The binding and environment names are config strings: done_when points at the result's subject (decision 16).
    expect(a?.done_when).toContain("the binding in this result's subject is declared in its environment itself");
    expect(a?.done_when).not.toMatch(/BOOKINGS|staging/);
    expect(a?.done_when).not.toContain("deployed");
  });

  it("3: passes a name a deployed environment requires as a secret, though the top level declares it as a var", () => {
    const inheritance = InheritanceTable.parse({ wrangler_version: "x", schema_sha256: "x", keys: { vars: { status: "not_inherited", sources: [] } } });
    const top = withEnv("default", (e) => ({ bindings: [...e.bindings, { type: "var", name: "JWT_SECRET", kept_value: null, value_type: "string", length: 3 }] }));
    const config = ProjectConfig.parse({ ...top, environments: top.environments.map((e) => (e.name === "production" ? { ...e, secrets_required: ["JWT_SECRET"] } : e)) });
    expect(run(model({ config, inheritance, code: codeUsing(["JWT_SECRET"]) }), "production.JWT_SECRET")).toMatchObject({ status: "pass" });
  });

  it("3: passes a name that the environment lists as a required secret", () => {
    expect(run(model({ code: codeUsing(["STRIPE_KEY"]) }), "default.STRIPE_KEY")).toMatchObject({ status: "pass" });
  });

  it("4: keys the reader could not resolve make a missing binding unknown and are listed as not examined", () => {
    const withUnresolved = withEnv("default", { unresolved: [{ key: "kv_namespaces[1]", reason: "dynamic" }] });
    const r = run(model({ config: withUnresolved, code: codeUsing(["SESSION"]) }), "default.SESSION");
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "ask_user" }] });
    expect(r?.scope.not_examined).toContainEqual({ item: "kv_namespaces[1]", reason: "unsupported_syntax" });
  });

  it("notes a declared binding that the code does not use as info", () => {
    expect(run(model(), "default.FILES")).toMatchObject({ status: "pass", severity: "info" });
  });

  it("is unknown when the code uses bindings but no config was read", () => {
    expect(bindingDeclaredVsUsed.evaluate(model({ config: null, code: codeUsing(["X"]) }))).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user" }] }]);
    expect(bindingDeclaredVsUsed.evaluate(model({ config: null }))).toEqual([]);
  });

  // Review Focus 1: several configs and none chosen; the question lists them (capped), never in why or do.
  it("names the candidate config files in the question when none was chosen", () => {
    const code = codeUsing(["X"]);
    const notExamined = (items: string[]) => ({ ...code, scope: { ...code.scope, not_examined: items.map((item) => ({ item, reason: "not_configured" as const })) } });
    const { config: _named, ...rest } = settings;
    const unnamed = ProjectSettings.parse(rest);
    const ask = (code: Model["code"], s = unnamed) => bindingDeclaredVsUsed.evaluate(model({ config: null, settings: s, code }))[0]?.actions[0];
    const two = ask(notExamined(["apps/a/wrangler.jsonc", "apps/b/wrangler.toml", "src/missing.ts", "wrangler config"]));
    expect(two).toMatchObject({ kind: "ask_user", options: ["apps/a/wrangler.jsonc", "apps/b/wrangler.toml"] });
    expect(JSON.stringify([two?.why, two?.do])).not.toContain("apps/");
    expect(ask(notExamined(Array.from({ length: 30 }, (_, i) => `apps/w${i}/wrangler.jsonc`)))?.options).toHaveLength(20);
    // No candidate was found, or flareplan.yaml names a file that could not be read: there is nothing to choose from.
    expect(ask(notExamined(["wrangler config"]))).not.toHaveProperty("options");
    expect(ask(notExamined(["wrangler.jsonc"]), settings)).not.toHaveProperty("options");
    // Decision 5: without `config:` the question is which file to read, not a broken config.
    expect(two?.why.template).toBe("config_not_chosen");
    expect(ask(notExamined(["wrangler config"]))?.why.template).toBe("config_not_chosen");
    expect(ask(notExamined(["wrangler.jsonc"]), settings)?.why.template).toBe("config_unreadable");
  });

});
