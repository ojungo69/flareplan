import { describe, expect, it } from "vitest";
import type { Model } from "../../src/core/schema/model.ts";
import { doClassDeclaration } from "../../src/rules/do-class-declaration.ts";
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
    const [r] = doClassDeclaration.evaluate(withScript(""));
    expect(r).toMatchObject({ status: "unknown", actions: [{ why: { template: "do_script_unresolved" } }] });
    expect(r!.actions[0]!.done_when).toMatch(/script_name/);
    // Controls: another Worker's class is not checked, and this Worker's undeclared class is.
    expect(doClassDeclaration.evaluate(withScript("other-worker"))).toEqual([]);
    expect(doClassDeclaration.evaluate(withScript(null)).map((x) => x.status)).not.toEqual([]);
  });
});
