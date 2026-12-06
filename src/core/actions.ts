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

const sameWork = (a: Action, b: Action) =>
  a.kind === b.kind && a.actor === b.actor && JSON.stringify(a.do.argv) === JSON.stringify(b.do.argv) && JSON.stringify(a.why) === JSON.stringify(b.why);

/** The actions of all results, once each. Equal IDs, and different IDs that ask for the same command, collapse into the first; their `blocking` lists are united. */
export function actionsOf(results: readonly CheckResult[]): Action[] {
  const out: Action[] = [];
  for (const a of results.flatMap((r) => r.actions)) {
    const i = out.findIndex((o) => o.id === a.id || sameWork(o, a));
    if (i < 0) {
      out.push({ ...a, blocking: [...a.blocking] });
      continue;
    }
    const o = out[i]!;
    o.blocking = [...new Set([...o.blocking, ...a.blocking])];
    if (a.done_when !== o.done_when && !o.done_when.split("; ").includes(a.done_when)) o.done_when = `${o.done_when}; ${a.done_when}`;
    if (a.options) o.options = [...new Set([...(o.options ?? []), ...a.options])];
  }
  return out;
}

/** The command that creates the state root; the fix for any command run where flareplan.yaml does not exist yet. */
export const NOT_INITIALIZED = makeAction("not-initialized", {
  kind: "ask_user",
  actor: "either",
  template: "state_root_missing",
  argv: ["init"],
  doneWhen: "flareplan.yaml exists in the state root",
});
