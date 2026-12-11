import { expect, it } from "vitest";
import { actionsOf } from "../../src/core/actions.ts";
import { type CheckCache, runChecks } from "../../src/core/engine.ts";
import { ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { ALL_RULES } from "../../src/rules/index.ts";
import { codeUsing, config, model, settings } from "../rules/deterministic-model.ts";

const memory = (): CheckCache => {
  const m = new Map<string, Awaited<ReturnType<CheckCache["get"]>>>();
  return { get: async (rule, d) => m.get(`${rule}\0${d}`) ?? null, put: async (rule, d, r) => void m.set(`${rule}\0${d}`, r) };
};

// Decision 16: an Action names its config entry by position (why.params). actionsOf merges Actions of one ID, so an ID
// seeded with a subject that names two entries would keep the first entry's position only. Subjects collide here in
// all three ways: the top level against an environment the config names "default", names that join to one subject
// (staging + eu.KEY and staging.eu + KEY), and two entries of one name in one environment.
it("gives Actions of one ID the same params on a config whose subjects collide", async () => {
  const [top, staging, production] = config.environments;
  const remote = (name: string) => ({ type: "kv" as const, name, id: "00000000000000000000000000000009", remote: null });
  const doBinding = (name: string) => ({ type: "durable_object" as const, name, class_name: "Missing", script_name: null });
  const secretVar = (name: string) => ({ type: "var" as const, name, kept_value: null, value_type: "string" as const, length: 40 });
  const unreadKv = { key: "kv_namespaces", reason: "contains a value that is not a literal" };
  const cfg = ProjectConfig.parse({
    ...config,
    environments: [
      { ...top!, bindings: [...top!.bindings, remote("DUP"), remote("DUP"), doBinding("TWICE"), doBinding("TWICE"), secretVar("API_TOKEN"), secretVar("API_TOKEN")], unresolved: [...top!.unresolved, unreadKv] },
      { ...staging!, bindings: [...staging!.bindings, remote("eu.R"), doBinding("eu.D"), secretVar("eu.X_TOKEN")] },
      production!,
      { ...staging!, name: "staging.eu", bindings: [...staging!.bindings, remote("R"), doBinding("D"), secretVar("X_TOKEN")] },
      { ...staging!, name: "default", bindings: [...staging!.bindings, remote("DUP"), doBinding("TWICE"), secretVar("API_TOKEN")], unresolved: [...staging!.unresolved, unreadKv] },
    ],
  });
  // Both environments named "default" map to an account other than the snapshot's, so each has an account Action.
  const envs = settings.environments!;
  const s = ProjectSettings.parse({ ...settings, environments: { ...envs, default: { ...envs.default!, account: "other" } } });
  const results = await runChecks(model({ config: cfg, settings: s, code: codeUsing(["X", "eu.KEY", "KEY"]) }), ALL_RULES, memory());
  // Control: results of one subject carry Actions about different entries.
  for (const subject of ["default.account", "default.X", "staging.eu.KEY", "staging.eu.R", "staging.eu.D", "staging.eu.X_TOKEN", "default.kv_namespaces", "default.DUP", "default.TWICE", "default.API_TOKEN"]) {
    const params = results.filter((r) => r.subject === subject).flatMap((r) => r.actions.map((a) => JSON.stringify(a.why.params)));
    expect(new Set(params).size, subject).toBeGreaterThan(1);
  }
  const all = results.flatMap((r) => r.actions);
  // Any two Actions of one ID ask about one entry...
  for (const same of Map.groupBy(all, (a) => a.id).values()) {
    for (const a of same) expect(a.why.params, `${a.why.template} ${a.id}`).toEqual(same[0]!.why.params);
  }
  // ...so actionsOf, which keeps the first Action of an ID (and of a piece of work), loses no entry's question.
  const kept = new Set(actionsOf(results).map((a) => JSON.stringify(a.why)));
  for (const a of all) expect(kept.has(JSON.stringify(a.why)), `${a.why.template} ${a.id}`).toBe(true);
});
