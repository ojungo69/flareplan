import { describe, expect, it } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { actionsOf } from "../../src/core/actions.ts";
import { envResourceMapping } from "../../src/rules/env-resource-mapping.ts";
import { type Binding, ProjectConfig } from "../../src/core/schema/config.ts";
import { config, model, settings, settingsUnmapped, withEnv } from "./deterministic-model.ts";

const sharedKv = withEnv("production", { bindings: [{ type: "kv", name: "BOOKINGS", id: "00000000000000000000000000000002", remote: false }] });
const run = (over: Parameters<typeof model>[0]) => envResourceMapping.evaluate(model(over));

describe("env.resource-mapping (spec §9.2)", () => {
  it("passes when no resource is shared between environments", () => {
    expect(run({})).toEqual([]);
  });

  it("fails when two environments share a KV namespace that shared_resources does not list", () => {
    const [r] = run({ config: sharedKv });
    expect(r).toMatchObject({ status: "fail", severity: "high", provenance: "observed", actions: [] });
    expect(r?.message).toContain("shared_resources in flareplan.yaml");
    expect(r?.message).not.toContain("00000000000000000000000000000002");
  });

  it("cites the config entry of every environment that shares the resource", () => {
    const [r] = run({ config: sharedKv });
    expect(r?.evidence).toEqual([
      { type: "config", file: "wrangler.jsonc", path: "env.staging.kv_namespaces" },
      { type: "config", file: "wrangler.jsonc", path: "env.production.kv_namespaces" },
    ]);
  });

  it("passes when shared_resources lists the binding for every environment that shares it", () => {
    const listed = ProjectSettings.parse({ ...settings, shared_resources: [{ binding: "BOOKINGS", envs: ["staging", "production"], reason: "example" }] });
    expect(run({ config: sharedKv, settings: listed })).toMatchObject([{ status: "pass", severity: "info" }]);
  });

  it("fails when the listing covers only some of the environments that share it", () => {
    const partial = ProjectSettings.parse({ ...settings, shared_resources: [{ binding: "BOOKINGS", envs: ["staging"], reason: "example" }] });
    expect(run({ config: sharedKv, settings: partial })).toMatchObject([{ status: "fail" }]);
  });

  it("is unknown with ask_user, and never fail, when flareplan.yaml has no environments", () => {
    const results = run({ config: sharedKv, settings: settingsUnmapped });
    expect(results).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", actor: "user" }] }]);
    expect(actionsOf(results)).toHaveLength(1);
  });

  it("compares D1 and R2 resources too, and ignores differing ones", () => {
    const d1 = { type: "d1" as const, name: "DB", database_id: "00000000-0000-0000-0000-000000000001", database_name: null, migrations_dir: null, remote: false };
    const r2 = { type: "r2" as const, name: "FILES", bucket_name: "example-bucket", jurisdiction: "default", remote: false };
    const results = run({ config: withEnv("staging", (e) => ({ bindings: [...e.bindings, d1, r2, { ...r2, name: "OTHER", bucket_name: "example-other" }] })) });
    expect(results.map((r) => r.status)).toEqual(["fail", "fail"]);
  });

  /** default and staging with their bindings replaced. */
  const pair = (d: Binding[], s: Binding[]) =>
    ProjectConfig.parse({ ...config, environments: config.environments.map((e) => (e.name === "default" ? { ...e, bindings: d } : e.name === "staging" ? { ...e, bindings: s } : e)) });
  const kv = (name: string, id: string) => ({ type: "kv" as const, name, id, remote: false });
  const d1 = (database_name: string | null, database_id: string | null) => ({ type: "d1" as const, name: "DB", database_id, database_name, migrations_dir: null, remote: false });
  const r2 = (jurisdiction: string) => ({ type: "r2" as const, name: "FILES", bucket_name: "assets", jurisdiction, remote: false });

  it("keeps a D1 pair unknown when one environment names an explicit ID and another gives only a name", () => {
    const U1 = "00000000-0000-0000-0000-0000000000a1";
    expect(run({ config: pair([d1("app", U1)], [d1("app", null)]) })).toMatchObject([{ status: "unknown", subject: "D1?:DB@default+staging", actions: [{ why: { template: "env_resource_database_unknown" } }] }]);
    // Two IDs: two databases, whatever name the config gives them.
    expect(run({ config: pair([d1("app", U1)], [d1("app", "00000000-0000-0000-0000-0000000000a2")]) })).toEqual([]);
  });

  // A D1 database name and an R2 bucket name are unique only within one account.
  describe("names on two accounts", () => {
    const U1 = "00000000-0000-0000-0000-0000000000a1";
    const [A, B] = [digestText("account-a"), digestText("account-b")];
    /** pair() with each environment's literal account_id (as its hash), and the flareplan.yaml label of staging. */
    const on = (d: Binding[], s: Binding[], accounts: [string | null, string | null]) =>
      ProjectConfig.parse({ ...pair(d, s), environments: pair(d, s).environments.map((e) => (e.name === "default" ? { ...e, account_id_hash: accounts[0] } : e.name === "staging" ? { ...e, account_id_hash: accounts[1] } : e)) });
    const stagingOn = (account: string | null) => {
      const { staging, ...rest } = settings.environments!;
      return ProjectSettings.parse({ ...settings, environments: account === null ? rest : { ...rest, staging: { ...staging!, account } } });
    };

    it("does not take a database or bucket on another account for the one of that name", () => {
      expect(run({ config: on([d1("app", U1)], [d1("app", null)], [A, B]) })).toEqual([]);
      expect(run({ config: on([d1("app", null)], [d1("app", null)], [A, B]) })).toEqual([]);
      expect(run({ config: on([r2("default")], [r2("default")], [A, B]) })).toEqual([]);
    });

    it("takes them for one resource on one account, by account_id or by one label", () => {
      expect(run({ config: on([d1("app", U1)], [d1("app", null)], [A, A]) })).toMatchObject([{ status: "unknown", subject: "D1?:DB@default+staging" }]);
      expect(run({ config: on([d1("app", null)], [d1("app", null)], [A, A]) })).toMatchObject([{ status: "fail" }]);
      expect(run({ config: on([r2("default")], [r2("default")], [null, null]) })).toMatchObject([{ status: "fail" }]);
      // An environment without account_id whose label another environment's account_id carries is on that account.
      expect(run({ config: on([d1("app", null)], [d1("app", null)], [A, null]) })).toMatchObject([{ status: "fail" }]);
    });

    it.each([
      { kind: "R2", binding: r2("default") },
      { kind: "D1", binding: d1("app", null) },
    ])("keeps definite $kind sharing alongside unresolved pairs", ({ kind, binding }) => {
      const three = pair([binding], [binding]);
      const config = ProjectConfig.parse({
        ...three,
        environments: three.environments.map((e) => ({ ...e, bindings: [binding], account_id_hash: null })),
      });
      const { default: top, ...sameLabel } = settings.environments!;
      for (const environments of [sameLabel, { ...sameLabel, default: { ...top, account: "other" } }]) {
        const results = run({ config, settings: ProjectSettings.parse({ ...settings, environments }) });
        expect(results).toHaveLength(3);
        expect(results).toEqual(expect.arrayContaining([
          expect.objectContaining({
            status: "fail",
            subject: `${kind}:${binding.name}@staging+production`,
            evidence: [expect.objectContaining({ path: expect.stringMatching(/^env\.staging\./) }), expect.objectContaining({ path: expect.stringMatching(/^env\.production\./) })],
          }),
          ...["staging", "production"].map((env) => expect.objectContaining({
            status: "unknown",
            subject: `${kind}?:${binding.name}@default+${env}`,
            actions: [expect.objectContaining({ why: expect.objectContaining({ template: "env_resource_account_unknown" }) })],
          })),
        ]));
      }
    });

    it("keeps D1 names on one account comparable when a third environment supplies an ID without a name", () => {
      const three = pair([d1(null, U1)], [d1("app", null)]);
      const config = ProjectConfig.parse({
        ...three,
        environments: three.environments.map((e) => e.name === "production" ? { ...e, bindings: [d1("app", null)] } : e),
      });
      expect(run({ config })).toMatchObject([
        { status: "fail", subject: "D1:DB@staging+production" },
        { status: "unknown", subject: "D1?:DB@default+staging" },
        { status: "unknown", subject: "D1?:DB@default+production" },
      ]);
    });

    it("asks, never fails, when a name may be one resource or two because an environment's account is not known", () => {
      const asked = (results: ReturnType<typeof run>) => {
        expect(results).toMatchObject([{ status: "unknown", severity: "high", actions: [{ kind: "ask_user", actor: "user", why: { template: "env_resource_account_unknown" } }] }]);
        expect(results[0]?.actions[0]?.done_when).toContain("account_id");
        return results[0];
      };
      // staging has no account_id and no label; under another label, it may or may not be on default's account.
      for (const s of [stagingOn(null), stagingOn("other")]) {
        expect(asked(run({ config: on([d1("app", U1)], [d1("app", null)], [A, null]), settings: s }))?.subject).toBe("D1?:DB@default+staging");
        asked(run({ config: on([r2("default")], [r2("default")], [null, null]), settings: s }));
      }
      // No account_id and no environments in flareplan.yaml: the first run of a new project.
      asked(run({ config: on([r2("default")], [r2("default")], [null, null]), settings: settingsUnmapped }));
      asked(run({ config: on([d1("app", null)], [d1("app", null)], [null, null]), settings: settingsUnmapped }));
      // A database ID is the same database on any account, and two IDs are two databases.
      expect(run({ config: on([d1("app", U1)], [d1(null, U1)], [A, B]), settings: stagingOn(null) })).toMatchObject([{ status: "fail" }]);
      expect(run({ config: on([d1("app", U1)], [d1("app", "00000000-0000-0000-0000-0000000000a2")], [A, null]), settings: stagingOn(null) })).toEqual([]);
    });
  });

  it("tells R2 buckets of the same name apart by jurisdiction", () => {
    expect(run({ config: pair([r2("default")], [r2("eu")]) })).toEqual([]);
    expect(run({ config: pair([r2("eu")], [r2("eu")]) })).toMatchObject([{ status: "fail" }]);
  });

  it("does not take an empty ID for a resource", () => {
    expect(run({ config: pair([kv("BOOKINGS", "")], [kv("BOOKINGS", "")]) })).toEqual([]);
  });

  it("keys each result by its resource, and lists sharing only for the binding that shares it", () => {
    const [X, Y] = ["0000000000000000000000000000000x", "0000000000000000000000000000000y"];
    const swapped = pair([kv("A", X), kv("B", Y)], [kv("A", Y), kv("B", X)]);
    const listed = ProjectSettings.parse({ ...settings, shared_resources: [{ binding: "A", envs: ["default", "staging"], reason: "example" }] });
    const results = run({ config: swapped, settings: listed });
    // A is not one resource in both environments, so listing A as shared lists neither of the two.
    expect(results.map((r) => [r.subject, r.status])).toEqual([
      ["KV:A@default,B@staging", "fail"],
      ["KV:A@staging,B@default", "fail"],
    ]);
    // An entry naming more environments than share the resource still lists it, when its binding points there in each.
    const broad = ProjectSettings.parse({ ...settings, shared_resources: [{ binding: "BOOKINGS", envs: ["default", "staging", "production"], reason: "example" }] });
    expect(run({ config: sharedKv, settings: broad })).toMatchObject([{ status: "pass" }]);
    // Two subjects, so two Action IDs (actionsOf may still merge them: they ask the same question).
    expect(new Set(run({ config: swapped, settings: settingsUnmapped }).flatMap((r) => r.actions.map((a) => a.id))).size).toBe(2);
  });

  it("is silent without a config", () => {
    expect(run({ config: null })).toEqual([]);
  });

  it("treats an empty environments map as no mapping: unknown with ask_user", () => {
    const empty = ProjectSettings.parse({ ...settings, environments: {} });
    expect(run({ config: sharedKv, settings: empty })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user" }] }]);
  });
});

it.each([null, "former-name"])("asks for the D1 ID when an ID binding's name is %s", (database_name) => {
  const id = { type: "d1" as const, name: "LIVE", database_id: "00000000-0000-0000-0000-0000000000a1", database_name, migrations_dir: null, remote: false };
  const named = { ...id, name: "STAGE", database_id: null, database_name: "orders" };
  const environments = config.environments.map((e) => ({ ...e, bindings: e.name === "production" ? [id] : e.name === "staging" ? [named] : [] }));
  expect(run({ config: { ...config, environments } })).toMatchObject([
    { status: "unknown", actions: [{ done_when: expect.stringContaining("database_id") }] },
  ]);
});

it("compares an omitted R2 jurisdiction with an explicit default after normalization", async () => {
  const { normalizeConfig } = await import("../../src/collect/config/normalize.ts");
  const binding = { binding: "FILES", bucket_name: "assets" };
  const value = { r2_buckets: [binding], env: { staging: { r2_buckets: [{ ...binding, jurisdiction: "default" }] } } };
  const m = model();
  const normalized = normalizeConfig({ value, dynamic: [], lineOf: () => null, errors: [] }, "wrangler.json", "wrangler-json", m.inheritance, digestText("config"));
  expect(run({ config: normalized })).toMatchObject([{ status: "fail", subject: "R2:FILES@default+staging" }]);
});
