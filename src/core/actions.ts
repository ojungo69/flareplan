import { makeId } from "./ids.ts";
import { Action, type ActionKind } from "./schema/actions.ts";
import type { CheckResult } from "./schema/records.ts";

export interface ActionSpec {
  kind: ActionKind;
  actor: Action["actor"];
  blocking?: string[];
  /** A tool-owned template name; external text never goes into an Action (spec §13.2). */
  template: string;
  params?: Action["why"]["params"];
  /** The CLI words after "flareplan". */
  argv: string[];
  doneWhen: string;
  options?: string[];
}

/** `subject` salts the ID, so the same kind of action about the same thing keeps one ID across runs. */
export function makeAction(subject: string, spec: ActionSpec): Action {
  return Action.parse({
    id: makeId("ACT", spec.kind.replaceAll("_", "-"), subject),
    kind: spec.kind,
    actor: spec.actor,
    blocking: spec.blocking ?? [],
    why: { template: spec.template, params: spec.params ?? {} },
    do: { argv: ["flareplan", ...spec.argv] },
    ...(spec.options ? { options: spec.options } : {}),
    done_when: spec.doneWhen,
    attempts: 0,
  });
}

/** The actions of all results, once each. */
export function actionsOf(results: readonly CheckResult[]): Action[] {
  const byId = new Map<string, Action>();
  for (const a of results.flatMap((r) => r.actions)) if (!byId.has(a.id)) byId.set(a.id, a);
  return [...byId.values()];
}

/** The command that creates the state root; the fix for any command run where flareplan.yaml does not exist yet. */
export const NOT_INITIALIZED = makeAction("not-initialized", {
  kind: "ask_user",
  actor: "either",
  template: "state_root_missing",
  argv: ["init"],
  doneWhen: "flareplan.yaml exists in the state root",
});
