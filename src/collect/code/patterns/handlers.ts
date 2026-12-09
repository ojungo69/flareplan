import { type Ctx, type Draft, declared, isDurableObjectBase, locAt, memberName, type N, nodesWithin, unitName, unwrap } from "../ast.ts";

/** `fetch(…)`, `globalThis.fetch(…)`: a request leaving the Worker, unless the file binds that name itself (an import, a function, a local). */
export function isGlobalFetch(n: N, ctx: Ctx): boolean {
  if (n.type !== "CallExpression") return false;
  const callee = unwrap(n.callee);
  const base = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
  const global = (id: N) => !declared(id, ctx.fnOf.get(id)!);
  if (callee.type === "Identifier") return callee.name === "fetch" && global(callee);
  return memberName(callee) === "fetch" && base?.type === "Identifier" && (base.name === "globalThis" || base.name === "self") && global(base);
}

export function handlerDrafts(ctx: Ctx): Draft[] {
  return [...ctx.handlers].map(([handler, h]) => ({
    symbol: handler,
    at: h.at.start,
    fact: { kind: "handler", handler, loc: locAt(ctx, h.at.start) },
  }));
}

export function fetchDrafts(ctx: Ctx): Draft[] {
  return ctx.nodes.filter((n) => isGlobalFetch(n, ctx)).map((n) => {
    const fn = unitName(ctx.fnOf.get(n)!);
    return { symbol: fn, at: n.start, fact: { kind: "fetch.external", fn, loc: locAt(ctx, n.start) } };
  });
}

/** Classes that extend DurableObject, and whether they call blockConcurrencyWhile. */
export function doClassDrafts(ctx: Ctx): Draft[] {
  return ctx.nodes
    .filter((n) => (n.type === "ClassDeclaration" || n.type === "ClassExpression") && isDurableObjectBase(n.superClass, ctx))
    .map((n) => {
      const parent = ctx.parent.get(n);
      const name: string = n.id?.name ?? (parent?.type === "VariableDeclarator" && parent.id.type === "Identifier" ? parent.id.name : "default");
      const blocks = nodesWithin(ctx, n).some((x) => x.type === "CallExpression" && memberName(unwrap(x.callee)) === "blockConcurrencyWhile");
      return { symbol: name, at: n.start, fact: { kind: "do.class", class_name: name, uses_block_concurrency: blocks, loc: locAt(ctx, (n.id ?? n).start) } };
    });
}
