import { describe, expect, it } from "vitest";
import { analyzeConfig } from "../../src/collect/code/config-literal.ts";
import { loadInheritanceTable } from "../../src/collect/config/inheritance.ts";
import { normalizeConfig } from "../../src/collect/config/normalize.ts";
import { digestText } from "../../src/core/canonical.ts";
import { actionsOf } from "../../src/core/actions.ts";
import { runChecks, type CheckCache } from "../../src/core/engine.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { remoteRefusal } from "../../src/protocol/attest.ts";
import { bindingRemoteToProd } from "../../src/rules/binding-remote-to-prod.ts";
import { configUntrusted } from "../../src/rules/config-untrusted.ts";
import { type Binding, ProjectConfig } from "../../src/core/schema/config.ts";
import { config, model, settings, withEnv } from "./deterministic-model.ts";

const kv = (id: string, remote: boolean) => ({ type: "kv" as const, name: "BOOKINGS", id, remote });
const withRemote = (m: ReturnType<typeof model>, env: string, id: string) => ({ ...m, config: ProjectConfig.parse({ ...m.config!, environments: m.config!.environments.map((e) => (e.name === env ? { ...e, bindings: [kv(id, true)] } : e)) }) });
const run = (m: ReturnType<typeof model>) => bindingRemoteToProd.evaluate(m);
/** A cloudflare.config.ts read by the parser child's own reader and normalized, through the schema as a stored snapshot is read back. */
const fromConfigTs = (text: string) => {
  const p = analyzeConfig({ path: "cloudflare.config.ts", text });
  return ProjectConfig.parse(normalizeConfig({ value: p.value, dynamic: p.dynamic, lineOf: () => null, errors: [] }, "cloudflare.config.ts", "cloudflare-config-ts", loadInheritanceTable(), digestText(text)));
};

describe("binding.remote-to-prod (spec §9.2)", () => {
  it("has nothing to say when no binding is remote", () => {
    expect(run(model())).toEqual([]);
  });

  it("fails critical when a remote binding belongs to an environment marked production", () => {
    const [r] = run(model({ config: withEnv("production", { bindings: [kv("00000000000000000000000000000003", true)] }) }));
    expect(r).toMatchObject({ subject: "production.BOOKINGS", status: "fail", severity: "critical", provenance: "observed", actions: [] });
    expect(r?.evidence).toEqual([{ type: "config", file: "wrangler.jsonc", path: "kv_namespaces" }]);
  });

  it("fails critical when a remote binding in another environment uses production's resource", () => {
    const [r] = run(model({ config: withEnv("staging", { bindings: [kv("00000000000000000000000000000003", true)] }) }));
    expect(r).toMatchObject({ subject: "staging.BOOKINGS", status: "fail", severity: "critical" });
  });

  it("passes a remote binding that points to its own non-production resource", () => {
    expect(run(model({ config: withEnv("staging", { bindings: [kv("00000000000000000000000000000002", true)] }) }))).toMatchObject([{ status: "pass", severity: "info" }]);
  });

  it("is unknown with a confirm_account action when the environment is not in the mapping", () => {
    const partial = ProjectSettings.parse({ ...settings, environments: { default: settings.environments!.default } });
    const [r] = run(model({ settings: partial, config: withEnv("staging", { bindings: [kv("00000000000000000000000000000002", true)] }) }));
    expect(r).toMatchObject({ status: "unknown", actions: [{ kind: "confirm_account", actor: "user" }] });
  });

  it("is unknown when flareplan.yaml has no environments at all", () => {
    const bare = ProjectSettings.parse({ project: "example-app" });
    expect(run(model({ settings: bare, config: withEnv("default", { bindings: [kv("00000000000000000000000000000001", true)] }) }))).toMatchObject([{ status: "unknown", actions: [{ kind: "confirm_account" }] }]);
  });

  it("is unknown, not pass, when no environment is marked production, whatever the names say", () => {
    const noFlag = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, production: { account: "main", deployed: true } } });
    expect(run(model({ settings: noFlag, config: withEnv("production", { bindings: [kv("00000000000000000000000000000003", true)] }) }))).toMatchObject([{ status: "unknown", actions: [{ kind: "confirm_account" }] }]);
    expect(run(model({ settings: noFlag, config: withEnv("staging", { bindings: [kv("00000000000000000000000000000002", true)] }) }))).toMatchObject([{ status: "unknown" }]);
  });

  it("is unknown when the production environment is mapped but absent from the config", () => {
    const m = model({ config: ProjectConfig.parse({ ...config, environments: config.environments.filter((e) => e.name !== "production") }), settings });
    expect(run(withRemote(m, "staging", "00000000000000000000000000000002"))).toMatchObject([{
      status: "unknown",
      actions: [{ done_when: expect.stringContaining("every environment marked production is present in the config") }],
    }]);
  });

  it("is unknown when this environment's production flag is unset, even if another is production", () => {
    const unset = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: false } } });
    expect(run(model({ settings: unset, config: withEnv("staging", { bindings: [kv("00000000000000000000000000000002", true)] }) }))).toMatchObject([{ status: "unknown" }]);
  });

  it("fails critical on a shared production resource even when the environment is not in the mapping", () => {
    const partial = ProjectSettings.parse({ ...settings, environments: { production: settings.environments!.production! } });
    expect(run(model({ settings: partial, config: withEnv("staging", { bindings: [kv("00000000000000000000000000000003", true)] }) }))).toMatchObject([{ status: "fail", severity: "critical" }]);
  });

  // The id is not a literal: the binding may point at production's resource, so it cannot pass.
  it("is unknown, never pass, for a remote binding whose resource is not written literally", () => {
    const [r] = run(model({ config: withEnv("staging", { bindings: [{ type: "kv", name: "BOOKINGS", id: null, remote: true }] }) }));
    expect(r).toMatchObject({ subject: "staging.BOOKINGS", status: "unknown", severity: "critical", actions: [{ kind: "ask_user", actor: "user" }] });
  });

  // A pass says no production resource is the same one: that needs every production resource of the kind read. What
  // production does not show literally may itself hold a remote binding, so it is asked about too.
  it.each([
    ["a production environment whose own keys could not all be read", { unresolved: [{ key: "*", reason: "dynamic" }] }, ["production.*"]],
    ["a production environment whose KV list could not be read", { unresolved: [{ key: "kv_namespaces", reason: "dynamic" }] }, ["production.kv_namespaces"]],
    ["a production KV binding whose id is not a literal", { bindings: [{ type: "kv" as const, name: "BOOKINGS", id: null, remote: false }] }, []],
  ])("is unknown, never pass, with %s", (_, patch, hidden) => {
    const prod = withEnv("production", patch);
    const both = ProjectConfig.parse({ ...prod, environments: prod.environments.map((e) => (e.name === "staging" ? { ...e, bindings: [kv("00000000000000000000000000000002", true)] } : e)) });
    const rs = run(model({ config: both }));
    expect(rs).toMatchObject([{ subject: "staging.BOOKINGS", status: "unknown", actions: [{ kind: "ask_user" }] }, ...hidden.map((subject) => ({ subject, status: "unknown", severity: "critical" }))]);
  });

  // Only KV, D1 and R2 resources are read and compared: a pass for another kind would claim a comparison nothing made.
  it("is unknown, never pass, for a remote binding of a kind whose resources are not compared (Vectorize)", () => {
    const vec = (remote: boolean) => ({ type: "other" as const, name: "VEC", config_key: "vectorize", remote });
    const prod = withEnv("production", { bindings: [vec(false)] });
    const both = ProjectConfig.parse({ ...prod, environments: prod.environments.map((e) => (e.name === "staging" ? { ...e, bindings: [vec(true)] } : e)) });
    const rs = run(model({ config: both }));
    expect(rs).toMatchObject([{ subject: "staging.VEC", status: "unknown", severity: "critical", actions: [{ kind: "ask_user", actor: "user", why: { template: "remote_binding_kind_not_compared" } }] }]);
    expect(rs[0]?.message).not.toContain("no environment marked production uses the same resource");
  });

  // Decision 16: an Action names its binding by position, not by name. Two remote bindings of one environment give two
  // Actions that each say which binding they are about, and untrusted[] lists the names they point at.
  const unsetStaging = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "main", deployed: false } } });
  it.each([
    ["remote_binding_flag_unknown", (name: string, id: string) => ({ type: "kv" as const, name, id, remote: null }), settings],
    ["remote_binding_kind_not_compared", (name: string) => ({ type: "other" as const, name, config_key: "vectorize", remote: true }), settings],
    ["remote_binding_resource_unknown", (name: string) => ({ type: "kv" as const, name, id: null, remote: true }), settings],
    ["remote_binding_production_unknown", (name: string, id: string) => ({ type: "kv" as const, name, id, remote: true }), unsetStaging],
  ] as const)("%s names which of two remote bindings it is about", (template, binding, s) => {
    const m = model({ settings: s, config: withEnv("staging", { bindings: [binding("REMOTE_ONE", "00000000000000000000000000000002"), binding("REMOTE_TWO", "00000000000000000000000000000004")] }) });
    const ei = m.config!.environments.findIndex((e) => e.name === "staging");
    const actions = run(m).flatMap((r) => r.actions);
    expect(actions.map((a) => [a.why.template, a.why.params])).toEqual([0, 1].map((bi) => [template, { env_index: ei, env_binding_index: bi, config_path: `environments[${ei}].bindings[${bi}]` }]));
    expect(configUntrusted(m, [], actions)).toEqual(
      expect.arrayContaining([0, 1].map((bi) => ({ source: `wrangler.jsonc#environments[${ei}].bindings[${bi}].name`, provenance: "observed", text: ["REMOTE_ONE", "REMOTE_TWO"][bi] }))),
    );
  });

  // Two entries of one name in one environment (a readable, if invalid, config) share a subject: each keeps its Action.
  it("keeps one Action for each of two remote bindings of one name in one environment", () => {
    const flagUnknown = { type: "kv" as const, name: "TWICE", id: "00000000000000000000000000000002", remote: null };
    const m = model({ config: withEnv("staging", { bindings: [flagUnknown, flagUnknown] }) });
    const ei = m.config!.environments.findIndex((e) => e.name === "staging");
    const merged = actionsOf(run(m));
    expect(merged.map((a) => a.why.params)).toEqual([0, 1].map((bi) => ({ env_index: ei, env_binding_index: bi, config_path: `environments[${ei}].bindings[${bi}]` })));
  });

  /** staging with one remote binding, production with one local binding. */
  const remoteBesideProd = (staging: Binding, prod: Binding) => {
    const p = withEnv("production", { bindings: [prod] });
    return ProjectConfig.parse({ ...p, environments: p.environments.map((e) => (e.name === "staging" ? { ...e, bindings: [staging] } : e)) });
  };

  const withTopBinding = (c: ProjectConfig, binding: Binding) => ProjectConfig.parse({
    ...c,
    environments: c.environments.map((e) => ({ ...e, account_id_hash: null, ...(e.name === "default" ? { bindings: [binding] } : {}) })),
  });
  const { default: top, ...onlyNamed } = settings.environments!;
  const withUnmappedTop = ProjectSettings.parse({ ...settings, environments: onlyNamed });
  const withOtherTop = ProjectSettings.parse({ ...settings, environments: { ...onlyNamed, default: { ...top, account: "other" } } });

  const namedBucket = (bucket_name: string, remote: boolean): Binding => ({ type: "r2", name: "FILES", bucket_name, jurisdiction: "default", remote });
  const namedDatabase = (database_name: string, remote: boolean): Binding => ({ type: "d1", name: "DB", database_id: null, database_name, migrations_dir: null, remote });

  it.each([["R2", namedBucket], ["D1", namedDatabase]] as const)("fails for a remote %s resource shared with production despite a third environment on an unknown account", (_, named) => {
    const prod = named("production-resource", false);
    const config = withTopBinding(remoteBesideProd(named("production-resource", true), prod), prod);
    for (const settings of [withUnmappedTop, withOtherTop]) {
      expect(run(model({ config, settings }))).toMatchObject([{ status: "fail", severity: "critical", actions: [] }]);
    }
  });

  it.each([["R2", namedBucket], ["D1", namedDatabase]] as const)("passes different %s names even if a third environment may use the production resource", (_, named) => {
    const prod = named("production-resource", false);
    const config = withTopBinding(remoteBesideProd(named("staging-resource", true), prod), prod);
    expect(run(model({ config, settings: withUnmappedTop }))).toMatchObject([{ status: "pass", actions: [] }]);
  });

  it("fails for a same-account D1 pair written by name even with a nameless ID elsewhere in the config", () => {
    const prod = namedDatabase("app", false);
    const config = withTopBinding(remoteBesideProd(namedDatabase("app", true), prod), {
      type: "d1", name: "OTHER_DB", database_id: "00000000-0000-0000-0000-0000000000a1", database_name: null, migrations_dir: null, remote: false,
    });
    expect(run(model({ config }))).toMatchObject([{ status: "fail", severity: "critical" }]);
  });

  it("keeps a remote D1 binding written by name unknown against production's explicit ID (stale names do not prove identity)", () => {
    const d1 = (database_id: string | null, remote: boolean) => ({ type: "d1" as const, name: "DB", database_id, database_name: "app", migrations_dir: null, remote });
    const U1 = "00000000-0000-0000-0000-0000000000a1";
    expect(run(model({ config: remoteBesideProd(d1(null, true), d1(U1, false)) }))).toMatchObject([{ subject: "staging.DB", status: "unknown", severity: "critical", actions: [{ why: { template: "remote_binding_resource_unknown" } }] }]);
    expect(run(model({ config: remoteBesideProd(d1("00000000-0000-0000-0000-0000000000a2", true), d1(U1, false)) }))).toMatchObject([{ status: "pass" }]);
  });

  it("does not take a D1 database of one name on another account for production's", () => {
    const c = fromConfigTs(`export default {
  name: "example-app",
  account_id: "account-a",
  d1_databases: [{ binding: "DB", database_name: "app", database_id: "00000000-0000-0000-0000-0000000000a1" }],
  env: { staging: { account_id: "account-b", d1_databases: [{ binding: "DB", database_name: "app", remote: true }] } },
};`);
    const s = ProjectSettings.parse({ ...settings, environments: { default: { account: "main", deployed: true, production: true }, staging: { account: "other", deployed: false, production: false } } });
    expect(run(model({ config: c, settings: s }))).toMatchObject([{ subject: "staging.DB", status: "pass" }]);
  });

  it("is unknown, never fail or pass, for a D1 name on an account not known to be production's or another", () => {
    const d1 = (database_id: string | null, remote: boolean) => ({ type: "d1" as const, name: "DB", database_id, database_name: "app", migrations_dir: null, remote });
    // staging's label is not production's, and no account_id says whether the two labels are one account.
    const other = ProjectSettings.parse({ ...settings, environments: { ...settings.environments, staging: { account: "other", deployed: false, production: false } } });
    const [r] = run(model({ settings: other, config: remoteBesideProd(d1(null, true), d1("00000000-0000-0000-0000-0000000000a1", false)) }));
    expect(r).toMatchObject({ subject: "staging.DB", status: "unknown", severity: "critical", actions: [{ why: { template: "remote_binding_resource_unknown" } }] });
    expect(r?.actions[0]?.done_when).toContain("account_id");
  });

  it("does not take R2 buckets of one name in two jurisdictions for one resource", () => {
    const r2 = (jurisdiction: string | null, remote: boolean) => ({ type: "r2" as const, name: "FILES", bucket_name: "assets", jurisdiction, remote });
    expect(run(model({ config: remoteBesideProd(r2("eu", true), r2("default", false)) }))).toMatchObject([{ status: "pass" }]);
    expect(run(model({ config: remoteBesideProd(r2("default", true), r2("default", false)) }))).toMatchObject([{ status: "fail" }]);
    expect(run(model({ config: remoteBesideProd(r2(null, true), r2("default", false)) }))).toMatchObject([{ status: "unknown", actions: [{ why: { template: "remote_binding_resource_unknown" } }] }]);
  });

  it("does not take an empty ID for a resource on either side", () => {
    expect(run(model({ config: remoteBesideProd(kv("", true), kv("", false)) }))).toMatchObject([{ status: "unknown" }]);
    expect(run(model({ config: remoteBesideProd(kv("00000000000000000000000000000002", true), kv("", false)) }))).toMatchObject([{ status: "unknown" }]);
  });

  it("gives two unnamed bindings of one type different subjects", () => {
    const b = (key: string) => ({ type: "other" as const, name: null, config_key: key, remote: true });
    const subjects = run(model({ config: withEnv("staging", { bindings: [b("a"), b("b")] }) })).map((r) => r.subject);
    expect(new Set(subjects).size).toBe(2);
  });
});

// A cloudflare.config.ts read by the parser child's own reader and normalized, then given to the rule and to attest. The
// spread may set `remote: true` and production's id, so the staging binding is neither local nor known.
describe("a binding entry with a spread, from cloudflare.config.ts to the rule and to attest", () => {
  const OBL = "OBL-single-winner-0001";
  // Through the schema, as a stored snapshot is read back: a flag that is not known must still parse.
  const configOf = (staging: string, other = "") =>
    fromConfigTs(`const shared = { id: "00000000000000000000000000000003", remote: true };
export default {
  name: "example-app",
  kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000001" }],
  env: {
    staging: { ${other} kv_namespaces: [${staging}] },
    production: { kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000003" }] },
  },
};`);
  const staging = (c: ProjectConfig) => c.environments.find((e) => e.name === "staging")!;

  it("reads the flag as not known, and the rule asks once instead of saying nothing", () => {
    const c = configOf('{ ...shared, binding: "BOOKINGS" }');
    expect(staging(c).bindings).toEqual([{ type: "kv", name: "BOOKINGS", id: null, remote: null }]);
    const rs = run(model({ config: c }));
    expect(rs).toMatchObject([{ subject: "staging.BOOKINGS", status: "unknown", severity: "critical", actions: [{ kind: "ask_user", actor: "user" }] }]);
  });

  it("asks about an entry that lost its name to the spread, which never becomes a binding", () => {
    const c = configOf('{ binding: "BOOKINGS", ...shared }');
    expect(staging(c).bindings).toEqual([]);
    expect(run(model({ config: c }))).toMatchObject([{ subject: "staging.kv_namespaces", status: "unknown", severity: "critical", actions: [{ kind: "ask_user", actor: "user" }] }]);
  });

  it("asks once about an entry whose resource the spread hides, though its remote flag is written after it", () => {
    const c = configOf('{ ...shared, binding: "BOOKINGS", remote: true }');
    expect(run(model({ config: c }))).toMatchObject([{ subject: "staging.BOOKINGS", status: "unknown", actions: [{ why: { template: "remote_binding_resource_unknown" } }] }]);
  });

  it("still asks about another entry of the same list that never became a binding", () => {
    const c = configOf('{ ...shared, binding: "BOOKINGS", remote: true }, { ...shared }');
    expect(run(model({ config: c })).map((r) => [r.subject, r.status, r.actions[0]?.why.template])).toEqual([
      ["staging.BOOKINGS", "unknown", "remote_binding_resource_unknown"],
      ["staging.kv_namespaces", "unknown", "remote_binding_unread"],
    ]);
  });

  it("asks about a D1 entry whose database_id a spread may set, though its name and remote flag are written after it", () => {
    const c = fromConfigTs(`const prodDb = { database_name: "prod-db", database_id: "00000000-0000-0000-0000-0000000000a1" };
export default {
  name: "example-app",
  env: {
    staging: { d1_databases: [{ ...prodDb, binding: "DB", database_name: "staging-db", remote: true }] },
    production: { d1_databases: [{ binding: "DB", database_name: "prod-db", database_id: "00000000-0000-0000-0000-0000000000a1" }] },
  },
};`);
    expect(run(model({ config: c }))).toMatchObject([{ subject: "staging.DB", status: "unknown", severity: "critical", actions: [{ why: { template: "remote_binding_resource_unknown" } }] }]);
  });

  it("asks about a service binding entry with a spread, which may be remote and call production's Worker", () => {
    const c = fromConfigTs(`const s = { service: "prod-api", remote: true };
export default { name: "example-app", env: { staging: { services: [{ ...s, binding: "API" }] }, production: { kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000003" }] } } };`);
    expect(run(model({ config: c }))).toMatchObject([
      { subject: "staging.services", status: "unknown", severity: "critical", actions: [{ kind: "ask_user", actor: "user", why: { template: "remote_binding_unread" } }] },
    ]);
    expect(remoteRefusal(model({ config: c }), [], new Set(), OBL)?.infos).toEqual([expect.objectContaining({ code: "E_REMOTE_BINDING" })]);
  });

  it("reads a remote flag written after the spread", () => {
    const c = configOf('{ ...shared, binding: "BOOKINGS", id: "00000000000000000000000000000002", remote: false }');
    expect(staging(c).bindings).toEqual([{ type: "kv", name: "BOOKINGS", id: "00000000000000000000000000000002", remote: false }]);
  });

  it("says nothing for a spread in an entry of a kind that cannot be remote (a Workflow)", () => {
    const c = configOf('{ binding: "BOOKINGS", id: "00000000000000000000000000000002" }', 'workflows: [{ ...shared, binding: "FLOW" }],');
    expect(staging(c).bindings).toContainEqual({ type: "other", name: "FLOW", config_key: "workflows", remote: false });
    expect(run(model({ config: c }))).toEqual([]);
  });

  it("is refused by attest, which reads a flag that is not known as one that may be remote", () => {
    const c = configOf('{ ...shared, binding: "BOOKINGS" }');
    expect(remoteRefusal(model({ config: c }), [], new Set(), OBL)?.infos).toEqual([expect.objectContaining({ code: "E_REMOTE_BINDING", got: "config_unresolved" })]);
    // Without the computed parts listed, only the binding's own flag is left to say it may be remote.
    const bare = { ...c, dynamic: [], environments: c.environments.map((e) => ({ ...e, unresolved: [] })) };
    expect(remoteRefusal(model({ config: bare }), [], new Set(), OBL)?.infos).toEqual([
      expect.objectContaining({ code: "E_REMOTE_BINDING", path: "cloudflare.config.ts#env.staging.kv_namespaces", expected: expect.stringContaining("cannot tell"), got: "BOOKINGS" }),
      // The spread may set the namespace ID too: the line cannot show the target (decision 20).
      expect.objectContaining({ code: "E_REMOTE_BINDING", path: "cloudflare.config.ts#env.staging.kv_namespaces", got: "not_shown_in_full" }),
    ]);
  });
});

// A spread or a computed name in the env map hides whole environments, and any of them may hold a remote binding to a
// production resource (here a `dev` marked not production in flareplan.yaml): the rule asks once instead of saying
// nothing, and attest refuses.
describe("an env map with a spread or a computed name, from cloudflare.config.ts to the rule and to attest", () => {
  const PROD = "00000000000000000000000000000003";
  const dev = `{ kv_namespaces: [{ binding: "BOOKINGS", id: "${PROD}", remote: true }] }`;
  it.each([
    ["a spread", `const extra = { dev: ${dev} };`, "...extra,"],
    ["a computed name", 'const n = "dev";', `[n]: ${dev},`],
  ])("is unknown, critical, with an ask_user action for %s", (_, head, entry) => {
    const c = fromConfigTs(`${head}
export default {
  name: "example-app",
  kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000001" }],
  env: {
    ${entry}
    staging: { kv_namespaces: [{ binding: "BOOKINGS", id: "00000000000000000000000000000002" }] },
    production: { kv_namespaces: [{ binding: "BOOKINGS", id: "${PROD}" }] },
  },
};`);
    const m = model({ config: c, settings: ProjectSettings.parse({ ...settings, environments: { ...settings.environments, dev: { account: "main", deployed: false, production: false } } }) });
    expect(run(m)).toMatchObject([
      { subject: "default.env", status: "unknown", severity: "critical", actions: [{ kind: "ask_user", actor: "user", why: { template: "remote_binding_unread" } }] },
    ]);
    expect(remoteRefusal(m, [], new Set(), "OBL-single-winner-0001")?.infos).toEqual([expect.objectContaining({ code: "E_REMOTE_BINDING", got: "config_unresolved" })]);
  });
});

// The env map is read in each environment: an unread one gets its own Action there, not one shared by every environment.
it("gives the unread env maps of two environments an Action each", () => {
  const c = fromConfigTs(`const extra = { dev: { kv_namespaces: [] } };
export default {
  name: "example-app",
  env: {
    ...extra,
    staging: { env: { ...extra } },
  },
};`);
  const unread = actionsOf(run(model({ config: c }))).filter((a) => a.why.template === "remote_binding_unread");
  expect(unread.map((a) => a.why.params.config_path).sort()).toEqual(["env", "environments[1].env"]);
});

it("does not reuse a version 6 pass for a remote D1 name that could match a production ID", async () => {
  const config = fromConfigTs(`export default {
    name: "example-app",
    env: {
      staging: { d1_databases: [{ binding: "DB", database_name: "orders", remote: true }] },
      production: { d1_databases: [{ binding: "DB", database_name: "former-name", database_id: "00000000-0000-0000-0000-0000000000a1" }] }
    }
  };`);
  const m = model({ config });
  const entries = new Map<string, CheckResult[]>();
  const cache: CheckCache = {
    get: async (_id, digest) => entries.get(digest) ?? null,
    put: async (_id, digest, results) => void entries.set(digest, results),
  };
  const v6 = {
    ...bindingRemoteToProd,
    version: 6,
    evaluate: () => run(m).map((r) => ({ ...r, status: "pass" as const, severity: "info" as const, message: "The configured names differ.", actions: [] })),
  };
  const [old] = await runChecks(m, [v6], cache);
  expect(old?.status).toBe("pass");
  expect(await runChecks(m, [bindingRemoteToProd], cache)).toMatchObject([
    { subject: "staging.DB", status: "unknown", reused: false, actions: [{ done_when: expect.stringContaining("database_id") }] },
  ]);
});
