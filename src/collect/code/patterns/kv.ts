import {
  type BindingCall,
  afterStatement,
  bindingCall,
  declared,
  isEnvRoot,
  isFunction,
  keyName,
  type Ctx,
  declarationOf,
  type Draft,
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
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);
const DEPENDENCY_LIMIT = 4096;

/** `Date.now()`, `performance.now()`, `new Date()`: the clock a cached value's age or expiry is read from. */
function isClock(n: N): boolean {
  if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
  const callee = unwrap(n.callee);
  if (n.type === "NewExpression") return callee.type === "Identifier" && callee.name === "Date";
  const base = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
  return memberName(callee) === "now" && base?.type === "Identifier" && (base.name === "Date" || base.name === "performance");
}

type Declaration = NonNullable<ReturnType<typeof declarationOf>>;
type Frame = { call: N; fn: N; parent: Frame | null };
type Value = { node: N; frame: Frame | null };

function propertyValue(object: N, key: string): N | null {
  if (object.type !== "ObjectExpression") return null;
  const p = (object.properties as N[]).findLast((p) => {
    const name = p.type === "Property" ? keyName(p.key, p.computed) : null;
    return name === null || name === key;
  });
  return p?.type === "Property" && p.kind === "init" && !p.method && keyName(p.key, p.computed) === key ? p.value : null;
}

/** A same-file function's return expressions, excluding nested functions. */
function returnValues(fn: N, ctx: Ctx): N[] {
  if (fn.body.type !== "BlockStatement") return [fn.body];
  return nodesWithin(ctx, fn.body).flatMap((n) => n.type === "ReturnStatement" && n.argument && ctx.fnOf.get(n)?.node === fn ? [n.argument] : []);
}

function valueFlow(ctx: Ctx, uses: EnvUse[]) {
  const usesAt = new Map(uses.map((u) => [u.at, u]));
  const writes = new Map<Declaration, { node: N; value: N | null; definite: boolean }[]>();
  const crossFunctionWrites = new Set<Declaration>();
  const loopWrites = new Map<N, Map<Declaration, number>>();
  const returns = new Map<N, N[]>();
  for (const n of ctx.nodes) {
    const target = n.type === "AssignmentExpression" ? unwrap(n.left)
      : n.type === "UpdateExpression" ? unwrap(n.argument) : null;
    if (!target) continue;
    let root = target;
    while (root.type === "MemberExpression") root = unwrap(root.object);
    const d = root.type === "Identifier" ? declarationOf(root, ctx) : null;
    if (!d) continue;
    const { cur, parent } = outerOf(n, ctx);
    const definite = target === root && n.operator === "=" && parent?.type === "ExpressionStatement" && parent.expression === cur;
    (writes.get(d) ?? writes.set(d, []).get(d)!).push({ node: n, value: definite ? n.right : null, definite });
    if (ctx.fnOf.get(d.site) !== ctx.fnOf.get(n)) crossFunctionWrites.add(d);
    for (let p = ctx.parent.get(n); p && p !== ctx.fnOf.get(n)?.node; p = ctx.parent.get(p)) {
      if (!LOOPS.has(p.type)) continue;
      const last = loopWrites.get(p) ?? loopWrites.set(p, new Map()).get(p)!;
      last.set(d, Math.max(n.end, last.get(d) ?? 0));
    }
  }

  const initial = (d: Declaration, id: N): N | null => {
    const pattern = d.site.type === "VariableDeclarator" ? d.site.id : d.site;
    if (pattern.type === "ObjectPattern" && ctx.envPatterns.has(pattern)) {
      const p = pattern.properties.find((p: N) => p.type === "Property" && p.value.type === "Identifier" && p.value.name === id.name);
      return p?.key ?? null;
    }
    return d.site.type === "VariableDeclarator" && pattern.type === "Identifier" ? d.site.init : null;
  };
  for (const list of writes.values()) list.sort((a, b) => a.node.end - b.node.end);
  const valueOf = (id: N): N | null => {
    const d = declarationOf(id, ctx);
    if (!d) return null;
    const fn = ctx.fnOf.get(id);
    const local = ctx.fnOf.get(d.site) === fn;
    if (local && d.site.type === "VariableDeclarator" && d.site.end > id.start) return null;
    const list = writes.get(d);
    if (!list?.length) return initial(d, id);
    // For an assignment inside another function, source order does not tell when it can execute.
    if (!local || crossFunctionWrites.has(d)) return null;
    for (let p = ctx.parent.get(id); p && p !== fn?.node; p = ctx.parent.get(p)) {
      if ((loopWrites.get(p)?.get(d) ?? 0) <= id.start) continue;
      const declaration = d.site.type === "VariableDeclarator" && d.site.init ? ctx.parent.get(d.site) : null;
      if (declaration && within(declaration, p.body) && afterStatement(declaration, id, ctx)) continue;
      return null;
    }
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (list[mid]!.node.end <= id.start) lo = mid + 1;
      else hi = mid;
    }
    const last = list[lo - 1];
    if (!last) return initial(d, id);
    const statement = outerOf(last.node, ctx).parent;
    return last.definite && statement && afterStatement(statement, id, ctx) ? last.value : null;
  };
  const returned = (call: N, frame: Frame | null): Value[] => {
    const callee = unwrap(call.callee);
    if (callee.type !== "Identifier") return [];
    const d = declarationOf(callee, ctx);
    if (!d || writes.has(d)) return [];
    const site = d.site;
    const fn = site.type === "VariableDeclarator" && site.init && site.end <= call.start ? unwrap(site.init) : site;
    if (!isFunction(fn) || fn.async || fn.generator || call.arguments.some((a: N) => a.type === "SpreadElement")) return [];
    for (let f = frame; f; f = f.parent) if (f.fn === fn) return [];
    if (!returns.has(fn)) returns.set(fn, returnValues(fn, ctx));
    const inner = { call, fn, parent: frame };
    return returns.get(fn)!.map((node) => ({ node, frame: inner }));
  };
  const convert = (call: N): N | null => {
    if (call.type !== "CallExpression" || !call.arguments[0] || call.arguments[0].type === "SpreadElement") return null;
    const callee = unwrap(call.callee);
    const base = callee.type === "MemberExpression" ? unwrap(callee.object) : callee;
    if (base.type !== "Identifier" || declared(base, ctx.fnOf.get(base)!)) return null;
    if (callee === base && (base.name === "Number" || base.name === "parseInt" && call.arguments[1]?.value === 10)) return call.arguments[0];
    return base.name === "Number" && memberName(callee) === "parseInt" && call.arguments[1]?.value === 10 ? call.arguments[0] : null;
  };
  const argument = ({ node, frame }: Value): Value | null => {
    const d = declarationOf(node, ctx);
    if (!d || writes.has(d)) return null;
    for (let f = frame; f; f = f.parent) {
      if (f.fn !== d.scope) continue;
      const i = d.site.type === "Identifier" ? f.fn.params.indexOf(d.site) : -1;
      const arg = f.call.arguments[i];
      return arg ? { node: arg, frame: f.parent } : null;
    }
    return null;
  };
  const resolve = (root: Value, convertValue = false): Value => {
    const seen = new Set<N>();
    let v = root;
    while (!seen.has(v.node)) {
      const node = unwrap(v.node);
      v = { node, frame: v.frame };
      seen.add(node);
      if (usesAt.has(node)) return v;
      if (node.type === "Identifier") {
        const other = valueOf(node);
        if (other) v = { ...v, node: other };
        else {
          const arg = argument(v);
          if (arg) v = arg;
          else return v;
        }
      } else if (convertValue && node.type === "CallExpression") {
        const other = convert(node);
        if (other) v = { ...v, node: other };
        else {
          const results = returned(node, v.frame);
          if (results.length !== 1) return v;
          v = results[0]!;
        }
      } else return v;
    }
    return v;
  };
  const binding = ({ node, frame }: Value): string | undefined => {
    if (node.type !== "MemberExpression") return usesAt.get(node)?.binding;
    const name = memberName(node);
    if (name === null) return undefined;
    const base = resolve({ node: node.object, frame }).node;
    return isEnvRoot(base, ctx.fnOf.get(base)!) ? name : undefined;
  };
  const option = (arg: N) => {
    const value = propertyValue(resolve({ node: arg, frame: null }).node, "cacheTtl");
    if (!value) return null;
    let amount = resolve({ node: value, frame: null }, true);
    const { node } = amount;
    const ms = node.type === "BinaryExpression" && node.operator === "/" && unwrap(node.right).type === "Literal" && unwrap(node.right).value === 1000;
    if (ms) amount = resolve({ ...amount, node: node.left }, true);
    const name = binding(amount);
    return name ? { name, ms } : null;
  };
  // A captured cache can be populated after a read, for the next invocation. Follow only the expiry property,
  // never later writes to a local TTL or to the current read's options.
  const cacheProperty = (n: N): N[] => {
    if (n.type !== "MemberExpression") return [];
    const base = unwrap(n.object);
    const d = base.type === "Identifier" ? declarationOf(base, ctx) : null;
    const key = memberName(n);
    if (!d || key === null || d.scope !== ctx.nodes[0]) return [];
    const values = writes.get(d);
    if (values?.length !== 1 || !values[0]!.value || ctx.fnOf.get(values[0]!.node) !== ctx.fnOf.get(n)) return [];
    const value = propertyValue(unwrap(values[0]!.value), key);
    return value ? [value] : [];
  };
  const dependencies = (root: Value, followCache = false): Value[] | null => {
    const seen = new Map<Frame | null, Set<N>>();
    const out: Value[] = [];
    const pending = [root];
    for (const expression of pending) {
      if (pending.length > DEPENDENCY_LIMIT) return null;
      const { frame } = expression;
      const n = unwrap(expression.node);
      const visited = seen.get(frame) ?? seen.set(frame, new Set()).get(frame)!;
      if (visited.has(n)) continue;
      visited.add(n);
      const value = { node: n, frame };
      out.push(value);
      const add = (...nodes: N[]) => pending.push(...nodes.map((node) => ({ node, frame })));
      if (n.type === "Identifier" && !usesAt.has(n)) {
        const init = valueOf(n);
        if (init) add(init);
        else {
          const arg = argument(value);
          if (arg) pending.push(arg);
        }
      } else if (n.type === "MemberExpression") {
        if (binding(value)) continue;
        add(n.object);
        if (n.computed) add(n.property);
        if (followCache) add(...cacheProperty(n));
      } else if (n.type === "CallExpression") {
        const conversion = convert(n);
        if (conversion) add(conversion);
        else pending.push(...returned(n, frame));
      } else if (n.type === "BinaryExpression" || n.type === "LogicalExpression") {
        add(n.left, n.right);
      } else if (n.type === "UnaryExpression" || n.type === "AwaitExpression") add(n.argument);
      else if (n.type === "ConditionalExpression") add(n.consequent, n.alternate);
    }
    return out;
  };
  const cacheField = ({ node, frame }: Value): { owner: Declaration; name: string } | null => {
    if (node.type !== "MemberExpression") return null;
    const name = memberName(node);
    if (name === null) return null;
    let base: Value = { node: unwrap(node.object), frame };
    const seen = new Set<N>();
    while (base.node.type === "Identifier" && !seen.has(base.node)) {
      seen.add(base.node);
      const arg = argument(base);
      const init = valueOf(base.node);
      if (arg) base = { ...arg, node: unwrap(arg.node) };
      else if (init && unwrap(init).type === "Identifier") base = { ...base, node: unwrap(init) };
      else {
        const owner = declarationOf(base.node, ctx);
        return owner ? { owner, name } : null;
      }
    }
    return null;
  };
  return { dependencies, option, binding, cacheField };
}

/** A cache hit must leave the function on this branch whenever the branch is taken. */
function branchReturn(branch: N | null): N | null {
  if (branch?.type === "ReturnStatement") return branch.argument;
  if (branch?.type !== "BlockStatement") return null;
  const statements = branch.body as N[];
  if (!statements.slice(0, -1).every((n) => n.type === "VariableDeclaration" || n.type === "ExpressionStatement")) return null;
  const last = statements.at(-1);
  return last?.type === "ReturnStatement" ? last.argument : null;
}

function cacheGuards(ctx: Ctx, scope: N, flow: ReturnType<typeof valueFlow>) {
  const blocks = new Map<N, { guard: N; vars: Set<string> }[]>();
  for (const guard of nodesWithin(ctx, scope)) {
    const block = ctx.parent.get(guard);
    if (guard.type !== "IfStatement" || !block || ctx.fnOf.get(guard)?.node !== scope) continue;
    const yes = branchReturn(guard.consequent);
    const no = branchReturn(guard.alternate);
    if (!!yes === !!no) continue;
    const returned = flow.dependencies({ node: (yes ?? no)!, frame: null });
    if (!returned) continue;
    const caches = returned.flatMap((value) => flow.cacheField(value) ?? []);
    if (caches.length === 0) continue;
    const tests = flow.dependencies({ node: guard.test, frame: null });
    if (!tests) continue;
    const vars = new Set<string>();
    for (const comparison of tests) {
      const n = comparison.node;
      if (n.type !== "BinaryExpression" || !COMPARE.has(n.operator)) continue;
      const made = flow.dependencies(comparison, true);
      if (!made) {
        vars.clear();
        break;
      }
      if (!made.some(({ node }) => isClock(node))) continue;
      const clocks = made.flatMap((value) => flow.cacheField(value) ?? []);
      if (!caches.some(({ owner, name }) => clocks.some((field) => field.owner === owner) &&
        !clocks.some((field) => field.owner === owner && field.name === name))) continue;
      for (const v of made) {
        const name = flow.binding(v);
        if (name && CACHE_VAR.test(name)) vars.add(name);
      }
    }
    if (vars.size > 0) (blocks.get(block) ?? blocks.set(block, []).get(block)!).push({ guard, vars });
  }
  return (read: N): string | null => {
    let nearest: { guard: N; vars: Set<string> } | undefined;
    for (let p = ctx.parent.get(read); p && p !== scope; p = ctx.parent.get(p)) {
      const list = blocks.get(p);
      if (!list) continue;
      let lo = 0;
      let hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (list[mid]!.guard.start < read.start) lo = mid + 1;
        else hi = mid;
      }
      // At most one preceding guard can contain this read. It is not a guard that falls through to it.
      const hit = list[lo - 1];
      const candidate = hit && afterStatement(hit.guard, read, ctx) ? hit : list[lo - 2];
      if (candidate && afterStatement(candidate.guard, read, ctx) && (!nearest || candidate.guard.end > nearest.guard.end)) nearest = candidate;
    }
    return nearest?.vars.size === 1 ? [...nearest.vars][0]! : null;
  };
}

/** The name a call's result is stored under: `const killed = await env.FLAGS.get(…)`. */
function receiver(call: N, ctx: Ctx): string | null {
  const { cur, parent: p } = outerOf(call, ctx);
  if (p?.type === "VariableDeclarator" && p.init === cur && p.id.type === "Identifier") return p.id.name;
  if (p?.type === "AssignmentExpression" && p.right === cur && p.left.type === "Identifier") return p.left.name;
  return null;
}

const isRead = (o: KvOp) => o.op === "get" || o.op === "getWithMetadata";

export function kvDrafts(ctx: Ctx, ops: KvOp[], uses: EnvUse[]): Draft[] {
  const drafts: Draft[] = [];
  const flow = valueFlow(ctx, uses);
  const units = new Map<N, ReturnType<typeof cacheGuards>>();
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
      const own = o.fn.node;
      if (own && !units.has(own)) units.set(own, cacheGuards(ctx, own, flow));
      const option = o.call.arguments[1] && flow.option(o.call.arguments[1]);
      const cache = own ? units.get(own)!(o.call) : null;
      drafts.push({
        symbol: fn,
        at: o.call.start,
        fact: {
          kind: "kv.flag-read", binding: o.binding, key_expr: o.keyText.slice(0, 200), fn, loc,
          cache_ms_var: cache ?? (option?.ms ? option.name : null),
          ...(option && !option.ms ? { cache_ttl_var: option.name } : {}),
          ...(cache && option?.ms ? { cache_ttl_ms_var: option.name } : {}),
        },
      });
    }
  }
  return drafts;
}
