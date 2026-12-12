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

export const workKey = (a: Action): string => JSON.stringify([a.kind, a.actor, a.do.argv, a.why]);

export const sameWork = (a: Action, b: Action): boolean => workKey(a) === workKey(b);

/** The actions of all results, once each. Equal IDs, and different IDs that ask for the same command, collapse into the first; their `blocking` lists are united. */
export function actionsOf(results: readonly CheckResult[]): Action[] {
  return mergeActions(results.flatMap((r) => r.actions));
}

/** Where among merged Actions `a` folds: the first of its ID or of its work, whichever comes first. */
function foldInto(byId: ReadonlyMap<string, number>, byWork: ReadonlyMap<string, number>, a: Action, wk = workKey(a)): number {
  const idHit = byId.get(a.id);
  const wkHit = byWork.get(wk);
  return idHit !== undefined && wkHit !== undefined ? Math.min(idHit, wkHit) : (idHit ?? wkHit ?? -1);
}

/** `actions` once each, merged as actionsOf merges the actions of results. */
export function mergeActions(actions: readonly Action[]): Action[] {
  const out: Action[] = [];
  const byId = new Map<string, number>();
  const byWork = new Map<string, number>();
  for (const a of actions) {
    const wk = workKey(a);
    const i = foldInto(byId, byWork, a, wk);
    if (i < 0) {
      const idx = out.length;
      out.push({ ...a, blocking: [...a.blocking] });
      byId.set(a.id, idx);
      byWork.set(wk, idx);
      continue;
    }
    const o = out[i]!;
    o.blocking = [...new Set([...o.blocking, ...a.blocking])];
    if (a.done_when !== o.done_when && !o.done_when.split("; ").includes(a.done_when)) o.done_when = `${o.done_when}; ${a.done_when}`;
    if (a.options) o.options = [...new Set([...(o.options ?? []), ...a.options])];
  }
  return out;
}

/**
 * For `merged`, the output of mergeActions (or of actionsOf) over a list that held an Action: the ID of the merged
 * Action it was folded into, which is the one a list of Next shows. An Action that was not merged keeps its own ID.
 */
export function mergedIdOf(merged: readonly Action[]): (a: Action) => string {
  const byId = new Map(merged.map((m, i) => [m.id, i]));
  const byWork = new Map(merged.map((m, i) => [workKey(m), i]));
  return (a) => merged[foldInto(byId, byWork, a)]?.id ?? a.id;
}

/** The command that creates the state root; the fix for any command run where flareplan.yaml does not exist yet. */
export const NOT_INITIALIZED = makeAction("not-initialized", {
  kind: "ask_user",
  actor: "either",
  template: "state_root_missing",
  argv: ["init"],
  doneWhen: "flareplan.yaml exists in the state root",
});

export function reviewSourceAction(id: string, blocking: string[] = []): Action {
  return makeAction(`needs-review:${id}`, { kind: "ask_user", actor: "user", blocking, template: "fact_needs_review", argv: ["facts", "review", id], doneWhen: `fact ${id} no longer needs review` });
}
