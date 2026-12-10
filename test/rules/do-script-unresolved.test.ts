import { describe, expect, it } from "vitest";
import type { Model } from "../../src/core/schema/model.ts";
import { actionsOf } from "../../src/core/actions.ts";
import { doClassDeclaration, doClassUntrusted } from "../../src/rules/do-class-declaration.ts";
import { heuristicModel } from "./heuristic-model.ts";

/** The do-undeclared model with its Durable Object binding's script_name set to `script`. */
function withScript(script: string | null): Model {
  const m = heuristicModel("do-undeclared");
  const environments = m.config!.environments.map((env) => ({
    ...env,
    bindings: env.bindings.map((b) => (b.type === "durable_object" ? { ...b, script_name: script } : b)),
  }));
  return { ...m, config: { ...m.config!, environments } };
}

// "" is a script_name the config does not write as the entry's own key (a spread, a __proto__ key, a non-string
// value): the binding may name another Worker's class or this Worker's, which must be declared here.
describe("do.class-declaration with a script_name the config does not state literally", () => {
  it("is unknown and asks for the binding to be written literally, not silent like another Worker's class", () => {
    const m = withScript("");
    const [r] = doClassDeclaration.evaluate(m);
    expect(r).toMatchObject({ status: "unknown", actions: [{ why: { template: "do_script_unresolved" } }] });
    // A literal "" reads the same, so the way out asks for a non-empty name.
    expect(r!.actions[0]!.done_when).toMatch(/script_name, if any, as a non-empty string/);
    // The binding is named by its place in the config; its name and the environment's go to untrusted[] only.
    const binding = m.config!.environments[0]!.bindings.find((b) => b.type === "durable_object")!;
    expect(r!.subject).toMatch(/^(environments\[\d+\]\.)?durable_objects\.bindings\[\d+\]$/);
    expect(`${r!.subject} ${r!.message} ${JSON.stringify(r!.evidence)}`).not.toContain(binding.name);
    expect(doClassUntrusted(m, r!.actions).map((u) => u.text)).toContain(binding.name);
    // Controls: another Worker's class is not checked, and this Worker's undeclared class is.
    expect(doClassDeclaration.evaluate(withScript("other-worker"))).toEqual([]);
    expect(doClassDeclaration.evaluate(withScript(null)).map((x) => x.status)).not.toEqual([]);
  });

  it("keeps one Action per binding when two bindings in one environment share a name", () => {
    const m = withScript("");
    const env = m.config!.environments[0]!;
    const binding = env.bindings.find((b) => b.type === "durable_object")!;
    const twin = { ...binding, raw_index: (binding.raw_index ?? 0) + 1 };
    const twins = { ...m, config: { ...m.config!, environments: [{ ...env, bindings: [...env.bindings, twin] }, ...m.config!.environments.slice(1)] } };
    const results = doClassDeclaration.evaluate(twins);
    expect(results.map((r) => r.subject)).toHaveLength(2);
    // Merged by ID, the second binding's place would be lost from the Action and from untrusted[].
    const actions = actionsOf(results);
    expect(actions.map((a) => a.why.params.config_path).sort()).toEqual(results.map((r) => r.subject).sort());
  });
});
