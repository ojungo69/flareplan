import { type Ctx, type Draft, envBindingName, type Fn, isEnvRoot, isUncertainEnv, keyName, locAt, memberName, type N, type NotExamined, spot, unitName } from "../ast.ts";

export interface EnvUse {
  binding: string;
  /** The node naming the binding, for its position. */
  at: N;
  fn: Fn;
}

/** Every read of a binding off the env, in source order: `env.X`, `this.env.X`, `const { X } = env`, a handler's `{ X }` parameter. */
export function envUses(ctx: Ctx, notes: NotExamined): EnvUse[] {
  const out: EnvUse[] = [];
  for (const n of ctx.nodes) {
    const fn = ctx.fnOf.get(n)!;
    if (n.type === "MemberExpression") {
      if (isEnvRoot(n.object, fn)) {
        const name = envBindingName(memberName(n));
        // env[name] with a computed name, or one that holds a home path: which binding it reads is not visible.
        if (name === null) notes.push({ item: spot(ctx, n), reason: "other" });
        else out.push({ binding: name, at: n.property, fn });
      } else if (isUncertainEnv(n.object, fn)) {
        const parent = ctx.parent.get(n);
        const written = parent?.type === "AssignmentExpression" && parent.left === n && parent.operator === "=";
        if (!written) notes.push({ item: spot(ctx, n), reason: "other" });
      }
    } else if (n.type === "ObjectPattern") {
      if (ctx.envPatterns.has(n)) {
        for (const p of n.properties) {
          const name = p.type === "Property" ? envBindingName(keyName(p.key, p.computed)) : null;
          if (name === null) notes.push({ item: spot(ctx, p), reason: "other" });
          else out.push({ binding: name, at: p.key, fn });
        }
      } else {
        const parent = ctx.parent.get(n);
        const source = parent?.type === "VariableDeclarator" && parent.id === n ? parent.init
          : parent?.type === "AssignmentExpression" && parent.left === n ? parent.right : null;
        if (source && isUncertainEnv(source, fn)) notes.push({ item: spot(ctx, n), reason: "other" });
      }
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
