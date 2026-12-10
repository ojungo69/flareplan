import { describe, expect, it } from "vitest";
import type { Model } from "../../src/core/schema/model.ts";
import { requirementQuestions } from "../../src/protocol/requirements.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import { heuristicModel, withProof } from "./heuristic-model.ts";

const KEY = "kv.flag-read:src/flags.ts#isKilled";

/** The flag-short model whose requirement links the flag read, with the given capabilities and no stated limit. */
function unanswered(capabilities: string[]): Model {
  const m = heuristicModel("flag-short");
  const req = m.requirements[0]!;
  const semantics = { ...req.input.semantics };
  delete semantics.max_propagation_seconds;
  const code = {
    ...m.code,
    files: [...m.code.files, { path: "src/flags.ts", digest: `sha256:${"7".repeat(64)}` as const }],
    scope: { ...m.code.scope, examined: [...m.code.scope.examined, "src/flags.ts"] },
  };
  return { ...m, code, requirements: [{ ...req, input: { ...req.input, capabilities, semantics } }] };
}

const hourLongProof = (m: Model) => withProof(m, { kind: "propagation-measure", subject: KEY, reviewedByHuman: true, maxSeconds: 3600 });

describe("kv.flag-propagation with a linked requirement that states no limit", () => {
  it("does not pass, and asks for the limit, whatever capabilities the requirement names", () => {
    const m = unanswered([]);
    // Control: the requirement's capabilities alone do not make requirementQuestions ask for the limit.
    expect(requirementQuestions(m.requirements[0]!).map((a) => a.why.params.field)).not.toContain("max_propagation_seconds");
    const [r] = kvFlagPropagation.evaluate(hourLongProof(m));
    expect(r?.subject).toBe(KEY);
    // A linked requirement without a limit is not "no limit" (null): whether the flag fits it is not established.
    expect(r?.status).not.toBe("pass");
    const ask = r?.actions.find((a) => a.why.template === "requirement_semantics_missing");
    expect(ask?.why.params).toMatchObject({ requirement: m.requirements[0]!.id, field: "max_propagation_seconds" });
    expect(ask?.do.argv).toEqual(["flareplan", "req", "answer", m.requirements[0]!.id, "Q-max-propagation-seconds", "--value", "<seconds, or none>"]);
  });
});
