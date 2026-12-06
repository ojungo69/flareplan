import { describe, expect, it } from "vitest";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { actionsOf } from "../../src/core/actions.ts";
import { envResourceMapping } from "../../src/rules/env-resource-mapping.ts";
import { model, settings, settingsUnmapped, withEnv } from "./deterministic-model.ts";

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
    const r2 = { type: "r2" as const, name: "FILES", bucket_name: "example-bucket", remote: false };
    const results = run({ config: withEnv("staging", (e) => ({ bindings: [...e.bindings, d1, r2, { ...r2, name: "OTHER", bucket_name: "example-other" }] })) });
    expect(results.map((r) => r.status)).toEqual(["fail", "fail"]);
  });

  it("is silent without a config", () => {
    expect(run({ config: null })).toEqual([]);
  });

  it("treats an empty environments map as no mapping: unknown with ask_user", () => {
    const empty = ProjectSettings.parse({ ...settings, environments: {} });
    expect(run({ config: sharedKv, settings: empty })).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user" }] }]);
  });
});
