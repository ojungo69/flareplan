// Audit: an incomplete code scan never means absent (AGENTS.md honesty rules). Three heuristic rules judge a
// requirement only through the code facts the scan produced: kv.atomic-requirement returns nothing when there is no
// kv.read-then-write fact (src/rules/kv-atomic-requirement.ts:26), and d1.check-then-act and kv.flag-propagation
// loop over their facts only (src/rules/d1-check-then-act.ts:25, src/rules/kv-flag-propagation.ts:100). When the file
// a requirement links to could not be examined, its fail disappears instead of becoming unknown.
// The end-to-end form of the KV case (check says done, exit 0) is test/audit/degrade-code-scan.test.ts.
import { describe, expect, it } from "vitest";
import type { Model } from "../../src/core/schema/model.ts";
import { nextActions } from "../../src/protocol/next.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { kvAtomicRequirement } from "../../src/rules/kv-atomic-requirement.ts";
import { kvFlagPropagation } from "../../src/rules/kv-flag-propagation.ts";
import type { Rule } from "../../src/rules/types.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";

/** The model as the scan reports it when `file` would not parse: no facts or digest from it, and a scope gap naming it. */
const unexamined = (m: Model, file: string): Model => ({
  ...m,
  code: {
    ...m.code,
    facts: m.code.facts.filter((f) => !f.key.includes(`:${file}#`)),
    files: m.code.files.filter((f) => f.path !== file),
    scope: { examined: m.code.scope.examined.filter((p) => p !== file), not_examined: [...m.code.scope.not_examined, { item: file, reason: "unsupported_syntax" }] },
  },
});

describe("a requirement linked to code in a file the scan could not examine", () => {
  it.each([
    ["kv-booking-linked", kvAtomicRequirement],
    ["d1-race-linked", d1CheckThenAct],
    ["flag-short", kvFlagPropagation],
  ] as [string, Rule][])("%s: the rule reports unknown, not nothing", (fixture, rule) => {
    const m = heuristicModel(fixture);
    const [req] = m.requirements;
    const key = req!.input.links!.code![0]!;
    const file = key.slice(key.indexOf(":") + 1, key.lastIndexOf("#"));
    const about = (results: ReturnType<Rule["evaluate"]>) => results.filter((r) => r.subject === key || r.subject === req!.id).map((r) => r.status);

    // Control: with the file examined, the linked code fails the requirement.
    expect(about(rule.evaluate(m))).toEqual(["fail"]);

    // The file could not be read: the scan says so, so nothing about the requirement is established.
    const degraded = unexamined(m, file);
    expect(degraded.code.scope.not_examined.map((n) => n.item)).toContain(file);
    expect(about(rule.evaluate(degraded))).toEqual(["unknown"]);
  });

  it.each([
    ["kv-booking-linked", kvAtomicRequirement],
    ["d1-race-linked", d1CheckThenAct],
    ["flag-short", kvFlagPropagation],
  ] as [string, Rule][])("%s: next --for the requirement lists the Action that resolves the unknown", (fixture, rule) => {
    const m = heuristicModel(fixture);
    const [req] = m.requirements;
    const key = req!.input.links!.code![0]!;
    const degraded = unexamined(m, key.slice(key.indexOf(":") + 1, key.lastIndexOf("#")));
    const results = rule.evaluate(degraded);
    const asked = results.flatMap((r) => r.actions).filter((a) => a.why.template === "code_not_examined");
    expect(asked).toHaveLength(1); // control: the unknown carries it
    const { waiting_on_user } = nextActions(degraded, results, { for: req!.id });
    expect(waiting_on_user.map((a) => a.id)).toContain(asked[0]!.id);
  });
});
