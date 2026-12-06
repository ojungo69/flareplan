import {
  type BindingCall,
  bindingCall,
  boundNames,
  type Ctx,
  declarationOf,
  type Draft,
  type Fn,
  locAt,
  memberName,
  type N,
  nodesWithin,
  outerOf,
  sourceOf,
  unitName,
  unitOf,
  unwrap,
  within,
} from "../ast.ts";
import type { EnvUse } from "./env-use.ts";

export const KV_METHODS = new Set(["get", "put", "delete", "list", "getWithMetadata"]);
// Plan Task 8: a KV read is a flag when its namespace (`FEATURE_FLAGS`), its key or the name it is stored under says so.
const FLAG = /kill|flag|feature|control|switch/i;
const CACHE_VAR = /_MS$|TTL/;

export interface KvOp extends BindingCall {
  op: "get" | "put" | "delete" | "list" | "getWithMetadata";
  /** The key expression's source text, whitespace collapsed; "" without an argument. */
  keyText: string;
}

/** KV calls on bindings the config types as KV; an R2 or DO `get` never counts. */
export function kvOps(ctx: Ctx): KvOp[] {
  const out: KvOp[] = [];
  for (const n of ctx.nodes) {
    const c = bindingCall(n, ctx);
    if (c?.kind !== "kv" || !KV_METHODS.has(c.method)) continue;
    const arg: N | undefined = c.call.arguments[0];
    out.push({ ...c, op: c.method as KvOp["op"], keyText: arg ? sourceOf(ctx, arg) : "" });
  }
  return out;
}

const COMPARE = new Set(["<", "<=", ">", ">="]);

/** `Date.now()`, `performance.now()`, `new Date()`: the clock a cached value's age or expiry is read from. */
function isClock(n: N): boolean {
  if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
  const callee = unwrap(n.callee);
  if (n.type === "NewExpression") return callee.type === "Identifier" && callee.name === "Date";
  const base = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
  return memberName(callee) === "now" && base?.type === "Identifier" && (base.name === "Date" || base.name === "performance");
}

/**
 * Follows values back to what they are made from: the nodes of `roots`; for each name read there, the values written
 * to it in `scope` or at the top level (declared, destructured or assigned); for each call of a same-file function,
 * that function. Names are matched by name, so a same-named variable elsewhere in `scope` counts too.
 */
function sources(ctx: Ctx, scope: N | null): (roots: N[]) => N[] {
  const written = new Map<string, N[]>();
  const write = (name: string, value: N) => written.set(name, [...(written.get(name) ?? []), value]);
  const tops = ctx.nodes[0]!.body.flatMap((s: N) => {
    const d = s.type === "ExportNamedDeclaration" && s.declaration ? s.declaration : s;
    return d.type === "VariableDeclaration" ? d.declarations : [];
  });
  const near = scope ? nodesWithin(ctx, scope) : [];
  for (const n of [...tops, ...near]) {
    if (n.type === "VariableDeclarator" && n.init) for (const name of boundNames(n.id)) write(name, n.init);
    else if (n.type === "AssignmentExpression" && n.left.type === "Identifier") write(n.left.name, n.right);
  }
  // A name destructured (`const { KILL_SWITCH_CACHE_MS: ttl } = env`, a handler's `{ … }` parameter) also comes from
  // its property, where env-use.ts places the read of the var.
  for (const p of [...tops.map((d: N) => d.id), ...near].flatMap((x: N) => (x.type === "ObjectPattern" ? x.properties : []))) {
    if (p.type === "Property") for (const name of boundNames(p.value)) write(name, p);
  }
  return (roots) => {
    const out = new Set<N>();
    const stack = [...roots];
    while (stack.length > 0) {
      const x = stack.pop()!;
      if (out.has(x)) continue;
      out.add(x);
      for (const n of nodesWithin(ctx, x)) {
        const p = ctx.parent.get(n);
        if (n.type === "Identifier" && !(p?.type === "MemberExpression" && p.property === n && !p.computed)) stack.push(...(written.get(n.name) ?? []));
        const callee = n.type === "CallExpression" ? unwrap(n.callee) : null;
        const target = helperOf(callee, ctx);
        if (target) stack.push(target);
      }
    }
    return [...out];
  };
}

function helperOf(callee: N | null, ctx: Ctx): N | undefined {
  if (callee?.type !== "Identifier" || ctx.imported.has(callee.name)) return undefined;
  return declarationOf(callee, ctx)?.scope === ctx.nodes[0] ? ctx.functions.get(callee.name) : undefined;
}

/** Values returned by a helper, excluding any functions it happens to declare. */
function returnValues(fn: N, ctx: Ctx): N[] {
  if (fn.body.type !== "BlockStatement") return [fn.body];
  return nodesWithin(ctx, fn.body).flatMap((n) => n.type === "ReturnStatement" && n.argument && ctx.fnOf.get(n)?.node === fn ? [n.argument] : []);
}

function cacheGuards(ctx: Ctx, scope: N): { guard: N; comparisons: N[] }[] {
  const returns = new Map<N, N[]>();
  return nodesWithin(ctx, scope).flatMap((guard) => {
    if (guard.type !== "IfStatement" || ctx.fnOf.get(guard)?.node !== scope) return [];
    const returned = [guard.consequent, guard.alternate].flatMap((branch: N | null) => {
      const last = branch?.type === "BlockStatement" ? branch.body.at(-1) : branch;
      return last?.type === "ReturnStatement" && last.argument ? [unwrap(last.argument)] : [];
    });
    const caches = returned.flatMap((value) => {
      let base = value;
      while (base.type === "MemberExpression") base = unwrap(base.object);
      return base.type === "Identifier" ? [declarationOf(base, ctx)] : [];
    }).filter(Boolean);
    if (caches.length === 0) return [];
    const testNodes = new Set<N>();
    const pending: N[] = [guard.test];
    for (const root of pending) {
      if (testNodes.has(root)) continue;
      for (const n of nodesWithin(ctx, root)) {
        if (testNodes.has(n)) continue;
        testNodes.add(n);
        if (n.type !== "CallExpression") continue;
        const target = helperOf(unwrap(n.callee), ctx);
        if (target) {
          if (!returns.has(target)) returns.set(target, returnValues(target, ctx));
          pending.push(...returns.get(target)!);
        }
      }
    }
    if (![...testNodes].some((n) => n.type === "Identifier" && caches.includes(declarationOf(n, ctx)))) return [];
    const comparisons = [...testNodes].filter((n) => n.type === "BinaryExpression" && COMPARE.has(n.operator));
    return comparisons.length > 0 ? [{ guard, comparisons }] : [];
  });
}

/** The name a call's result is stored under: `const killed = await env.FLAGS.get(…)`. */
function receiver(call: N, ctx: Ctx): string | null {
  const { cur, parent: p } = outerOf(call, ctx);
  if (p?.type === "VariableDeclarator" && p.init === cur && p.id.type === "Identifier") return p.id.name;
  if (p?.type === "AssignmentExpression" && p.right === cur && p.left.type === "Identifier") return p.left.name;
  return null;
}

const isRead = (o: KvOp) => o.op === "get" || o.op === "getWithMetadata";

/**
 * Per function: what a node's value is made from (see sources), as whether it reaches the clock and which of `vars`
 * it reads, worked out once per node. Index each var by the first cache guard that uses it so each read can look up
 * the guards before it without revisiting the comparisons (Review Focus 2).
 */
function reachIn(ctx: Ctx, scope: N | null, vars: EnvUse[]) {
  const from = sources(ctx, scope);
  const memo = new Map<N, { clock: boolean; vars: EnvUse[] }>();
  const reached = (root: N) => {
    let r = memo.get(root);
    if (!r) {
      const made = from([root]);
      r = { clock: made.some((x) => nodesWithin(ctx, x).some(isClock)), vars: vars.filter((u) => made.some((x) => within(u.at, x))) };
      memo.set(root, r);
    }
    return r;
  };
  const firstGuard = new Map<EnvUse, number>();
  for (const { guard, comparisons } of scope ? cacheGuards(ctx, scope) : []) {
    for (const n of comparisons) {
      const { clock, vars } = reached(n);
      if (clock) for (const use of vars) firstGuard.set(use, Math.min(firstGuard.get(use) ?? Infinity, guard.end));
    }
  }
  return { reached, firstGuard };
}

export function kvDrafts(ctx: Ctx, ops: KvOp[], uses: EnvUse[]): Draft[] {
  const drafts: Draft[] = [];
  const cacheVars = uses.filter((u) => CACHE_VAR.test(u.binding));
  const units = new Map<N | null, ReturnType<typeof reachIn>>();
  for (const [i, o] of ops.entries()) {
    const unit = unitOf(o.fn);
    const fn = unitName(o.fn);
    const loc = locAt(ctx, o.call.start);
    drafts.push({ symbol: fn, at: o.call.start, fact: { kind: "kv.op", binding: o.binding, op: o.op, key_expr: o.keyText.slice(0, 200), fn, loc } });
    if (o.op === "put" && o.keyText !== "") {
      // The same key read earlier in the same function on the same namespace: two requests can both pass the read.
      const read = ops
        .slice(0, i)
        .reverse()
        .find((g) => isRead(g) && g.binding === o.binding && g.keyText === o.keyText && unitOf(g.fn) === unit);
      if (read) {
        drafts.push({
          symbol: fn,
          at: o.call.start,
          fact: { kind: "kv.read-then-write", binding: o.binding, key_expr: o.keyText.slice(0, 200), fn, get_loc: locAt(ctx, read.call.start), put_loc: loc },
        });
      }
    }
    if (isRead(o) && (FLAG.test(o.binding) || FLAG.test(o.keyText) || FLAG.test(receiver(o.call, ctx) ?? ""))) {
      // A var counts only where it sets how long the flag is cached: in the read's options (`cacheTtl`), or compared
      // with the clock in a guard that returns the cached value before the flag read, directly, through
      // names written there or at the top level, or through a same-file function called there (a `cacheMs(env)`
      // helper). A timeout or a session TTL the function also reads says nothing here. The anonymous callbacks at
      // module level (Hono routes) all make up `<module>`: for a read in one, the callback that holds it stands for its
      // function, so a sibling route's var never counts.
      const module = ctx.fnOf.get(ctx.nodes[0]!)!;
      let own = unit;
      if (!unit.node) for (let f: Fn | null = o.fn; f && f !== module; f = f.parent) own = f;
      let reach = units.get(own.node);
      if (!reach) units.set(own.node, (reach = reachIn(ctx, own.node, cacheVars)));
      const { reached, firstGuard } = reach;
      const options = new Set(o.call.arguments.slice(1).flatMap((n: N) => reached(n).vars));
      const cache = uses.find((u) => options.has(u) || (firstGuard.get(u) ?? Infinity) <= o.call.start);
      drafts.push({
        symbol: fn,
        at: o.call.start,
        fact: { kind: "kv.flag-read", binding: o.binding, key_expr: o.keyText.slice(0, 200), fn, cache_ms_var: cache?.binding ?? null, loc },
      });
    }
  }
  return drafts;
}
