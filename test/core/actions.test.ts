import { describe, expect, it } from "vitest";
import { type ActionSpec, actionsOf, makeAction } from "../../src/core/actions.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";

const result = (...actions: ReturnType<typeof makeAction>[]) => ({ actions }) as unknown as CheckResult;
const spec: ActionSpec = { kind: "fetch_source", actor: "agent", template: "t", argv: ["sources", "sync"], doneWhen: "synced" };

describe("actionsOf", () => {
  it("unites the blocking lists of results that share one Action ID", () => {
    const a = makeAction("SF-x", { ...spec, blocking: ["DEC-1"] });
    const b = makeAction("SF-x", { ...spec, blocking: ["DEC-2"] });
    expect(a.id).toBe(b.id);
    const out = actionsOf([result(a), result(b)]);
    expect(out).toHaveLength(1);
    expect(out[0]!.blocking).toEqual(["DEC-1", "DEC-2"]);
    expect(a.blocking).toEqual(["DEC-1"]); // the inputs are not mutated
  });

  it("shows one Action when two subjects ask for the same command", () => {
    const a = makeAction("account:1", { ...spec, blocking: ["REQ-a"], doneWhen: "one" });
    const b = makeAction("account:2", { ...spec, blocking: ["REQ-b"], doneWhen: "two" });
    expect(a.id).not.toBe(b.id);
    const out = actionsOf([result(a), result(b)]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: a.id, blocking: ["REQ-a", "REQ-b"], done_when: "one; two" });
  });

  it("keeps Actions that run different commands apart", () => {
    const a = makeAction("s", spec);
    const b = makeAction("t", { ...spec, argv: ["sources", "other"] });
    expect(actionsOf([result(a, b)])).toHaveLength(2);
  });
});
