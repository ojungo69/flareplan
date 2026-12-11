import { HOME_NAME_OMITTED } from "../../../core/home-path.ts";
import { type Ctx, type Draft, envBindingName, type Fn, isEnvRoot, isUncertainEnv, keyName, locAt, memberName, type N, type NotExamined, spot, unitName } from "../ast.ts";

export interface EnvUse {
  binding: string;
  /** The node naming the binding, for its position. */
  at: N;
  fn: Fn;
}

/** A literal binding name the code reads that holds a home path, which is never read (decision 21). */
const isHomeName = (raw: string | null) => raw !== null && envBindingName(raw) === null;

/** A home path has its own reason and fixed label so it can be renamed without printing it. */
function unreadName(ctx: Ctx, n: N, home: boolean): NotExamined[number] {
  if (!home) return { item: spot(ctx, n), reason: "unresolved_binding_read" };
  // A long label is cut before the fixed text, which the rule looks for at the end.
  const tail = `: ${HOME_NAME_OMITTED}`;
  return { item: `${spot(ctx, n).slice(0, 300 - tail.length)}${tail}`, reason: "outside_root" };
}

/** Whether `n` is the target of a plain `=`, which writes it and reads nothing (`+=` reads it too). */
function isPlainWrite(ctx: Ctx, n: N): boolean {
  const parent = ctx.parent.get(n);
  return parent?.type === "AssignmentExpression" && parent.left === n && parent.operator === "=";
}

/** A computed write keeps its scan gap, but only a read raises the binding declaration question. */
function noteUnread(ctx: Ctx, notes: NotExamined, n: N, home: boolean): void {
  if (!isPlainWrite(ctx, n)) notes.push(unreadName(ctx, n, home));
  else if (!home) notes.push({ item: spot(ctx, n), reason: "other" });
}

function patternUses(ctx: Ctx, pattern: N, fn: Fn, out: EnvUse[], notes: NotExamined): void {
  const parent = ctx.parent.get(pattern);
  const source = parent?.type === "AssignmentExpression" && parent.left === pattern ? parent.right : parent?.init;
  if (ctx.envPatterns.has(pattern) || (source && isEnvRoot(source, fn))) {
    for (const p of pattern.properties) {
      const raw = p.type === "Property" ? keyName(p.key, p.computed) : null;
      const name = envBindingName(raw);
      if (name === null) notes.push(unreadName(ctx, p, raw !== null));
      else out.push({ binding: name, at: p.key, fn });
    }
  } else if (source && isUncertainEnv(source, fn)) {
    const home = pattern.properties.some((p: N) => p.type === "Property" && isHomeName(keyName(p.key, p.computed)));
    notes.push(unreadName(ctx, pattern, home));
  }
}

/** Every read of a binding off the env, in source order: `env.X`, `this.env.X`, `const { X } = env`, a handler's `{ X }` parameter. */
export function envUses(ctx: Ctx, notes: NotExamined): EnvUse[] {
  const out: EnvUse[] = [];
  for (const n of ctx.nodes) {
    const fn = ctx.fnOf.get(n)!;
    if (n.type === "MemberExpression") {
      if (isEnvRoot(n.object, fn)) {
        const raw = memberName(n);
        const name = envBindingName(raw);
        // env[name] with a computed name, or one that holds a home path: which binding it reads is not visible.
        if (name === null) noteUnread(ctx, notes, n, raw !== null);
        else out.push({ binding: name, at: n.property, fn });
      } else if (isUncertainEnv(n.object, fn)) {
        if (!isPlainWrite(ctx, n)) notes.push(unreadName(ctx, n, isHomeName(memberName(n))));
      }
    } else if (n.type === "ObjectPattern") {
      patternUses(ctx, n, fn, out, notes);
    }
  }
  return out;
}

/** One `env.use` fact per binding and file, at its first use (pinned key `env.use:<path>#<BINDING>`). */
export function envUseDrafts(ctx: Ctx, uses: EnvUse[]): Draft[] {
  const first = new Map<string, EnvUse>();
  for (const u of uses) if (!first.has(u.binding)) first.set(u.binding, u);
  return [...first.values()].map((u) => ({
    symbol: u.binding,
    at: u.at.start,
    fact: { kind: "env.use", binding: u.binding, fn: unitName(u.fn), loc: locAt(ctx, u.at.start) },
  }));
}
