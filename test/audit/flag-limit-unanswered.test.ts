// Audit: never report a pass that was not established; `unknown` is never a pass (AGENTS.md honesty rules).
// kv.flag-propagation passes when a flag read "fits the requirement's propagation limit". It reads the limit as
// `typeof max_propagation_seconds === "number"` (src/rules/kv-flag-propagation.ts:103-104), so an unanswered limit
// (undefined: requirementQuestions still asks Q-max-propagation-seconds) is treated like "no limit" (null), and any
// reviewed passing measurement passes it: a one-hour bound passes a kill switch whose limit nobody has stated yet.
import { describe, expect, it } from "vitest";
import type { Model } from "../../src/core/schema/model.ts";
import { requirementQuestions } from "../../src/protocol/requirements.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import { heuristicModel, withProof } from "../rules/heuristic-model.ts";

const KEY = "kv.flag-read:src/flags.ts#isKilled";

/** The flag-short model with a catalog capability and the given limit; the flag's file is in the scan. */
function modelWith(limit: number | null | undefined): Model {
  const m = heuristicModel("flag-short");
  const req = m.requirements[0]!;
  const semantics = { ...req.input.semantics };
  if (limit === undefined) delete semantics.max_propagation_seconds;
  else semantics.max_propagation_seconds = limit;
  const code = {
    ...m.code,
    files: [...m.code.files, { path: "src/flags.ts", digest: `sha256:${"7".repeat(64)}` as const }],
    scope: { ...m.code.scope, examined: [...m.code.scope.examined, "src/flags.ts"] },
  };
  return { ...m, code, requirements: [{ ...req, input: { ...req.input, capabilities: ["key-value"], semantics } }] };
}

/** A strong, current run of a reviewed propagation test that allowed one hour. */
const hourLongProof = (m: Model) => withProof(m, { kind: "propagation-measure", subject: KEY, reviewedByHuman: true, maxSeconds: 3600 });

describe("kv.flag-propagation with the requirement's limit not yet answered", () => {
  it("does not pass a flag read against a limit nobody has stated", () => {
    // Controls: a stated short limit fails, an explicit "none" passes, and the unanswered limit is still an open question.
    expect(kvFlagPropagation.evaluate(hourLongProof(modelWith(30))).map((r) => r.status)).toEqual(["fail"]);
    expect(kvFlagPropagation.evaluate(hourLongProof(modelWith(null))).map((r) => r.status)).toEqual(["pass"]);
    const unanswered = modelWith(undefined);
    expect(requirementQuestions(unanswered.requirements[0]!).map((a) => a.why.params.field)).toContain("max_propagation_seconds");

    const [r] = kvFlagPropagation.evaluate(hourLongProof(unanswered));
    expect(r?.subject).toBe(KEY);
    // The honest behaviour: whether the flag fits the requirement's limit is not established while the limit is unknown.
    expect(r?.status).not.toBe("pass");
  });

  it("keeps asking for the limit while the registered test fails", () => {
    const failed = withProof(modelWith(undefined), { kind: "propagation-measure", subject: KEY, reviewedByHuman: true, maxSeconds: 3600, status: "failed" });
    const [r] = kvFlagPropagation.evaluate(failed);
    expect(r?.status).toBe("fail");
    // The run is to be fixed and attested again, and the limit is still the person's to state.
    expect(r!.actions.some((a) => a.do.argv[1] === "attest")).toBe(true);
    expect(r!.actions.map((a) => a.why.params.field)).toContain("max_propagation_seconds");
  });
});
