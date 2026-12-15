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
  literalString,
  locAt,
  envBindingName,
  memberName,
  namesOnly,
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

const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);
const DEPENDENCY_LIMIT = 4096;
const READ_ONLY_METHODS = new Set([
  "getTime", "valueOf", "toISOString", "toString", "trim", "toLowerCase", "toUpperCase",
  "startsWith", "endsWith", "includes", "slice", "split",
]);

/** `Date.now()`, `performance.now()`, `new Date()`: the clock a cached value's age or expiry is read from. */
function isClock(n: N, ctx: Ctx): boolean {
  if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
  const callee = unwrap(n.callee);
  if (n.type === "NewExpression") {
    return callee.type === "Identifier" && callee.name === "Date" && !declared(callee, ctx.fnOf.get(callee)!) && n.arguments.length === 0;
  }
  const base = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
  return (
    memberName(callee) === "now" &&
    base?.type === "Identifier" &&
    (base.name === "Date" || base.name === "performance") &&
    !declared(base, ctx.fnOf.get(base)!)
  );
}

type Declaration = NonNullable<ReturnType<typeof declarationOf>>;
type Frame = { call: N; fn: N; parent: Frame | null; receiver?: Value | null };
type Value = { node: N; frame: Frame | null };
type StaticEvalFlow = {
  resolve: (root: Value, mode?: "duration" | "condition") => Value;
  evalStaticNumber: (root: Value, depth?: number, budget?: { steps: number }) => number | null;
};
type CacheAccess = { owner: Declaration; path: string[] };
type CacheLocation = { owners: Declaration[]; path: string[]; prefixUnknown: boolean };
type ScopedCacheWrite = {
  path: string[];
  prefixUnknown: boolean;
  value: Value | null;
  unknownMutation: boolean;
  node: N;
  /** The write in the scope itself, or the call in that scope that reached it. */
  siteInScope: N;
  opaqueCall?: boolean;
  /** Match only descendants of an argument path. A receiver can also affect the field at that path. */
  strictPrefixOnly?: boolean;
};
type CacheExpiryValue = { value: Value | null; unknownMutation: boolean; outsideScope?: boolean };

function mutationTarget(n: N): N | null {
  if (n.type === "AssignmentExpression") return unwrap(n.left);
  if (n.type === "UpdateExpression" || (n.type === "UnaryExpression" && n.operator === "delete")) return unwrap(n.argument);
  if ((n.type === "ForOfStatement" || n.type === "ForInStatement") && n.left.type !== "VariableDeclaration") return unwrap(n.left);
  return null;
}

function* mutationLeaves(raw: N): Iterable<N> {
  const target = unwrap(raw);
  if (target.type === "ObjectPattern") {
    for (const prop of target.properties as N[]) {
      if (prop.type === "RestElement") yield* mutationLeaves(prop.argument);
      else if (prop.type === "Property" && prop.value) yield* mutationLeaves(prop.value);
    }
  } else if (target.type === "ArrayPattern") {
    for (const el of target.elements as (N | null)[]) {
      if (el) yield* mutationLeaves(el);
    }
  } else if (target.type === "RestElement") {
    yield* mutationLeaves(target.argument);
  } else if (target.type === "AssignmentPattern") {
    yield* mutationLeaves(target.left);
  } else if (target.type === "Identifier" || target.type === "MemberExpression") {
    yield target;
  }
}

const wholeWriteNode = (n: N): N => n.type === "ForOfStatement" || n.type === "ForInStatement" ? n.left : n;

/** Undefined means absent; null means the property could not be read statically. */
function propertyValue(object: N, key: string): N | null | undefined {
  if (object.type !== "ObjectExpression") return null;
  const p = (object.properties as N[]).findLast((p) => {
    const name = p.type === "Property" ? keyName(p.key, p.computed) : null;
    return name === null || name === key;
  });
  if (!p) return undefined;
  return p.type === "Property" && p.kind === "init" && !p.method && keyName(p.key, p.computed) === key ? p.value : null;
}

/** A same-file function's return expressions, excluding nested functions. */
function returnValues(fn: N, ctx: Ctx): N[] {
  if (fn.body.type !== "BlockStatement") return [fn.body];
  return nodesWithin(ctx, fn.body).flatMap((n) => n.type === "ReturnStatement" && n.argument && ctx.fnOf.get(n)?.node === fn ? [n.argument] : []);
}

function valueFlow(ctx: Ctx, uses: EnvUse[], ops: KvOp[]) {
  const usesAt = new Map(uses.map((u) => [u.at, u]));
  const kvOptionArgs = new Set<N>(ops.flatMap((o) => (isRead(o) && o.call.arguments[1] ? [unwrap(o.call.arguments[1])] : [])));
  const writes = new Map<Declaration, { node: N; value: N | null; definite: boolean }[]>();
  const crossFunctionWrites = new Set<Declaration>();
  const loopWrites = new Map<N, Map<Declaration, number>>();
  const returns = new Map<N, N[]>();
  const objectAliases = new Map<Declaration, Declaration[]>();
  const objectMutations = new Map<Declaration, N[]>();
  const varWrites = new Set<Declaration>();
  const wholeVarWriteNodes = new Map<Declaration, N[]>();
  const directPropMutations = new Map<Declaration, { node: N; target: N }[]>();
  const reassignedObjectAliases = new Set<Declaration>();
  const recordMutation = (d: Declaration, node: N) => {
    (objectMutations.get(d) ?? objectMutations.set(d, []).get(d)!).push(node);
  };
  const linkAlias = (a: Declaration, b: Declaration) => {
    if (varWrites.has(a)) reassignedObjectAliases.add(a);
    (objectAliases.get(a) ?? objectAliases.set(a, []).get(a)!).push(b);
    (objectAliases.get(b) ?? objectAliases.set(b, []).get(b)!).push(a);
  };
  const convertKind = (call: N): { arg: N; kind: "Number" | "parseInt10" } | null => {
    if (call.type !== "CallExpression" || !call.arguments[0] || call.arguments[0].type === "SpreadElement") return null;
    const callee = unwrap(call.callee);
    const base = callee.type === "MemberExpression" ? unwrap(callee.object) : callee;
    if (base.type !== "Identifier" || declared(base, ctx.fnOf.get(base)!)) return null;
    if (callee === base && base.name === "Number") return { arg: call.arguments[0], kind: "Number" };
    if (callee === base && base.name === "parseInt" && call.arguments[1]?.value === 10) return { arg: call.arguments[0], kind: "parseInt10" };
    if (base.name === "Number" && memberName(callee) === "parseInt" && call.arguments[1]?.value === 10) return { arg: call.arguments[0], kind: "parseInt10" };
    return null;
  };
  const convert = (call: N): N | null => convertKind(call)?.arg ?? null;
  // Pass 1: track variable writes and direct property mutations (`obj.x = ...`, `delete obj.x`, etc.).
  for (const n of ctx.nodes) {
    const topTarget = mutationTarget(n);
    if (!topTarget) continue;
    for (const target of mutationLeaves(topTarget)) {
      let root = target;
      while (root.type === "MemberExpression") root = unwrap(root.object);
      const d = root.type === "Identifier" ? declarationOf(root, ctx) : null;
      if (!d) continue;
      if (target !== root) {
        (directPropMutations.get(d) ?? directPropMutations.set(d, []).get(d)!).push({ node: n, target });
        recordMutation(d, n);
      } else {
        varWrites.add(d);
      }
      const { cur, parent } = outerOf(n, ctx);
      const definite = target === topTarget && target === root && n.type === "AssignmentExpression" && n.operator === "=" && parent?.type === "ExpressionStatement" && parent.expression === cur;
      const writeNode = wholeWriteNode(n);
      if (target === root) {
        (wholeVarWriteNodes.get(d) ?? wholeVarWriteNodes.set(d, []).get(d)!).push(writeNode);
      }
      (writes.get(d) ?? writes.set(d, []).get(d)!).push({ node: writeNode, value: definite ? n.right : null, definite });
      if (ctx.fnOf.get(d.site) !== ctx.fnOf.get(n)) crossFunctionWrites.add(d);
      for (let p: N | undefined = LOOPS.has(n.type) ? n : ctx.parent.get(n); p && p !== ctx.fnOf.get(n)?.node; p = ctx.parent.get(p)) {
        if (!LOOPS.has(p.type)) continue;
        const last = loopWrites.get(p) ?? loopWrites.set(p, new Map()).get(p)!;
        last.set(d, Math.max(n.end, last.get(d) ?? 0));
      }
    }
  }
  const isStrictlyAfterRead = (readNode: N, mutation: N, fn: NonNullable<ReturnType<typeof ctx.fnOf.get>>): boolean => {
    if (ctx.fnOf.get(mutation) !== fn) return false;
    for (let p = ctx.parent.get(readNode); p && p !== fn.node; p = ctx.parent.get(p)) {
      if (LOOPS.has(p.type) && within(mutation, p)) return false;
    }
    for (let cur: N | undefined = readNode; cur && cur !== fn.node; cur = ctx.parent.get(cur)) {
      if (afterStatement(cur, mutation, ctx)) return true;
    }
    return false;
  };
  const isGuaranteedPrimitive = (node: N, seen = new Set<N>()): boolean => {
    const e = unwrap(node);
    if (seen.has(e)) return false;
    seen.add(e);
    if (e.type === "Literal") return !e.regex;
    if (e.type === "TemplateLiteral" || e.type === "UnaryExpression" || e.type === "BinaryExpression" || e.type === "UpdateExpression") return true;
    if (e.type === "CallExpression") {
      if (convertKind(e) !== null) return true;
      const callee = unwrap(e.callee);
      return callee.type === "Identifier" && !declared(callee, ctx.fnOf.get(callee)!) && (callee.name === "String" || callee.name === "Boolean");
    }
    if (e.type === "ConditionalExpression") return isGuaranteedPrimitive(e.consequent, seen) && isGuaranteedPrimitive(e.alternate, seen);
    if (e.type === "LogicalExpression") return isGuaranteedPrimitive(e.left, seen) && isGuaranteedPrimitive(e.right, seen);
    if (e.type === "Identifier") {
      const fn = ctx.fnOf.get(e);
      if (fn && !declared(e, fn) && (e.name === "undefined" || e.name === "NaN" || e.name === "Infinity")) return true;
      const decl = declarationOf(e, ctx);
      if (!decl || varWrites.has(decl) || crossFunctionWrites.has(decl) || directPropMutations.has(decl)) return false;
      if (decl.site.type !== "VariableDeclarator" || !decl.site.init || ctx.fnOf.get(decl.site) !== fn || decl.site.end > e.start) return false;
      return isGuaranteedPrimitive(decl.site.init, seen);
    }
    return false;
  };
  // Reading a primitive property (e.g. console.log(options.cacheTtl)) passes a primitive value, not an object reference.
  const isPrimitiveMemberRead = (expr: N): boolean => {
    const path: string[] = [];
    let cur = unwrap(expr);
    while (cur.type === "MemberExpression") {
      const key = keyName(cur.property, cur.computed);
      if (key === null || cur.optional) return false;
      path.unshift(key);
      cur = unwrap(cur.object);
    }
    if (path.length === 0 || cur.type !== "Identifier") return false;
    const fn = ctx.fnOf.get(expr);
    let decl = declarationOf(cur, ctx);
    for (let hop = 0; hop < 8 && decl; hop++) {
      if (varWrites.has(decl) || crossFunctionWrites.has(decl)) return false;
      if ((directPropMutations.get(decl) ?? []).some(({ node }) => !fn?.node || !isStrictlyAfterRead(expr, node, fn))) return false;
      if (decl.site.type !== "VariableDeclarator" || !decl.site.init || ctx.fnOf.get(decl.site) !== fn || decl.site.end > cur.start) return false;
      let obj: N | null | undefined = unwrap(decl.site.init);
      if (obj.type === "Identifier") {
        decl = declarationOf(obj, ctx);
        continue;
      }
      for (const key of path) {
        if (!obj || obj.type !== "ObjectExpression") return false;
        const val = propertyValue(obj, key);
        if (!val) return false;
        obj = unwrap(val);
      }
      return isGuaranteedPrimitive(obj);
    }
    return false;
  };
  const baseDecls = (expr: N, seen = new Set<N>()): Declaration[] => {
    const e = unwrap(expr);
    if (seen.has(e)) return [];
    seen.add(e);
    if (e.type === "ConditionalExpression") return [...baseDecls(e.consequent, seen), ...baseDecls(e.alternate, seen)];
    if (e.type === "LogicalExpression") return [...baseDecls(e.left, seen), ...baseDecls(e.right, seen)];
    if (e.type === "SequenceExpression" && e.expressions.length > 0) return baseDecls(e.expressions.at(-1)!, seen);
    if (e.type === "MemberExpression" && isPrimitiveMemberRead(e)) return [];
    let root = e;
    while (root.type === "MemberExpression") root = unwrap(root.object);
    const d = root.type === "Identifier" ? (declarationOf(root, ctx) ?? null) : null;
    return d ? [d] : [];
  };
  // Pass 2: track object aliases and reference escapes, ignoring primitive member value reads.
  for (const n of ctx.nodes) {
    if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init) {
      const a = declarationOf(n.id, ctx);
      if (a) for (const b of baseDecls(n.init)) linkAlias(a, b);
    } else if (n.type === "AssignmentExpression") {
      if (unwrap(n.left).type === "Identifier") {
        const a = declarationOf(unwrap(n.left), ctx);
        if (a) for (const b of baseDecls(n.right)) linkAlias(a, b);
      } else {
        for (const rhs of baseDecls(n.right)) recordMutation(rhs, n);
      }
    } else if (n.type === "CallExpression" || n.type === "NewExpression") {
      for (const arg of n.arguments as N[]) {
        const inner = unwrap(arg.type === "SpreadElement" ? arg.argument : arg);
        if (kvOptionArgs.has(inner)) continue;
        for (const d of baseDecls(inner)) recordMutation(d, n);
      }
    } else if (n.type === "Property" && ctx.parent.get(n)?.type === "ObjectExpression" && n.value) {
      for (const d of baseDecls(n.value)) recordMutation(d, n);
    } else if (n.type === "ArrayExpression") {
      for (const el of n.elements as (N | null)[]) {
        if (!el) continue;
        const inner = unwrap(el.type === "SpreadElement" ? el.argument : el);
        for (const d of baseDecls(inner)) recordMutation(d, n);
      }
    } else if (n.type === "ReturnStatement" && n.argument) {
      for (const d of baseDecls(n.argument)) recordMutation(d, n);
    }
  }
  const isMutatedBeforeRead = (startDecl: Declaration, readNode: N): boolean => {
    const seen = new Set<Declaration>([startDecl]);
    const queue: Declaration[] = [startDecl];
    let hasMutation = (objectMutations.get(startDecl)?.length ?? 0) > 0;
    for (let i = 0; i < queue.length; i++) {
      for (const alias of objectAliases.get(queue[i]!) ?? []) {
        if (seen.has(alias)) continue;
        seen.add(alias);
        if ((objectMutations.get(alias)?.length ?? 0) > 0) hasMutation = true;
        queue.push(alias);
      }
    }
    if (!hasMutation) return false;
    const fn = ctx.fnOf.get(readNode);
    if (!fn?.node) return true;
    for (const d of seen) {
      if (d.site.type !== "VariableDeclarator" || ctx.fnOf.get(d.site) !== fn) return true;
      for (const m of objectMutations.get(d) ?? []) {
        if (!isStrictlyAfterRead(readNode, m, fn)) return true;
      }
    }
    return false;
  };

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
  const isMathCall = (node: N, method: "min" | "max"): boolean => {
    if (node.type !== "CallExpression" || node.arguments.length === 0) return false;
    if ((node.arguments as N[]).some((a) => a.type === "SpreadElement")) return false;
    const callee = unwrap(node.callee);
    if (callee.type !== "MemberExpression" || memberName(callee) !== method) return false;
    const obj = unwrap(callee.object);
    return obj.type === "Identifier" && obj.name === "Math" && !declared(obj, ctx.fnOf.get(obj)!);
  };
  const evalStaticNumber = (root: Value, depth = 0, budget = { steps: 0 }): number | null => {
    if (depth > 32 || ++budget.steps > DEPENDENCY_LIMIT) return null;
    const node = unwrap(root.node);
    if (node.type === "Literal") {
      return typeof node.value === "number" && Number.isFinite(node.value) ? node.value : null;
    }
    if (node.type === "Identifier") {
      if (usesAt.has(node)) return null;
      const other = valueOf(node);
      if (other) return evalStaticNumber({ ...root, node: other }, depth + 1, budget);
      const arg = argument(root);
      return arg ? evalStaticNumber(arg, depth + 1, budget) : null;
    }
    if (node.type === "UnaryExpression" && (node.operator === "+" || node.operator === "-")) {
      const inner = evalStaticNumber({ ...root, node: node.argument }, depth + 1, budget);
      if (inner === null) return null;
      const v = node.operator === "-" ? -inner : inner;
      return Number.isFinite(v) ? v : null;
    }
    if (node.type === "BinaryExpression" && ["+", "-", "*", "/"].includes(node.operator)) {
      const lv = evalStaticNumber({ ...root, node: node.left }, depth + 1, budget);
      if (lv === null) return null;
      const rv = evalStaticNumber({ ...root, node: node.right }, depth + 1, budget);
      if (rv === null || (node.operator === "/" && rv === 0)) return null;
      const v =
        node.operator === "+" ? lv + rv
        : node.operator === "-" ? lv - rv
        : node.operator === "*" ? lv * rv
        : lv / rv;
      return Number.isFinite(v) ? v : null;
    }
    if (node.type === "CallExpression") {
      const mathKind = isMathCall(node, "min") ? "min" : isMathCall(node, "max") ? "max" : null;
      if (mathKind) {
        let acc: number | null = null;
        for (const arg of node.arguments as N[]) {
          const v = evalStaticNumber({ ...root, node: arg }, depth + 1, budget);
          if (v === null) return null;
          acc = acc === null ? v : mathKind === "min" ? Math.min(acc, v) : Math.max(acc, v);
        }
        return acc;
      }
      const conv = convertKind(node);
      if (conv) {
        const inner = resolve({ ...root, node: conv.arg }, "condition");
        const innerNode = unwrap(inner.node);
        const raw =
          innerNode.type === "Literal" && (typeof innerNode.value === "number" || typeof innerNode.value === "string")
            ? innerNode.value
            : evalStaticNumber(inner, depth + 1, budget);
        if (raw === null) return null;
        const converted = conv.kind === "parseInt10" ? Number.parseInt(String(raw), 10) : Number(raw);
        return Number.isFinite(converted) ? converted : null;
      }
      const single = singleReturn(node, root.frame);
      return single ? evalStaticNumber(single, depth + 1, budget) : null;
    }
    return null;
  };
  const argument = ({ node, frame }: Value, allowPropWrites = false): Value | null => {
    const d = declarationOf(node, ctx);
    if (!d || (allowPropWrites ? varWrites.has(d) : writes.has(d))) return null;
    for (let f = frame; f; f = f.parent) {
      if (f.fn !== d.scope) continue;
      const i = d.site.type === "Identifier" ? f.fn.params.indexOf(d.site) : -1;
      const arg = f.call.arguments[i];
      return arg ? { node: arg, frame: f.parent } : null;
    }
    return null;
  };
  const singleReturn = (call: N, frame: Frame | null): Value | null => {
    const results = returned(call, frame);
    const result = results.length === 1 ? results[0] : undefined;
    if (!result) return null;
    const body = result.frame!.fn.body;
    if (
      body.type === "BlockStatement" &&
      (body.body.at(-1)?.type !== "ReturnStatement" ||
        body.body.at(-1)?.argument !== result.node ||
        !body.body.slice(0, -1).every((n: N) => n.type === "VariableDeclaration" || n.type === "ExpressionStatement"))
    ) {
      return null;
    }
    return result;
  };
  const resolve = (root: Value, mode?: "duration" | "condition"): Value => {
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
      } else if (mode && node.type === "CallExpression") {
        const other = mode === "duration" ? convert(node) : null;
        if (other) v = { ...v, node: other };
        else {
          const result = singleReturn(node, v.frame);
          if (!result) return v;
          v = result;
        }
      } else return v;
    }
    return v;
  };
  const binding = ({ node, frame }: Value): string | undefined => {
    if (node.type !== "MemberExpression") return usesAt.get(node)?.binding;
    const name = envBindingName(memberName(node));
    if (name === null) return undefined;
    const base = resolve({ node: node.object, frame }).node;
    return isEnvRoot(base, ctx.fnOf.get(base)!) ? name : undefined;
  };
  const option = (arg: N | undefined) => {
    if (!arg) return {};
    const argNode = unwrap(arg);
    const argDecl = argNode.type === "Identifier" ? declarationOf(argNode, ctx) : null;
    if (argDecl && isMutatedBeforeRead(argDecl, argNode)) return { cache_ttl_seconds: null };
    const options = resolve({ node: arg, frame: null }).node;
    if (options.type === "Literal" && (options.value === null || typeof options.value === "string")) return {};
    const value = propertyValue(options, "cacheTtl");
    if (value === undefined) return {};
    if (value === null) return { cache_ttl_seconds: null };
    let amount = resolve({ node: value, frame: null }, "duration");
    const { node } = amount;
    const ms = node.type === "BinaryExpression" && node.operator === "/" && unwrap(node.right).type === "Literal" && unwrap(node.right).value === 1000;
    if (ms) amount = resolve({ ...amount, node: node.left }, "duration");
    const name = binding(amount);
    if (name) return ms ? { cache_ttl_ms_var: name } : { cache_ttl_var: name };
    const raw = evalStaticNumber({ node: value, frame: null });
    return { cache_ttl_seconds: raw !== null && Number.isFinite(raw) && raw >= 0 ? raw : null };
  };
  const cacheReference = (
    value: Value, allowPropWrites: boolean, allowUnknown: boolean,
  ): (CacheAccess & { prefixUnknown: boolean }) | null => {
    const steps: (string | null)[] = [];
    const seen = new Set<N>();
    let base = value;
    while (seen.size < DEPENDENCY_LIMIT) {
      const node = unwrap(base.node);
      if (seen.has(node)) return null;
      seen.add(node);
      if (node.type === "MemberExpression") {
        const name = node.optional ? null : memberName(node);
        if (name === null && !allowUnknown) return null;
        steps.unshift(name);
        base = { node: node.object, frame: base.frame };
      } else if (node.type === "Identifier") {
        const owner = declarationOf(node, ctx);
        if (allowUnknown && owner && reassignedObjectAliases.has(owner)) return { owner, path: [], prefixUnknown: true };
        const arg = argument({ ...base, node }, allowPropWrites);
        // A property write does not rebind an alias to the cache object.
        const init = allowPropWrites && owner && !varWrites.has(owner) && owner.site.end <= node.start
          ? initial(owner, node)
          : valueOf(node);
        if (arg) base = arg;
        else if (init && ["Identifier", "MemberExpression", "ThisExpression"].includes(unwrap(init).type)) base = { node: init, frame: base.frame };
        else {
          if (!owner) return null;
          const path: string[] = [];
          for (const step of steps) {
            if (step === null) return { owner, path, prefixUnknown: true };
            path.push(step);
          }
          return { owner, path, prefixUnknown: false };
        }
      } else if (node.type === "ThisExpression") {
        if (base.frame?.receiver) base = base.frame.receiver;
        else return null;
      } else return null;
    }
    return null;
  };
  const cacheAccess = (value: Value, allowPropWrites = false): CacheAccess | null =>
    cacheReference(value, allowPropWrites, false);
  const cacheAliasOwners = new Map<Declaration, Declaration[]>();
  const cacheAccessPrefix = (target: N, frame: Frame | null = null): CacheLocation | null => {
    const access = cacheReference({ node: target, frame }, true, true);
    if (access && access.owner.scope === ctx.nodes[0] && !reassignedObjectAliases.has(access.owner)) {
      return { owners: [access.owner], path: access.path, prefixUnknown: access.prefixUnknown };
    }
    let base = unwrap(target);
    while (base.type === "MemberExpression") base = unwrap(base.object);
    const decl = access?.owner ?? (base.type === "Identifier" ? declarationOf(base, ctx) : null);
    if (!decl) return null;
    // A reassigned alias can refer to different objects or to a sub-object.
    let owners = cacheAliasOwners.get(decl);
    if (!owners) {
      const reachable = new Set([decl]);
      for (const owner of reachable) {
        for (const alias of objectAliases.get(owner) ?? []) reachable.add(alias);
      }
      owners = [...reachable].filter((owner) => owner.scope === ctx.nodes[0]);
      for (const alias of reachable) cacheAliasOwners.set(alias, owners);
    }
    return owners.length ? { owners, path: [], prefixUnknown: true } : null;
  };
  type CachePropertyWrite = { path: string[]; prefixUnknown: boolean; value: N | null; unknownMutation: boolean; node: N };
  const cachePropertyWrites = new Map<Declaration, CachePropertyWrite[]>();
  const recordCacheWrite = (owners: Declaration[], write: CachePropertyWrite) => {
    for (const owner of owners) {
      (cachePropertyWrites.get(owner) ?? cachePropertyWrites.set(owner, []).get(owner)!).push(write);
    }
  };
  for (const mutations of directPropMutations.values()) {
    for (const { node, target } of mutations) {
      const location = cacheAccessPrefix(target);
      if (!location) continue;
      const { owners, path, prefixUnknown } = location;
      const plain = !prefixUnknown && node.type === "AssignmentExpression" && node.operator === "=" && unwrap(node.left) === target;
      recordCacheWrite(owners, { path, prefixUnknown, value: plain ? node.right : null, unknownMutation: !plain, node });
    }
  }
  const isObjectMutatingBuiltin = (call: N): { kind: "assign" | "other"; method: string; target: N } | null => {
    const callee = unwrap(call.callee);
    if (callee.type !== "MemberExpression" || call.arguments.length < 2) return null;
    const obj = unwrap(callee.object);
    const method = memberName(callee);
    if (method === null || obj.type !== "Identifier" || declared(obj, ctx.fnOf.get(obj)!)) return null;
    if (obj.name === "Object" && ["assign", "defineProperty", "defineProperties", "setPrototypeOf"].includes(method)) {
      return { kind: method === "assign" ? "assign" : "other", method, target: call.arguments[0]! };
    }
    if (obj.name === "Reflect" && ["set", "deleteProperty", "defineProperty", "setPrototypeOf"].includes(method)) {
      return { kind: "other", method, target: call.arguments[0]! };
    }
    return null;
  };
  function* builtinCacheWrites(node: N, method: string, { path, prefixUnknown }: CacheLocation): Iterable<CachePropertyWrite> {
    if (method === "assign") {
      if (!prefixUnknown) {
        const sources = (node.arguments as N[]).slice(1);
        const assigned = new Map<string, N>();
        const plainSources = sources.every((arg) => {
          if (arg.type === "SpreadElement") return false;
          const src = unwrap(arg);
          if (src.type !== "ObjectExpression") return false;
          for (const p of src.properties as N[]) {
            if (p.type !== "Property" || p.kind !== "init" || p.method) return false;
            const propKey = keyName(p.key, p.computed);
            if (propKey === null || propKey === "__proto__") return false;
            assigned.set(propKey, p.value);
          }
          return true;
        });
        if (plainSources) {
          for (const [propKey, val] of assigned) {
            yield { path: [...path, propKey], prefixUnknown: false, value: val, unknownMutation: false, node };
          }
          return;
        }
      }
      yield { path, prefixUnknown: true, value: null, unknownMutation: true, node };
      return;
    }
    const keyed = method !== "defineProperties";
    const key = keyed && !prefixUnknown && node.arguments[1]?.type !== "SpreadElement" ? literalString(node.arguments[1]) : null;
    yield {
      path: key === null ? path : [...path, key],
      prefixUnknown: key === null,
      value: null,
      unknownMutation: true,
      node,
    };
  }
  for (const node of ctx.nodes) {
    if (node.type !== "CallExpression") continue;
    const mutation = isObjectMutatingBuiltin(node);
    if (!mutation || mutation.method === "setPrototypeOf") continue;
    const location = cacheAccessPrefix(mutation.target);
    if (!location) continue;
    for (const write of builtinCacheWrites(node, mutation.method, location)) recordCacheWrite(location.owners, write);
  }
  const evalFlow: StaticEvalFlow = { resolve, evalStaticNumber };
  const truthCache = new Map<N, boolean | null>();
  type StmtCompletion = {
    fallsThrough: boolean;
    unlabeledBreak: boolean;
    unlabeledContinue: boolean;
    labeledBreaks?: ReadonlySet<string>;
    labeledContinues?: ReadonlySet<string>;
  };
  const NORMAL: StmtCompletion = { fallsThrough: true, unlabeledBreak: false, unlabeledContinue: false };
  const ABRUPT: StmtCompletion = { fallsThrough: false, unlabeledBreak: false, unlabeledContinue: false };
  const completionCache = new Map<N, StmtCompletion>();
  type BlockAbruptInfo = { indexOf: Map<N, number>; firstAbrupt: number };
  const blockAbruptCache = new Map<N, BlockAbruptInfo>();
  const frameBlockAbruptCache = new WeakMap<Frame, Map<N, BlockAbruptInfo>>();
  type BlockEarlyExitInfo = { indexOf: Map<N, number>; firstEarlyExit: number };
  const blockEarlyExitCache = new Map<N, BlockEarlyExitInfo>();

  const truthOf = (expr: N, frame: Frame | null): boolean | null => {
    if (frame !== null) return staticTruthiness(ctx, { node: expr, frame }, evalFlow);
    const cached = truthCache.get(expr);
    if (cached !== undefined) return cached;
    const truth = staticTruthiness(ctx, { node: expr, frame }, evalFlow);
    truthCache.set(expr, truth);
    return truth;
  };
  const isStaticNonNullish = (expr: N, frame: Frame | null): boolean => {
    const value = { node: expr, frame };
    const primitive = staticPrimitive(ctx, value, evalFlow);
    if (primitive !== null && primitive.value !== null && primitive.value !== undefined) return true;
    const { type } = resolve(value, "condition").node;
    return (
      type === "ObjectExpression" || type === "ArrayExpression" || type === "FunctionExpression" ||
      type === "ArrowFunctionExpression" || type === "ClassExpression" || type === "TemplateLiteral" ||
      truthOf(expr, frame) === true
    );
  };
  const isStaticNullish = (expr: N, frame: Frame | null): boolean => {
    const p = staticPrimitive(ctx, { node: expr, frame }, evalFlow);
    return p !== null && (p.value === null || p.value === undefined);
  };
  function mergeSets(a?: ReadonlySet<string>, b?: ReadonlySet<string>): ReadonlySet<string> | undefined {
    if (!a?.size) return b?.size ? b : undefined;
    return b?.size ? new Set([...a, ...b]) : a;
  }
  function withoutLabel(s: ReadonlySet<string> | undefined, label: string | undefined): ReadonlySet<string> | undefined {
    if (!s?.size) return undefined;
    if (label === undefined || !s.has(label)) return s;
    const remaining = new Set(s);
    remaining.delete(label);
    return remaining.size ? remaining : undefined;
  }
  function unionCompletion(a: StmtCompletion, b: StmtCompletion): StmtCompletion {
    return {
      fallsThrough: a.fallsThrough || b.fallsThrough,
      unlabeledBreak: a.unlabeledBreak || b.unlabeledBreak,
      unlabeledContinue: a.unlabeledContinue || b.unlabeledContinue,
      labeledBreaks: mergeSets(a.labeledBreaks, b.labeledBreaks),
      labeledContinues: mergeSets(a.labeledContinues, b.labeledContinues),
    };
  }
  function unwrapLabeledLoop(stmt: N | null | undefined): N | null {
    while (stmt?.type === "LabeledStatement") stmt = stmt.body;
    return stmt && LOOPS.has(stmt.type) ? stmt : null;
  }
  function stmtListCompletion(list: N[], frame: Frame | null, depth: number): StmtCompletion {
    let completion = NORMAL;
    for (const stmt of list) {
      const next = stmtCompletion(stmt, frame, depth);
      if (next === NORMAL) continue;
      completion = { ...unionCompletion(completion, next), fallsThrough: next.fallsThrough };
      if (!completion.fallsThrough) break;
    }
    return completion;
  }
  function stmtCompletion(stmt: N | null | undefined, frame: Frame | null, depth = 0): StmtCompletion {
    if (!stmt || depth > 32) return NORMAL;
    const cache = frame === null && depth === 0 ? completionCache : null;
    const cached = cache?.get(stmt);
    if (cached !== undefined) return cached;
    const compute = (): StmtCompletion => {
      if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") return ABRUPT;
      if (stmt.type === "BreakStatement") {
        const label = stmt.label?.name as string | undefined;
        return label ? { ...ABRUPT, labeledBreaks: new Set([label]) } : { ...ABRUPT, unlabeledBreak: true };
      }
      if (stmt.type === "ContinueStatement") {
        const label = stmt.label?.name as string | undefined;
        return label ? { ...ABRUPT, labeledContinues: new Set([label]) } : { ...ABRUPT, unlabeledContinue: true };
      }
      if (stmt.type === "BlockStatement") {
        return stmtListCompletion(stmt.body as N[], frame, depth + 1);
      }
      if (stmt.type === "LabeledStatement") {
        const label = stmt.label?.name as string | undefined;
        const inner = stmtCompletion(stmt.body, frame, depth + 1);
        const caughtBreak = Boolean(label && inner.labeledBreaks?.has(label));
        const loopTarget = unwrapLabeledLoop(stmt.body);
        const caughtContinue = loopTarget !== null && Boolean(label && inner.labeledContinues?.has(label));
        const continueCanExit = caughtContinue && (loopTarget.type !== "DoWhileStatement" || truthOf(loopTarget.test, frame) !== true);
        return {
          ...inner,
          fallsThrough: inner.fallsThrough || caughtBreak || continueCanExit,
          labeledBreaks: withoutLabel(inner.labeledBreaks, label),
          labeledContinues: caughtContinue ? withoutLabel(inner.labeledContinues, label) : inner.labeledContinues,
        };
      }
      if (stmt.type === "DoWhileStatement") {
        const inner = stmtCompletion(stmt.body, frame, depth + 1);
        const testAlwaysTrue = truthOf(stmt.test, frame) === true;
        return {
          ...inner,
          fallsThrough: inner.unlabeledBreak || ((inner.fallsThrough || inner.unlabeledContinue) && !testAlwaysTrue),
          unlabeledBreak: false,
          unlabeledContinue: false,
        };
      }
      if (LOOPS.has(stmt.type)) {
        if ((stmt.type === "ForStatement" || stmt.type === "WhileStatement") && stmt.test && truthOf(stmt.test, frame) === false) {
          return NORMAL;
        }
        const inner = stmtCompletion(stmt.body, frame, depth + 1);
        return { ...inner, fallsThrough: true, unlabeledBreak: false, unlabeledContinue: false };
      }
      if (stmt.type === "SwitchStatement") {
        let completion = NORMAL;
        for (const switchCase of stmt.cases as N[]) {
          const inner = stmtListCompletion(switchCase.consequent as N[], frame, depth + 1);
          completion = unionCompletion(completion, inner);
        }
        return { ...completion, unlabeledBreak: false };
      }
      if (stmt.type === "IfStatement") {
        const truth = truthOf(stmt.test, frame);
        if (truth === true) return stmtCompletion(stmt.consequent, frame, depth + 1);
        if (truth === false) return stmtCompletion(stmt.alternate, frame, depth + 1);
        return unionCompletion(
          stmtCompletion(stmt.consequent, frame, depth + 1),
          stmtCompletion(stmt.alternate, frame, depth + 1),
        );
      }
      if (stmt.type === "TryStatement") {
        const fin = stmtCompletion(stmt.finalizer, frame, depth + 1);
        if (!fin.fallsThrough) return fin;
        const block = stmtCompletion(stmt.block, frame, depth + 1);
        const body = stmt.handler ? unionCompletion(block, stmtCompletion(stmt.handler.body, frame, depth + 1)) : block;
        return { ...unionCompletion(body, fin), fallsThrough: body.fallsThrough };
      }
      return NORMAL;
    };
    const completion = compute();
    cache?.set(stmt, completion);
    return completion;
  }
  function getBlockAbruptInfo(block: N, frame: Frame | null): BlockAbruptInfo {
    let cache = blockAbruptCache;
    if (frame !== null) {
      const perFrame = frameBlockAbruptCache.get(frame);
      cache = perFrame ?? new Map();
      if (!perFrame) frameBlockAbruptCache.set(frame, cache);
    }
    const cached = cache.get(block);
    if (cached) return cached;
    const list = (block.type === "SwitchCase" ? block.consequent : block.body) as N[];
    const indexOf = new Map<N, number>();
    let firstAbrupt = list.length;
    for (const [i, stmt] of list.entries()) {
      indexOf.set(stmt, i);
      if (firstAbrupt === list.length && !stmtCompletion(stmt, frame).fallsThrough) firstAbrupt = i;
    }
    const info = { indexOf, firstAbrupt };
    cache.set(block, info);
    return info;
  }
  const isUnreachableIn = (node: N, stopAt: N | null, frame: Frame | null): boolean => {
    for (let cur = node, p = ctx.parent.get(cur); p && p !== stopAt; cur = p, p = ctx.parent.get(p)) {
      if (p.type === "IfStatement" || p.type === "ConditionalExpression") {
        const truth = truthOf(p.test, frame);
        if ((truth === false && p.consequent === cur) || (truth === true && p.alternate === cur)) return true;
      } else if (p.type === "LogicalExpression" && p.right === cur) {
        if (
          (p.operator === "&&" && truthOf(p.left, frame) === false) ||
          (p.operator === "||" && truthOf(p.left, frame) === true) ||
          (p.operator === "??" && isStaticNonNullish(p.left, frame))
        ) return true;
      } else if (p.type === "AssignmentExpression" && p.right === cur) {
        if (
          (p.operator === "&&=" && truthOf(p.left, frame) === false) ||
          (p.operator === "||=" && truthOf(p.left, frame) === true) ||
          (p.operator === "??=" && isStaticNonNullish(p.left, frame))
        ) return true;
      } else if (p.type === "WhileStatement" && p.body === cur) {
        if (truthOf(p.test, frame) === false) return true;
      } else if (p.type === "ForStatement" && (p.body === cur || p.update === cur) && p.test) {
        if (truthOf(p.test, frame) === false) return true;
      } else if (p.type === "BlockStatement" || p.type === "SwitchCase" || p.type === "Program") {
        const info = getBlockAbruptInfo(p, frame);
        const idx = info.indexOf.get(cur);
        if (idx !== undefined && info.firstAbrupt < idx) return true;
      }
    }
    return false;
  };

  const dependencies = (root: Value, followMembers = true, unconditional = false): Value[] | null => {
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
          else if (unconditional) return null;
        }
      } else if (n.type === "Identifier") {
        if (unconditional) {
          const name = binding(value);
          if (!name || !CACHE_VAR.test(name)) return null;
        }
      } else if (n.type === "MemberExpression") {
        const name = binding(value);
        if (unconditional) {
          if (!name || !CACHE_VAR.test(name)) return null;
          continue;
        }
        if (!followMembers || name) continue;
        add(n.object);
        if (n.computed) add(n.property);
      } else if (n.type === "CallExpression") {
        const conv = convertKind(n);
        if (conv) {
          if (unconditional && conv.kind === "parseInt10") {
            // Parsing a computed number can truncate an exponent, so only a direct binding supplies a duration here.
            let leaf = resolve({ node: conv.arg, frame }, "condition");
            const { node } = leaf;
            if (node.type === "LogicalExpression" && (node.operator === "??" || node.operator === "||") && unwrap(node.right).type === "Literal") {
              leaf = resolve({ ...leaf, node: node.left }, "condition");
            }
            if (!binding(leaf)) return null;
            pending.push(leaf);
          } else add(conv.arg);
        } else if (unconditional) {
          const single = singleReturn(n, frame);
          if (!single) return null;
          pending.push(single);
        } else {
          // Check reachability here because evaluating a condition can itself resolve calls through returned.
          for (const value of returned(n, frame)) {
            const ret = ctx.parent.get(value.node);
            if (ret?.type === "ReturnStatement" && isUnreachableIn(ret, value.frame!.fn, value.frame)) continue;
            pending.push(value);
          }
        }
      } else if (n.type === "NewExpression") {
        if (!unconditional) add(...(n.arguments as N[]).filter((a) => a.type !== "SpreadElement"));
        else return null;
      } else if (n.type === "BinaryExpression") {
        if (!unconditional || n.operator === "+") add(n.left, n.right);
        else return null;
      } else if (n.type === "LogicalExpression") {
        if (!unconditional) {
          if (n.operator === "??") {
            if (isStaticNonNullish(n.left, frame)) add(n.left);
            else if (isStaticNullish(n.left, frame)) add(n.right);
            else add(n.left, n.right);
          } else {
            const truth = truthOf(n.left, frame);
            const shortCircuitValue = n.operator === "||";
            if (truth === null) add(n.left, n.right);
            else if (truth === shortCircuitValue) add(n.left);
            else add(n.right);
          }
        } else if (n.operator === "??" || n.operator === "||") add(n.left);
        else return null;
      } else if (n.type === "UnaryExpression") {
        if (!unconditional || n.operator === "+") add(n.argument);
        else return null;
      } else if (n.type === "AwaitExpression") {
        add(n.argument);
      } else if (n.type === "ConditionalExpression") {
        if (unconditional) return null;
        const truth = truthOf(n.test, frame);
        if (truth === true) add(n.consequent);
        else if (truth === false) add(n.alternate);
        else add(n.consequent, n.alternate);
      } else if (unconditional) {
        if (n.type !== "Literal" || typeof n.value !== "number" || !Number.isFinite(n.value) || n.value < 0) return null;
      }
    }
    return out;
  };
  const isPureBuiltinCall = (call: N): boolean => {
    if (isClock(call, ctx) || convertKind(call) !== null) return true;
    const callee = unwrap(call.callee);
    if (callee.type === "Identifier" && !declared(callee, ctx.fnOf.get(callee)!)) {
      return (
        callee.name === "String" ||
        callee.name === "Boolean" ||
        callee.name === "parseFloat" ||
        callee.name === "isNaN" ||
        callee.name === "isFinite"
      );
    }
    if (callee.type === "MemberExpression") {
      const obj = unwrap(callee.object);
      const mName = memberName(callee);
      if (obj.type === "Identifier" && !declared(obj, ctx.fnOf.get(obj)!)) {
        if (obj.name === "Math" || obj.name === "console") return true;
        if (obj.name === "Response" && (mName === "json" || mName === "redirect" || mName === "error")) return true;
      }
    }
    return false;
  };
  const mutationPath = (lhs: N): (string | null)[] | null => {
    const path: (string | null)[] = [];
    let cur = unwrap(lhs);
    while (cur.type === "MemberExpression") {
      path.unshift(memberName(cur));
      cur = unwrap(cur.object);
    }
    return path.length > 0 && cur.type === "Identifier" ? path : null;
  };
  const isPropOverwritten = (d: Declaration, prop: string | null): boolean => {
    if (varWrites.has(d)) return true;
    for (const { target } of directPropMutations.get(d) ?? []) {
      const path = mutationPath(target);
      if (!path) return true;
      if (prop === null || path[0] === null || path[0] === prop) return true;
    }
    for (const m of objectMutations.get(d) ?? []) {
      if (m.type !== "CallExpression") continue;
      const mut = isObjectMutatingBuiltin(m);
      if (!mut) continue;
      const acc = cacheAccess({ node: mut.target, frame: null }, true);
      if (acc && acc.owner === d && (acc.path.length === 0 || prop === null || acc.path[0] === prop)) return true;
    }
    return false;
  };
  const isFnNode = (n: N): boolean =>
    n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";
  const resolveFunctionValue = (val: Value, depth = 0): N | null => {
    if (depth > 8) return null;
    const node = unwrap(val.node);
    if (isFnNode(node)) return node;
    if (node.type === "Identifier") {
      const arg = argument({ node, frame: val.frame }, true);
      if (arg) return resolveFunctionValue(arg, depth + 1);
      const d = declarationOf(node, ctx);
      if (!d || varWrites.has(d)) return null;
      if (isFnNode(d.site)) return d.site;
      if (d.site.type === "VariableDeclarator" && d.site.init) return resolveFunctionValue({ node: d.site.init, frame: null }, depth + 1);
      return null;
    }
    if (node.type === "MemberExpression") {
      const prop = memberName(node);
      if (prop === null || node.optional) return null;
      const obj = resolveObjectValue({ node: node.object, frame: val.frame }, prop, depth + 1);
      return obj ? resolveMethodProp(obj, prop, depth + 1) : null;
    }
    return null;
  };
  const resolveObjectValue = (val: Value, prop: string | null, depth = 0): N | null => {
    if (depth > 8) return null;
    const node = unwrap(val.node);
    if (node.type === "ObjectExpression" || node.type === "NewExpression" || node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      return node;
    }
    if (node.type === "ThisExpression") {
      return val.frame?.receiver ? resolveObjectValue(val.frame.receiver, prop, depth + 1) : null;
    }
    if (node.type === "Identifier") {
      const arg = argument({ node, frame: val.frame }, true);
      if (arg) return resolveObjectValue(arg, prop, depth + 1);
      const d = declarationOf(node, ctx);
      if (!d || isPropOverwritten(d, prop)) return null;
      if (d.site.type === "ClassDeclaration") return d.site;
      if (d.site.type === "VariableDeclarator" && d.site.init) return resolveObjectValue({ node: d.site.init, frame: null }, prop, depth + 1);
      return null;
    }
    if (node.type === "MemberExpression") {
      const key = memberName(node);
      if (key === null || node.optional) return null;
      const parentObj = resolveObjectValue({ node: node.object, frame: val.frame }, key, depth + 1);
      if (!parentObj || parentObj.type !== "ObjectExpression") return null;
      const propVal = propertyValue(parentObj, key);
      return propVal ? resolveObjectValue({ node: propVal, frame: null }, prop, depth + 1) : null;
    }
    return null;
  };
  const resolveMethodProp = (objNode: N, prop: string, depth = 0): N | null => {
    if (depth > 8) return null;
    if (objNode.type === "ObjectExpression") {
      const p = (objNode.properties as N[]).findLast((p) => {
        const name = p.type === "Property" ? keyName(p.key, p.computed) : null;
        return name === null || name === prop;
      });
      if (!p || p.type !== "Property" || p.kind !== "init" || keyName(p.key, p.computed) !== prop) return null;
      return resolveFunctionValue({ node: p.value, frame: null }, depth + 1);
    }
    const wantStatic = objNode.type === "ClassDeclaration" || objNode.type === "ClassExpression";
    const cls = wantStatic ? objNode : objNode.type === "NewExpression" ? resolveObjectValue({ node: objNode.callee, frame: null }, null, depth + 1) : null;
    if (!cls || (cls.type !== "ClassDeclaration" && cls.type !== "ClassExpression")) return null;
    const elems = (cls.body?.body ?? []) as N[];
    const m = elems.findLast((el) => {
      if (Boolean(el.static) !== wantStatic) return false;
      if (el.type === "MethodDefinition" && el.kind === "method") {
        const name = keyName(el.key, el.computed);
        return name === null || name === prop;
      }
      if (el.type === "PropertyDefinition") {
        const name = keyName(el.key, el.computed);
        return name === null || name === prop;
      }
      return false;
    });
    if (!m || keyName(m.key, m.computed) !== prop) return null;
    const fnNode = m.type === "MethodDefinition" || m.type === "PropertyDefinition" ? m.value : null;
    return fnNode ? resolveFunctionValue({ node: fnNode, frame: null }, depth + 1) : null;
  };
  const resolveCallee = (call: N, frame: Frame | null, allowAsync = false): { fn: N; receiver: Value | null } | null => {
    if ((call.arguments as N[]).some((a) => a.type === "SpreadElement")) return null;
    const callee = unwrap(call.callee);
    if (callee.type === "MemberExpression") {
      const prop = memberName(callee);
      if (prop === null || callee.optional) return null;
      const objNode = resolveObjectValue({ node: callee.object, frame }, prop);
      if (!objNode) return null;
      const fn = resolveMethodProp(objNode, prop);
      if (!fn || (!allowAsync && fn.async) || fn.generator) return null;
      const instanceFieldArrow = objNode.type === "NewExpression" && fn.type === "ArrowFunctionExpression";
      const receiver =
        fn.type !== "ArrowFunctionExpression" || instanceFieldArrow
          ? { node: callee.object, frame }
          : frame && within(fn, frame.fn)
            ? (frame.receiver ?? null)
            : null;
      return { fn, receiver };
    }
    const fn = resolveFunctionValue({ node: callee, frame });
    if (!fn || (!allowAsync && fn.async) || fn.generator) return null;
    return { fn, receiver: null };
  };
  function* exprCacheRefs(expr: N, frame: Frame | null): Iterable<CacheLocation> {
    const e = unwrap(expr);
    if (e.type === "Identifier" || e.type === "MemberExpression" || e.type === "ThisExpression") {
      const location = cacheAccessPrefix(e, frame);
      if (location) yield location;
    } else if (e.type === "ObjectExpression") {
      for (const p of e.properties as N[]) {
        if (p.type === "SpreadElement") yield* exprCacheRefs(p, frame);
        else if (p.type === "Property" && p.value) yield* exprCacheRefs(p.value, frame);
      }
    } else if (e.type === "ArrayExpression") {
      for (const el of e.elements as (N | null)[]) {
        if (el) yield* exprCacheRefs(el, frame);
      }
    } else if (e.type === "ConditionalExpression") {
      yield* exprCacheRefs(e.consequent, frame);
      yield* exprCacheRefs(e.alternate, frame);
    } else if (e.type === "LogicalExpression") {
      yield* exprCacheRefs(e.left, frame);
      yield* exprCacheRefs(e.right, frame);
    } else if (e.type === "SequenceExpression" && e.expressions.length > 0) {
      yield* exprCacheRefs(e.expressions.at(-1)!, frame);
    } else if (e.type === "SpreadElement") {
      yield* exprCacheRefs(e.argument, frame);
    }
  }
  const scopedWrites = new Map<N, { writes: Map<Declaration, ScopedCacheWrite[]>; visitedNodes: Set<N> }>();
  const scopeCacheWrites = (scope: N) => {
    const cached = scopedWrites.get(scope);
    if (cached) return cached;
    const writes = new Map<Declaration, ScopedCacheWrite[]>();
    const visitedNodes = new Set<N>();
    const record = (owners: Declaration[], write: ScopedCacheWrite) => {
      for (const owner of owners) (writes.get(owner) ?? writes.set(owner, []).get(owner)!).push(write);
    };
    const selfSpreadOverrides = (location: CacheLocation, rhs: N, frame: Frame | null): Map<string, N> | null => {
      if (location.prefixUnknown || location.owners.length !== 1) return null;
      const obj = unwrap(rhs);
      if (obj.type !== "ObjectExpression") return null;
      const props = obj.properties as N[];
      if (props.length === 0 || props[0]!.type !== "SpreadElement") return null;
      const spreadLoc = cacheAccessPrefix(props[0]!.argument, frame);
      if (
        !spreadLoc ||
        spreadLoc.prefixUnknown ||
        spreadLoc.owners.length !== 1 ||
        spreadLoc.owners[0] !== location.owners[0] ||
        spreadLoc.path.length !== location.path.length ||
        !spreadLoc.path.every((k, i) => k === location.path[i])
      ) {
        return null;
      }
      const assigned = new Map<string, N>();
      for (const p of props.slice(1)) {
        if (p.type !== "Property" || p.kind !== "init" || p.method) return null;
        const propKey = keyName(p.key, p.computed);
        if (propKey === null || propKey === "__proto__") return null;
        assigned.set(propKey, p.value);
      }
      return assigned;
    };
    const seenFns = new Set([scope]);
    const visit = (root: N, frame: Frame | null, expectedFn: N | null, topSite: N | null, depth: number) => {
      for (const n of nodesWithin(ctx, root)) {
        if (isFnNode(n) || ctx.fnOf.get(n)?.node !== expectedFn) continue;
        const target = mutationTarget(n);
        const siteInScope = topSite ?? n;
        if (target) {
          let unreachable: boolean | undefined;
          for (const leaf of mutationLeaves(target)) {
            const location = cacheAccessPrefix(leaf, frame);
            if (!location) continue;
            // The fallback scan must not re-add writes that were skipped in their call frame.
            visitedNodes.add(n);
            visitedNodes.add(wholeWriteNode(n));
            if ((unreachable ??= isUnreachableIn(n, expectedFn, frame))) break;
            const { owners, path, prefixUnknown } = location;
            const plain = !prefixUnknown && n.type === "AssignmentExpression" && n.operator === "=" && target === leaf;
            if (plain) {
              const overrides = selfSpreadOverrides(location, n.right, frame);
              if (overrides !== null) {
                for (const [propKey, val] of overrides) {
                  record(owners, {
                    path: [...path, propKey], prefixUnknown: false, value: { node: val, frame }, unknownMutation: false, node: n, siteInScope,
                  });
                }
                continue;
              }
            }
            record(owners, {
              path, prefixUnknown, value: plain ? { node: n.right, frame } : null, unknownMutation: !plain, node: n, siteInScope,
            });
          }
        }
        if (n.type !== "CallExpression") continue;
        const mutation = isObjectMutatingBuiltin(n);
        if (mutation && mutation.method !== "setPrototypeOf") {
          const location = cacheAccessPrefix(mutation.target, frame);
          if (!location) continue;
          visitedNodes.add(n);
          if (isUnreachableIn(n, expectedFn, frame)) continue;
          for (const write of builtinCacheWrites(n, mutation.method, location)) {
            record(location.owners, { ...write, value: write.value ? { node: write.value, frame } : null, siteInScope });
          }
          continue;
        }
        if (isUnreachableIn(n, expectedFn, frame)) continue;
        const callee = unwrap(n.callee);
        const args = n.arguments as N[];
        const recordUnknown = (ref: CacheLocation, strictPrefixOnly: boolean, opaqueCall = false) => {
          record(ref.owners, {
            path: ref.path, prefixUnknown: true, value: null, unknownMutation: true, node: n, siteInScope, strictPrefixOnly, opaqueCall,
          });
        };
        const resolved = resolveCallee(n, frame, true);
        if (resolved) {
          const params = resolved.fn.params as N[];
          const restIndex = params.findIndex((p) => p.type === "RestElement");
          const stop = depth >= 8 || seenFns.has(resolved.fn);
          for (const [i, arg] of args.entries()) {
            const param = params[i];
            if (stop || (param && param.type !== "Identifier") || (restIndex >= 0 && i >= restIndex)) {
              for (const ref of exprCacheRefs(arg, frame)) recordUnknown(ref, true);
            }
          }
          if (stop) {
            if (callee.type === "MemberExpression") {
              const receiver = cacheAccessPrefix(callee.object, frame);
              if (receiver) recordUnknown(receiver, false);
            }
          } else {
            seenFns.add(resolved.fn);
            visit(resolved.fn.body, { call: n, fn: resolved.fn, parent: frame, receiver: resolved.receiver }, resolved.fn, siteInScope, depth + 1);
            seenFns.delete(resolved.fn);
          }
          continue;
        }
        if (isPureBuiltinCall(n)) continue;
        if (callee.type === "MemberExpression" && !READ_ONLY_METHODS.has(memberName(callee) ?? "")) {
          const receiver = cacheAccessPrefix(callee.object, frame);
          if (receiver) recordUnknown(receiver, false, true);
        }
        for (const arg of args) {
          for (const ref of exprCacheRefs(arg, frame)) recordUnknown(ref, true, true);
        }
      }
    };
    const expectedFn = scope === ctx.nodes[0] ? null : scope;
    visit(scope, null, expectedFn, null, 0);
    const collected = { writes, visitedNodes };
    scopedWrites.set(scope, collected);
    return collected;
  };
  // A captured cache can be populated after a read, for the next invocation. A whole replacement or a write
  // to the field or its containing object can set the clock. Sibling writes do not affect it.
  const cacheExpiryValues = (field: CacheAccess, scope: N, hitBranch: N | null = null): CacheExpiryValue[] => {
    if (field.owner.scope !== ctx.nodes[0] || field.path.length === 0) return [];
    const readField = (value: Value | null, path: string[]): Value | null => {
      if (!value) return null;
      let node = value.node;
      for (const key of path) {
        const next = propertyValue(unwrap(node), key);
        if (!next) return null;
        node = next;
      }
      return { node, frame: value.frame };
    };
    const matches = (path: string[], strictPrefixOnly = false): boolean =>
      (strictPrefixOnly ? path.length < field.path.length : path.length <= field.path.length) &&
      path.every((key, i) => key === field.path[i]);
    const { writes: scoped, visitedNodes } = scopeCacheWrites(scope);
    const values: CacheExpiryValue[] = [];
    for (const entry of scoped.get(field.owner) ?? []) {
      // The hit-branch analysis handles opaque calls there using the full set of clock fields.
      if (entry.opaqueCall && hitBranch && within(entry.siteInScope, hitBranch)) continue;
      if (!matches(entry.path, entry.strictPrefixOnly)) continue;
      const unknown = entry.prefixUnknown || entry.unknownMutation;
      values.push({ value: unknown ? null : readField(entry.value, field.path.slice(entry.path.length)), unknownMutation: unknown });
    }
    // Static writes the traversal did not reach still contribute evidence about the shared cache.
    const replacements = new Set(wholeVarWriteNodes.get(field.owner));
    for (const { node, value } of writes.get(field.owner) ?? []) {
      if (!replacements.has(node) || visitedNodes.has(node)) continue;
      if (isUnreachableIn(node, ctx.fnOf.get(node)?.node ?? null, null)) continue;
      const unknown = node.type !== "AssignmentExpression" || node.operator !== "=" || unwrap(node.left).type !== "Identifier";
      values.push({ value: value ? readField({ node: value, frame: null }, field.path) : null, unknownMutation: unknown, outsideScope: true });
    }
    for (const { node, path, prefixUnknown, value, unknownMutation } of cachePropertyWrites.get(field.owner) ?? []) {
      if (visitedNodes.has(node) || !matches(path)) continue;
      if (isUnreachableIn(node, ctx.fnOf.get(node)?.node ?? null, null)) continue;
      const unknown = prefixUnknown || unknownMutation;
      values.push({
        value: unknown || !value ? null : readField({ node: value, frame: null }, field.path.slice(path.length)),
        unknownMutation: unknown,
        outsideScope: true,
      });
    }
    return values;
  };
  const isExportedDecl = (d: Declaration): boolean => {
    let cur: N | undefined = d.site;
    for (let i = 0; i < 4 && cur; i++, cur = ctx.parent.get(cur)) {
      if (cur.type === "ExportNamedDeclaration" || cur.type === "ExportDefaultDeclaration") return true;
    }
    return false;
  };
  const writtenOutsideScope = (owner: Declaration, scopeFn: N | null | undefined): boolean => {
    if (isExportedDecl(owner)) return true;
    for (const w of writes.get(owner) ?? []) {
      if (ctx.fnOf.get(w.node)?.node !== scopeFn) return true;
    }
    for (const { node } of directPropMutations.get(owner) ?? []) {
      if (ctx.fnOf.get(node)?.node !== scopeFn) return true;
    }
    return false;
  };
  const getBlockEarlyExitInfo = (block: N): BlockEarlyExitInfo => {
    const cached = blockEarlyExitCache.get(block);
    if (cached) return cached;
    const stmts = (block.type === "BlockStatement" ? block.body : block.consequent) as N[] | undefined;
    const indexOf = new Map<N, number>();
    if (!stmts) {
      const info = { indexOf, firstEarlyExit: 0 };
      blockEarlyExitCache.set(block, info);
      return info;
    }
    const ownerFn = ctx.fnOf.get(block)?.node;
    let firstEarlyExit = stmts.length;
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i]!;
      indexOf.set(stmt, i);
      if (firstEarlyExit !== stmts.length) continue;
      const start = ctx.index.get(stmt);
      if (start === undefined) continue;
      const end = ctx.subtreeEnd[start]!;
      for (let j = start; j < end; j++) {
        const n = ctx.nodes[j]!;
        if (ctx.fnOf.get(n)?.node !== ownerFn) continue;
        if (n.type === "ReturnStatement" || n.type === "ThrowStatement") {
          firstEarlyExit = i;
          break;
        }
      }
    }
    const info = { indexOf, firstEarlyExit };
    blockEarlyExitCache.set(block, info);
    return info;
  };
  const hasEarlyExitBefore = (stmt: N, block: N): boolean => {
    const info = getBlockEarlyExitInfo(block);
    const idx = info.indexOf.get(stmt);
    return idx !== undefined && info.firstEarlyExit < idx;
  };
  const isConditionalInside = (node: N, root: N): boolean => {
    for (let cur: N | undefined = node, p = ctx.parent.get(cur); cur && cur !== root && p; cur = p, p = ctx.parent.get(p)) {
      if ((p.type === "BlockStatement" || p.type === "SwitchCase") && hasEarlyExitBefore(cur, p)) return true;
      if (
        (p.type === "IfStatement" && (cur === p.consequent || cur === p.alternate)) ||
        (p.type === "ConditionalExpression" && (cur === p.consequent || cur === p.alternate)) ||
        (p.type === "LogicalExpression" && cur === p.right) ||
        p.type === "SwitchCase" ||
        p.type === "CatchClause" ||
        (LOOPS.has(p.type) && cur === p.body)
      ) {
        return true;
      }
    }
    return false;
  };
  const mutatedFieldsIn = (
    branch: N,
    candidateOwners: ReadonlySet<Declaration> = new Set(),
    candidateFields: readonly CacheAccess[] = [],
  ): { mutated: CacheAccess[]; opaqueOwners: Set<Declaration> } => {
    const out: CacheAccess[] = [];
    const opaqueOwners = new Set<Declaration>();
    const expectedFn = ctx.fnOf.get(branch)?.node;
    const mayTouchFieldOwner = (acc: CacheAccess | null): boolean =>
      Boolean(
        acc &&
          candidateOwners.has(acc.owner) &&
          candidateFields.some(
            (f) => f.owner === acc.owner && acc.path.length < f.path.length && acc.path.every((k, i) => k === f.path[i]),
          ),
      );
    const markExprOpaqueOwners = (expr: N, frame: Frame | null, seenExprs = new Set<N>()): void => {
      const e = unwrap(expr);
      if (seenExprs.has(e)) return;
      seenExprs.add(e);
      if (e.type === "Identifier" || e.type === "MemberExpression" || e.type === "ThisExpression") {
        const acc = cacheAccess({ node: e, frame }, true);
        if (acc && mayTouchFieldOwner(acc)) opaqueOwners.add(acc.owner);
        return;
      }
      if (e.type === "ObjectExpression") {
        for (const p of e.properties as N[]) {
          if (p.type === "SpreadElement") markExprOpaqueOwners(p.argument, frame, seenExprs);
          else if (p.type === "Property" && p.value) markExprOpaqueOwners(p.value, frame, seenExprs);
        }
      } else if (e.type === "ArrayExpression") {
        for (const el of e.elements as (N | null)[]) {
          if (el) markExprOpaqueOwners(el.type === "SpreadElement" ? el.argument : el, frame, seenExprs);
        }
      } else if (e.type === "ConditionalExpression") {
        markExprOpaqueOwners(e.consequent, frame, seenExprs);
        markExprOpaqueOwners(e.alternate, frame, seenExprs);
      } else if (e.type === "LogicalExpression") {
        markExprOpaqueOwners(e.left, frame, seenExprs);
        markExprOpaqueOwners(e.right, frame, seenExprs);
      }
    };
    const markTargetOpaque = (raw: N, frame: Frame | null) => {
      const target = cacheAccess({ node: raw, frame }, true);
      if (target && (mayTouchFieldOwner(target) || candidateFields.some((f) => sameCacheField(target, f)))) {
        opaqueOwners.add(target.owner);
        return true;
      }
      if (unwrap(raw).type === "MemberExpression" && memberName(unwrap(raw)) === null) {
        const objAcc = cacheAccess({ node: unwrap(raw).object, frame }, true);
        if (mayTouchFieldOwner(objAcc)) {
          opaqueOwners.add(objAcc!.owner);
          return true;
        }
      }
      return false;
    };
    const visit = (root: N, frame: Frame | null, expected: N | null | undefined, seenFns: Set<N>, depth: number, conditional: boolean) => {
      if (depth > 8 || out.length >= 256) {
        for (const owner of candidateOwners) opaqueOwners.add(owner);
        return;
      }
      for (const n of nodesWithin(ctx, root)) {
        if (
          n.type !== "AssignmentExpression" &&
          n.type !== "UpdateExpression" &&
          n.type !== "CallExpression" &&
          !(n.type === "UnaryExpression" && n.operator === "delete")
        ) continue;
        if (ctx.fnOf.get(n)?.node !== expected) continue;
        if (n.type === "UnaryExpression") {
          markTargetOpaque(n.argument, frame);
          continue;
        }
        const isCond = conditional || isConditionalInside(n, root);
        if (n.type === "AssignmentExpression") {
          const lhs = unwrap(n.left);
          if (lhs.type === "MemberExpression" && memberName(lhs) === null) {
            markTargetOpaque(lhs, frame);
            continue;
          }
          const target = cacheAccess({ node: lhs, frame }, true);
          if (target && target.path.length > 0) {
            if (isCond && candidateOwners.has(target.owner)) opaqueOwners.add(target.owner);
            else out.push(target);
            continue;
          }
          if (target && target.path.length === 0) {
            const rhs = unwrap(n.right);
            if (rhs.type === "ObjectExpression") {
              let seenSpread = false;
              for (const p of rhs.properties as N[]) {
                if (p.type === "SpreadElement") {
                  seenSpread = true;
                  if (isCond && candidateOwners.has(target.owner)) opaqueOwners.add(target.owner);
                } else if (seenSpread && p.type === "Property" && p.kind === "init") {
                  const name = keyName(p.key, p.computed);
                  if (name === null) {
                    if (candidateOwners.has(target.owner)) opaqueOwners.add(target.owner);
                  } else if (isCond && candidateOwners.has(target.owner)) {
                    opaqueOwners.add(target.owner);
                  } else {
                    out.push({ owner: target.owner, path: [name] });
                  }
                }
              }
              if (!seenSpread && candidateOwners.has(target.owner)) {
                for (const p of rhs.properties as N[]) {
                  if (p.type !== "Property" || p.kind !== "init") {
                    opaqueOwners.add(target.owner);
                    continue;
                  }
                  const name = keyName(p.key, p.computed);
                  if (name === null) {
                    opaqueOwners.add(target.owner);
                    continue;
                  }
                  const rhsAcc = cacheAccess({ node: p.value, frame }, true);
                  if (!rhsAcc || !sameCacheField(rhsAcc, { owner: target.owner, path: [name] })) {
                    if (isCond) opaqueOwners.add(target.owner);
                    else out.push({ owner: target.owner, path: [name] });
                  }
                }
                if (isCond && (rhs.properties as N[]).length === 0) opaqueOwners.add(target.owner);
              }
            } else if (candidateOwners.has(target.owner)) {
              opaqueOwners.add(target.owner);
            }
          }
        } else if (n.type === "UpdateExpression") {
          const arg = unwrap(n.argument);
          if (arg.type === "MemberExpression" && memberName(arg) === null) {
            markTargetOpaque(arg, frame);
            continue;
          }
          const target = cacheAccess({ node: arg, frame }, true);
          if (target && target.path.length > 0) {
            if (isCond && candidateOwners.has(target.owner)) opaqueOwners.add(target.owner);
            else out.push(target);
          }
        } else if (n.type === "CallExpression") {
          const mut = isObjectMutatingBuiltin(n);
          if (mut?.kind === "assign") {
            const dst = cacheAccess({ node: mut.target, frame }, true);
            if (dst) {
              for (const src of (n.arguments as N[]).slice(1)) {
                if (src.type === "SpreadElement") {
                  if (mayTouchFieldOwner(dst) || candidateFields.some((f) => sameCacheField(dst, f))) opaqueOwners.add(dst.owner);
                  continue;
                }
                const sObj = unwrap(src);
                if (sObj.type !== "ObjectExpression") {
                  if (mayTouchFieldOwner(dst) || candidateFields.some((f) => sameCacheField(dst, f))) opaqueOwners.add(dst.owner);
                  continue;
                }
                for (const p of sObj.properties as N[]) {
                  if (p.type === "SpreadElement") {
                    if (mayTouchFieldOwner(dst) || candidateFields.some((f) => sameCacheField(dst, f))) opaqueOwners.add(dst.owner);
                    continue;
                  }
                  if (p.type === "Property" && p.kind === "init") {
                    const name = keyName(p.key, p.computed);
                    if (name === null) {
                      if (mayTouchFieldOwner(dst) || candidateFields.some((f) => sameCacheField(dst, f))) opaqueOwners.add(dst.owner);
                    } else if (isCond && candidateOwners.has(dst.owner)) {
                      opaqueOwners.add(dst.owner);
                    } else {
                      out.push({ owner: dst.owner, path: [...dst.path, name] });
                    }
                  }
                }
              }
            }
            continue;
          }
          if (mut?.kind === "other") {
            markTargetOpaque(mut.target, frame);
            continue;
          }
          const resolved = resolveCallee(n, frame);
          if (resolved) {
            if (!seenFns.has(resolved.fn)) {
              seenFns.add(resolved.fn);
              visit(resolved.fn.body, { call: n, fn: resolved.fn, parent: frame, receiver: resolved.receiver }, resolved.fn, seenFns, depth + 1, isCond);
              seenFns.delete(resolved.fn);
            }
            continue;
          }
          if (!isPureBuiltinCall(n)) {
            const callee = unwrap(n.callee);
            if (callee.type === "MemberExpression") {
              const recvAcc = cacheAccess({ node: callee.object, frame }, true);
              if (mayTouchFieldOwner(recvAcc)) opaqueOwners.add(recvAcc!.owner);
            }
            for (const a of n.arguments as N[]) {
              if (a.type === "SpreadElement") {
                for (const owner of candidateOwners) opaqueOwners.add(owner);
              } else {
                markExprOpaqueOwners(a, frame);
              }
            }
            for (const owner of candidateOwners) {
              if (writtenOutsideScope(owner, expectedFn)) opaqueOwners.add(owner);
            }
          }
        }
      }
    };
    visit(branch, null, expectedFn, new Set(), 0, false);
    return { mutated: out, opaqueOwners };
  };
  const refsByFnCache = new Map<N, Map<Declaration, N[]>>();
  const refsByFn = (fn: N): Map<Declaration, N[]> => {
    const cached = refsByFnCache.get(fn);
    if (cached) return cached;
    const map = new Map<Declaration, N[]>();
    const expected = fn === ctx.nodes[0] ? null : fn;
    for (const n of nodesWithin(ctx, fn)) {
      if (n.type !== "Identifier") continue;
      if (ctx.fnOf.get(n)?.node !== expected) continue;
      if (namesOnly(ctx, n)) continue;
      const p = ctx.parent.get(n);
      if (p?.type === "VariableDeclarator" && p.id === n) continue;
      if (p?.type === "AssignmentExpression" && unwrap(p.left) === n) continue;
      const d = declarationOf(n, ctx);
      if (!d) continue;
      (map.get(d) ?? map.set(d, []).get(d)!).push(n);
    }
    refsByFnCache.set(fn, map);
    return map;
  };
  const overwrittenBetween = (decl: Declaration, defNode: N, defEnd: number, refNode: N, fn: N, relPath: readonly string[]): boolean => {
    const expected = fn === ctx.nodes[0] ? null : fn;
    const sharesLoop = (w: N): boolean => {
      for (let p = ctx.parent.get(refNode); p && p !== expected; p = ctx.parent.get(p)) {
        if (LOOPS.has(p.type) && within(w, p) && !within(defNode, p)) return true;
      }
      return false;
    };
    for (const w of wholeVarWriteNodes.get(decl) ?? []) {
      if (w === defNode) continue;
      if (ctx.fnOf.get(w)?.node !== expected) return true;
      if ((w.end > defEnd && w.start < refNode.start) || sharesLoop(w)) return true;
    }
    if (relPath.length > 0) {
      for (const { node: m, target } of directPropMutations.get(decl) ?? []) {
        if (m === defNode) continue;
        if (ctx.fnOf.get(m)?.node !== expected) return true;
        const path = mutationPath(target);
        if (!path || path[0] === null || path[0] === relPath[0]) {
          if ((m.end > defEnd && m.start < refNode.start) || sharesLoop(m)) return true;
        }
      }
    }
    return false;
  };
  const isConstantCacheWrite = (expr: N): boolean => {
    const value = unwrap(expr);
    return (value.type === "Literal" && !value.regex) ||
      (value.type === "Identifier" && value.name === "undefined" && !declared(value, ctx.fnOf.get(value)!));
  };
  const isClockWrite = (expr: N): boolean => {
    const value = unwrap(expr);
    const clock = (n: N) => n.type === "CallExpression" && n.arguments.length === 0 && isClock(n, ctx);
    return clock(value) ||
      (value.type === "BinaryExpression" && ["+", "-"].includes(value.operator) &&
        clock(unwrap(value.left)) && unwrap(value.right).type === "Literal" && typeof unwrap(value.right).value === "number");
  };
  let exposedCacheOwners: Set<Declaration> | undefined;
  const cacheShapeExposed = (owner: Declaration): boolean => {
    if (!exposedCacheOwners) {
      const exposed = new Set<Declaration>();
      const mark = (value: N) => {
        for (const ref of exprCacheRefs(value, null)) {
          if (ref.path.length === 0) for (const d of ref.owners) exposed.add(d);
        }
      };
      for (const call of ctx.nodes) {
        if (call.type !== "CallExpression" && call.type !== "NewExpression") continue;
        const callee = unwrap(call.callee);
        const receiver = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
        if (receiver) mark(receiver);
        const args = call.arguments as N[];
        const method = memberName(callee);
        const ownKeysRead = call.type === "CallExpression" && receiver?.type === "Identifier" &&
          receiver.name === "Object" && !declared(receiver, ctx.fnOf.get(receiver)!) &&
          ((method === "keys" && args.length === 1) ||
            (method === "hasOwn" && args.length === 2 && literalString(args[1]!) !== null));
        const mutation = call.type === "CallExpression" ? isObjectMutatingBuiltin(call) : null;
        const statement = ctx.parent.get(call);
        // A plain Object.assign with an unused result sets fields without exposing the object.
        const plainAssign = mutation?.kind === "assign" && statement?.type === "ExpressionStatement" &&
          [...builtinCacheWrites(call, mutation.method, { owners: [], path: [], prefixUnknown: false })].every((w) => !w.unknownMutation);
        for (const arg of args.slice(plainAssign || ownKeysRead ? 1 : 0)) mark(arg);
      }
      exposedCacheOwners = exposed;
    }
    return exposedCacheOwners.has(owner);
  };
  const overwrittenBeforeYield = (slot: CacheAccess, store: N, frame: Frame | null): boolean => {
    const owner = slot.owner;
    const initialValue = owner.site.type === "VariableDeclarator" && owner.site.init ? unwrap(owner.site.init) : null;
    if (slot.path.length !== 1 || varWrites.has(owner) || initialValue?.type !== "ObjectExpression") return false;
    const props: readonly N[] = initialValue.properties;
    if (props.some((p) => p.type !== "Property" || p.kind !== "init" || p.computed || keyName(p.key, false) === "__proto__")) return false;
    if (cacheShapeExposed(owner)) return false;
    const { parent: stmt } = outerOf(store, ctx);
    if (stmt?.type !== "ExpressionStatement" || unwrap(stmt.expression) !== store) return false;
    const block = ctx.parent.get(stmt);
    if (block?.type !== "BlockStatement") return false;
    const siblings: readonly N[] = block.body;
    const start = siblings.indexOf(stmt) + 1;
    const independent = (value: N) => isConstantCacheWrite(value) || isClockWrite(value);
    const knownField = (name: string | undefined) => name !== undefined && Boolean(propertyValue(initialValue, name));
    const assignedKeys = (expr: N): string[] | null => {
      if (expr.type !== "CallExpression" || expr.arguments.length !== 2) return null;
      const mutation = isObjectMutatingBuiltin(expr);
      const source = unwrap(expr.arguments[1]);
      if (mutation?.kind !== "assign" || source.type !== "ObjectExpression") return null;
      const location = cacheAccessPrefix(mutation.target, frame);
      if (!location || location.prefixUnknown || location.owners.length !== 1 || location.owners[0] !== owner || location.path.length > 0) return null;
      const writes = [...builtinCacheWrites(expr, mutation.method, location)];
      // Reject duplicates, which could hide an expression evaluated before the final assignment.
      if (writes.length !== source.properties.length ||
          writes.some((w) => w.unknownMutation || !w.value || !independent(w.value) || !knownField(w.path[0]))) return null;
      return writes.map((w) => w.path[0]!);
    };
    // shortcut: prove overwrites across short, straight-line writes to the same plain object.
    let remaining = 32;
    const visit = (next: N): "cleared" | "continue" | "stop" => {
      if (--remaining < 0) return "stop";
      if (next.type === "EmptyStatement") return "continue";
      if (next.type === "BlockStatement") {
        for (const child of next.body) {
          const outcome = visit(child);
          if (outcome !== "continue") return outcome;
        }
        return "continue";
      }
      if (next.type === "IfStatement") {
        const test = unwrap(next.test);
        if (test.type !== "Literal" || test.regex) return "stop";
        const branch = test.value ? next.consequent : next.alternate;
        return branch ? visit(branch) : "continue";
      }
      if (next.type !== "ExpressionStatement") return "stop";
      const expr = unwrap(next.expression);
      if (expr.type === "CallExpression") {
        const keys = assignedKeys(expr);
        if (!keys) return "stop";
        return keys.some((key) => key === slot.path[0]) ? "cleared" : "continue";
      }
      const target = mutationTarget(expr);
      if (target?.type !== "MemberExpression") return "stop";
      const access = cacheAccess({ node: target, frame }, true);
      if (access?.owner !== owner || access.path.length !== 1 || !knownField(access.path[0])) return "stop";
      const deleting = expr.type === "UnaryExpression" && expr.operator === "delete";
      const independentWrite = expr.type === "AssignmentExpression" && expr.operator === "=" && independent(expr.right);
      if (!deleting && !independentWrite) return "stop";
      return access.path[0] === slot.path[0] ? "cleared" : "continue";
    };
    for (let i = start; i < siblings.length; i++) {
      const outcome = visit(siblings[i]!);
      if (outcome !== "continue") return outcome === "cleared";
    }
    return false;
  };
  const storedCacheSlots = (read: N, scope: N): CacheAccess[] => {
    const stored: CacheAccess[] = [];
    const seen = new Set<string>();
    type WorkItem =
      | { kind: "expr"; node: N; relPath: string[]; frame: Frame | null; depth: number }
      | { kind: "def"; decl: Declaration; defNode: N; relPath: string[]; defEnd: number; fn: N; frame: Frame | null; depth: number };
    const queue: WorkItem[] = [{ kind: "expr", node: read, relPath: [], frame: null, depth: 0 }];
    const pushItem = (item: WorkItem) => {
      if (queue.length >= 512) return;
      const frameKey = item.frame ? `${ctx.index.get(item.frame.call) ?? -1}:${ctx.index.get(item.frame.fn) ?? -1}` : "null";
      const nodeKey = item.kind === "expr" ? `e:${ctx.index.get(item.node) ?? -1}` : `d:${ctx.index.get(item.decl.site) ?? -1}:${item.defEnd}`;
      const k = `${nodeKey}|${item.relPath.join(".")}|${frameKey}`;
      if (seen.has(k)) return;
      seen.add(k);
      queue.push(item);
    };
    const isTransparentParent = (p: N, cur: N): boolean =>
      (p.type === "AwaitExpression" && p.argument === cur) ||
      p.type === "ParenthesizedExpression" ||
      p.type === "TSAsExpression" ||
      p.type === "TSNonNullExpression" ||
      p.type === "TSSatisfiesExpression" ||
      p.type === "TSTypeAssertion" ||
      (p.type === "LogicalExpression" && (p.left === cur || p.right === cur)) ||
      (p.type === "ConditionalExpression" && (p.consequent === cur || p.alternate === cur));
    for (let qi = 0; qi < queue.length; qi++) {
      const item = queue[qi]!;
      if (item.kind === "expr") {
        const cur = item.node;
        const { relPath, frame, depth } = item;
        const curFn = frame?.fn ?? ctx.fnOf.get(cur)?.node ?? null;
        if (isUnreachableIn(cur, curFn, frame)) continue;
        const p = ctx.parent.get(cur);
        if (!p) continue;
        if (isTransparentParent(p, cur)) {
          pushItem({ kind: "expr", node: p, relPath, frame, depth });
          continue;
        }
        if (
          relPath.length === 0 &&
          (p.type === "UnaryExpression" || p.type === "BinaryExpression" || p.type === "TemplateLiteral" || p.type === "ArrayExpression")
        ) {
          pushItem({ kind: "expr", node: p, relPath: [], frame, depth });
          continue;
        }
        if (p.type === "Property" && p.kind === "init" && p.value === cur) {
          const obj = ctx.parent.get(p);
          const k = keyName(p.key, p.computed);
          if (obj?.type === "ObjectExpression" && k !== null) {
            const props = obj.properties as N[];
            const idx = props.indexOf(p);
            const overwrittenLater = props.slice(idx + 1).some((q) => {
              if (q.type === "SpreadElement") return true;
              const qName = q.type === "Property" ? keyName(q.key, q.computed) : null;
              return qName === null || qName === k;
            });
            if (!overwrittenLater) pushItem({ kind: "expr", node: obj, relPath: [k, ...relPath], frame, depth });
          }
          continue;
        }
        if (p.type === "SpreadElement" && p.argument === cur) {
          const obj = ctx.parent.get(p);
          if (obj?.type === "ObjectExpression") {
            const props = obj.properties as N[];
            const idx = props.indexOf(p);
            const overwrittenLater =
              relPath.length > 0 &&
              props.slice(idx + 1).some((q) => {
                if (q.type === "SpreadElement") return true;
                const qName = q.type === "Property" ? keyName(q.key, q.computed) : null;
                return qName === null || qName === relPath[0];
              });
            if (!overwrittenLater) pushItem({ kind: "expr", node: obj, relPath, frame, depth });
          }
          continue;
        }
        if (p.type === "MemberExpression" && p.object === cur) {
          if (relPath.length === 0) pushItem({ kind: "expr", node: p, relPath: [], frame, depth });
          else if (memberName(p) === relPath[0]) pushItem({ kind: "expr", node: p, relPath: relPath.slice(1), frame, depth });
          continue;
        }
        if (p.type === "VariableDeclarator" && p.init === cur) {
          const currentFn = frame?.fn ?? ctx.fnOf.get(p)?.node ?? scope;
          if (p.id.type === "Identifier") {
            const decl = declarationOf(p.id, ctx);
            if (decl) pushItem({ kind: "def", decl, defNode: p, relPath, defEnd: p.end, fn: currentFn, frame, depth });
          } else if (p.id.type === "ObjectPattern") {
            const seenKeys = new Set<string>();
            for (const q of p.id.properties as N[]) {
              if (q.type === "Property" && q.value?.type === "Identifier") {
                const k = keyName(q.key, q.computed);
                if (k !== null) seenKeys.add(k);
                const decl = declarationOf(q.value, ctx);
                if (!decl) continue;
                if (relPath.length === 0) pushItem({ kind: "def", decl, defNode: p, relPath: [], defEnd: p.end, fn: currentFn, frame, depth });
                else if (k === relPath[0]) pushItem({ kind: "def", decl, defNode: p, relPath: relPath.slice(1), defEnd: p.end, fn: currentFn, frame, depth });
              } else if (q.type === "RestElement" && q.argument?.type === "Identifier") {
                const decl = declarationOf(q.argument, ctx);
                if (decl && (relPath.length === 0 || !seenKeys.has(relPath[0]!))) {
                  pushItem({ kind: "def", decl, defNode: p, relPath, defEnd: p.end, fn: currentFn, frame, depth });
                }
              }
            }
          }
          continue;
        }
        if (p.type === "AssignmentExpression" && p.right === cur) {
          const currentFn = frame?.fn ?? ctx.fnOf.get(p)?.node ?? scope;
          const target = cacheAccess({ node: p.left, frame }, true);
          if (target) {
            const slot = { owner: target.owner, path: [...target.path, ...relPath] };
            if (!overwrittenBeforeYield(slot, p, frame)) stored.push(slot);
            if (ctx.fnOf.get(target.owner.site)?.node === currentFn) {
              pushItem({ kind: "def", decl: target.owner, defNode: p, relPath: [...target.path, ...relPath], defEnd: p.end, fn: currentFn, frame, depth });
            }
          }
          continue;
        }
        if (p.type === "CallExpression") {
          if (p.callee === cur && relPath.length === 0) {
            pushItem({ kind: "expr", node: p, relPath: [], frame, depth });
            continue;
          }
          const argIdx = (p.arguments as N[]).indexOf(cur);
          if (argIdx >= 0 && cur.type !== "SpreadElement") {
            const mut = isObjectMutatingBuiltin(p);
            if (mut?.kind === "assign" && argIdx >= 1) {
              const overwrittenLater =
                relPath.length > 0 &&
                (p.arguments as N[]).slice(argIdx + 1).some((later) => {
                  const s = unwrap(later);
                  if (s.type !== "ObjectExpression") return true;
                  return (s.properties as N[]).some((q) => q.type !== "Property" || keyName(q.key, q.computed) === null || keyName(q.key, q.computed) === relPath[0]);
                });
              if (!overwrittenLater) {
                const target = cacheAccess({ node: mut.target, frame }, true);
                if (target) {
                  const currentFn = frame?.fn ?? ctx.fnOf.get(p)?.node ?? scope;
                  const slot = { owner: target.owner, path: [...target.path, ...relPath] };
                  if (!overwrittenBeforeYield(slot, p, frame)) stored.push(slot);
                  if (ctx.fnOf.get(target.owner.site)?.node === currentFn) {
                    pushItem({ kind: "def", decl: target.owner, defNode: p, relPath: [...target.path, ...relPath], defEnd: p.end, fn: currentFn, frame, depth });
                  }
                }
              }
              continue;
            }
            const resolved = resolveCallee(p, frame);
            if (resolved && depth < 6 && resolved.fn.params[argIdx]?.type === "Identifier") {
              const paramDecl = declarationOf(resolved.fn.params[argIdx]!, ctx);
              if (paramDecl) {
                const nextFrame: Frame = { call: p, fn: resolved.fn, parent: frame, receiver: resolved.receiver };
                pushItem({ kind: "def", decl: paramDecl, defNode: resolved.fn, relPath, defEnd: resolved.fn.start, fn: resolved.fn, frame: nextFrame, depth: depth + 1 });
              }
            } else if (relPath.length === 0) {
              pushItem({ kind: "expr", node: p, relPath: [], frame, depth });
            }
          }
          continue;
        }
        if (p.type === "ReturnStatement" && p.argument === cur && frame) {
          pushItem({ kind: "expr", node: frame.call, relPath, frame: frame.parent, depth });
          continue;
        }
        if (frame && frame.fn.body === cur && frame.fn.type === "ArrowFunctionExpression") {
          pushItem({ kind: "expr", node: frame.call, relPath, frame: frame.parent, depth });
          continue;
        }
      } else {
        const { decl, defNode, relPath, defEnd, fn, frame, depth } = item;
        for (const ref of refsByFn(fn).get(decl) ?? []) {
          if (ref.start < defEnd) continue;
          if (overwrittenBetween(decl, defNode, defEnd, ref, fn, relPath)) continue;
          pushItem({ kind: "expr", node: ref, relPath, frame, depth });
        }
      }
    }
    return stored;
  };
  return {
    dependencies,
    option,
    binding,
    cacheAccess,
    cacheExpiryValues,
    resolve,
    convertKind,
    evalStaticNumber,
    isMathMin: (node: N) => isMathCall(node, "min"),
    isUnreachableIn,
    mutatedFieldsIn,
    storedCacheSlots,
  };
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

type StaticPrimitive = boolean | number | string | bigint | null | undefined;

function staticPrimitive(
  ctx: Ctx,
  root: Value,
  flow: StaticEvalFlow,
  depth = 0,
  budget = { steps: 0 },
): { value: StaticPrimitive } | null {
  if (depth > 32 || ++budget.steps > DEPENDENCY_LIMIT) return null;
  const value = flow.resolve(root, "condition");
  const { node } = value;
  if (
    node.type === "Literal" &&
    !node.regex &&
    (node.value === null ||
      typeof node.value === "boolean" ||
      typeof node.value === "number" ||
      typeof node.value === "string" ||
      typeof node.value === "bigint")
  ) {
    return { value: node.value };
  }
  if (node.type === "Identifier") {
    const fn = ctx.fnOf.get(node);
    if (fn && !declared(node, fn)) {
      if (node.name === "undefined") return { value: undefined };
      if (node.name === "NaN") return { value: Number.NaN };
      if (node.name === "Infinity") return { value: Number.POSITIVE_INFINITY };
    }
  }
  if (node.type === "TemplateLiteral" && (node.expressions as N[]).length === 0) {
    return { value: node.quasis[0]?.value?.cooked ?? node.quasis[0]?.value?.raw ?? "" };
  }
  if (node.type === "UnaryExpression") {
    if (node.operator === "void") return { value: undefined };
    if (node.operator === "!") {
      const t = staticTruthiness(ctx, { ...value, node: node.argument }, flow, depth + 1, budget);
      return t === null ? null : { value: !t };
    }
  }
  const n = flow.evalStaticNumber(value);
  return n !== null ? { value: n } : null;
}

function staticTruthiness(
  ctx: Ctx,
  root: Value,
  flow: StaticEvalFlow,
  depth = 0,
  budget = { steps: 0 },
): boolean | null {
  if (depth > 32 || ++budget.steps > DEPENDENCY_LIMIT) return null;
  const value = flow.resolve(root, "condition");
  const { node } = value;
  const at = (n: N): Value => ({ ...value, node: n });
  if (node.type === "Literal") return node.regex ? true : Boolean(node.value);
  if (
    node.type === "ObjectExpression" ||
    node.type === "ArrayExpression" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "ClassExpression"
  ) {
    return true;
  }
  if (node.type === "TemplateLiteral") {
    if ((node.quasis as N[]).some((q) => (q.value?.cooked ?? q.value?.raw ?? "").length > 0)) return true;
    return (node.expressions as N[]).length === 0 ? false : null;
  }
  if (node.type === "Identifier") {
    const fn = ctx.fnOf.get(node);
    if (fn && !declared(node, fn)) {
      if (node.name === "undefined" || node.name === "NaN") return false;
      if (node.name === "Infinity") return true;
    }
    return null;
  }
  if (node.type === "UnaryExpression") {
    if (node.operator === "!") {
      const inner = staticTruthiness(ctx, at(node.argument), flow, depth + 1, budget);
      return inner === null ? null : !inner;
    }
    if (node.operator === "void") return false;
    if (node.operator === "typeof") return true;
    if (node.operator === "+" || node.operator === "-") {
      const n = flow.evalStaticNumber(value);
      return n === null ? null : n !== 0 && !Number.isNaN(n);
    }
    return null;
  }
  if (node.type === "LogicalExpression") {
    if (node.operator === "&&") {
      const l = staticTruthiness(ctx, at(node.left), flow, depth + 1, budget);
      if (l === false) return false;
      const r = staticTruthiness(ctx, at(node.right), flow, depth + 1, budget);
      if (r === false) return false;
      return l === true && r === true ? true : null;
    }
    if (node.operator === "||") {
      const l = staticTruthiness(ctx, at(node.left), flow, depth + 1, budget);
      if (l === true) return true;
      const r = staticTruthiness(ctx, at(node.right), flow, depth + 1, budget);
      if (r === true) return true;
      return l === false && r === false ? false : null;
    }
    if (node.operator === "??") {
      const lp = staticPrimitive(ctx, at(node.left), flow, depth + 1, budget);
      if (lp !== null) {
        return lp.value === null || lp.value === undefined
          ? staticTruthiness(ctx, at(node.right), flow, depth + 1, budget)
          : Boolean(lp.value);
      }
      const leftResolved = flow.resolve(at(node.left), "condition").node;
      if (
        leftResolved.type === "ObjectExpression" ||
        leftResolved.type === "ArrayExpression" ||
        leftResolved.type === "FunctionExpression" ||
        leftResolved.type === "ArrowFunctionExpression" ||
        leftResolved.type === "ClassExpression"
      ) {
        return true;
      }
      return null;
    }
    return null;
  }
  if (node.type === "ConditionalExpression") {
    const t = staticTruthiness(ctx, at(node.test), flow, depth + 1, budget);
    if (t === true) return staticTruthiness(ctx, at(node.consequent), flow, depth + 1, budget);
    if (t === false) return staticTruthiness(ctx, at(node.alternate), flow, depth + 1, budget);
    const c = staticTruthiness(ctx, at(node.consequent), flow, depth + 1, budget);
    const a = staticTruthiness(ctx, at(node.alternate), flow, depth + 1, budget);
    return c !== null && c === a ? c : null;
  }
  if (node.type === "SequenceExpression" && (node.expressions as N[]).length > 0) {
    return staticTruthiness(ctx, at((node.expressions as N[]).at(-1)!), flow, depth + 1, budget);
  }
  if (node.type === "BinaryExpression") {
    if (node.operator === "<" || node.operator === "<=" || node.operator === ">" || node.operator === ">=") {
      const lv = flow.evalStaticNumber(at(node.left));
      const rv = flow.evalStaticNumber(at(node.right));
      if (lv !== null && rv !== null) {
        return node.operator === "<" ? lv < rv : node.operator === "<=" ? lv <= rv : node.operator === ">" ? lv > rv : lv >= rv;
      }
    } else if (node.operator === "===" || node.operator === "!==" || node.operator === "==" || node.operator === "!=") {
      const lp = staticPrimitive(ctx, at(node.left), flow, depth + 1, budget);
      const rp = staticPrimitive(ctx, at(node.right), flow, depth + 1, budget);
      if (lp !== null && rp !== null) {
        return node.operator === "==="
          ? lp.value === rp.value
          : node.operator === "!=="
            ? lp.value !== rp.value
            : node.operator === "=="
              ? lp.value == rp.value
              : lp.value != rp.value;
      }
    }
    const n = flow.evalStaticNumber(value);
    return n !== null ? n !== 0 && !Number.isNaN(n) : null;
  }
  if (node.type === "CallExpression") {
    const callee = unwrap(node.callee);
    const cfn = ctx.fnOf.get(callee);
    if (
      callee.type === "Identifier" &&
      callee.name === "Boolean" &&
      cfn &&
      !declared(callee, cfn) &&
      !(node.arguments as N[]).some((a) => a.type === "SpreadElement")
    ) {
      if ((node.arguments as N[]).length === 0) return false;
      if ((node.arguments as N[]).length === 1) return staticTruthiness(ctx, at((node.arguments as N[])[0]!), flow, depth + 1, budget);
    }
    const n = flow.evalStaticNumber(value);
    return n !== null ? n !== 0 && !Number.isNaN(n) : null;
  }
  return null;
}

/** Only comparisons that must be true to reach the cache return can establish freshness. */
function requiredComparisons(ctx: Ctx, test: N, truth: boolean, flow: ReturnType<typeof valueFlow>): { low: Value; high: Value }[] {
  const pending = [{ value: { node: test, frame: null } as Value, truth }];
  const out: { low: Value; high: Value }[] = [];
  for (const path of pending) {
    if (pending.length > DEPENDENCY_LIMIT) return [];
    const value = flow.resolve(path.value, "condition");
    const truthy = staticTruthiness(ctx, value, flow);
    if (truthy === !path.truth) return [];
    const { node } = value;
    const at = (node: N) => ({ ...value, node });
    if (node.type === "UnaryExpression" && node.operator === "!") {
      pending.push({ value: at(node.argument), truth: !path.truth });
    } else if (node.type === "LogicalExpression" && node.operator === (path.truth ? "&&" : "||")) {
      pending.push({ value: at(node.left), truth: path.truth }, { value: at(node.right), truth: path.truth });
    } else if (node.type === "LogicalExpression" && node.operator === "||" && path.truth) {
      if (staticTruthiness(ctx, at(node.left), flow) === false) pending.push({ value: at(node.right), truth: true });
      else if (staticTruthiness(ctx, at(node.right), flow) === false) pending.push({ value: at(node.left), truth: true });
    } else if (node.type === "LogicalExpression" && node.operator === "&&" && !path.truth) {
      if (staticTruthiness(ctx, at(node.left), flow) === true) pending.push({ value: at(node.right), truth: false });
      else if (staticTruthiness(ctx, at(node.right), flow) === true) pending.push({ value: at(node.left), truth: false });
    } else if (node.type === "ConditionalExpression") {
      const t = staticTruthiness(ctx, at(node.test), flow);
      if (t === true) pending.push({ value: at(node.consequent), truth: path.truth });
      else if (t === false) pending.push({ value: at(node.alternate), truth: path.truth });
    } else if (node.type === "SequenceExpression" && (node.expressions as N[]).length > 0) {
      pending.push({ value: at((node.expressions as N[]).at(-1)!), truth: path.truth });
    } else if (node.type === "BinaryExpression") {
      const op = path.truth
        ? node.operator
        : node.operator === "<" ? ">="
        : node.operator === "<=" ? ">"
        : node.operator === ">" ? "<="
        : node.operator === ">=" ? "<"
        : null;
      if (op === "<" || op === "<=") out.push({ low: at(node.left), high: at(node.right) });
      if (op === ">" || op === ">=") out.push({ low: at(node.right), high: at(node.left) });
    }
  }
  return out;
}

type ClockBase = "date" | "performance";

function clockBase(
  root: Value,
  ctx: Ctx,
  flow: ReturnType<typeof valueFlow>,
  requireNumeric: boolean,
  depth = 0,
): ClockBase | null {
  if (depth > 16) return null;
  const value = flow.resolve(root, "condition");
  const { node } = value;
  const at = (n: N): Value => ({ ...value, node: n });
  if (node.type === "UnaryExpression" && node.operator === "+") {
    return clockBase(at(node.argument), ctx, flow, false, depth + 1);
  }
  if (node.type === "NewExpression") {
    const callee = unwrap(node.callee);
    const fn = ctx.fnOf.get(callee);
    if (
      !requireNumeric &&
      callee.type === "Identifier" &&
      callee.name === "Date" &&
      fn &&
      !declared(callee, fn) &&
      (node.arguments as N[]).length === 0
    ) {
      return "date";
    }
    return null;
  }
  if (node.type !== "CallExpression") return null;
  const callee = unwrap(node.callee);
  const args = node.arguments as N[];
  if (callee.type === "Identifier") {
    const fn = ctx.fnOf.get(callee);
    if (
      callee.name === "Number" &&
      fn &&
      !declared(callee, fn) &&
      args.length === 1 &&
      args[0]!.type !== "SpreadElement"
    ) {
      return clockBase(at(args[0]!), ctx, flow, false, depth + 1);
    }
    return null;
  }
  if (callee.type === "MemberExpression" && args.length === 0) {
    const mName = memberName(callee);
    const obj = unwrap(callee.object);
    if (obj.type === "Identifier") {
      const fn = ctx.fnOf.get(obj);
      if (fn && !declared(obj, fn)) {
        if (mName === "now" && obj.name === "Date") return "date";
        if (mName === "now" && obj.name === "performance") return "performance";
      }
    }
    if (mName === "getTime" || mName === "valueOf") {
      return clockBase(at(callee.object), ctx, flow, false, depth + 1) === "date" ? "date" : null;
    }
  }
  return null;
}

function isShiftedClock(value: Value, ctx: Ctx, flow: ReturnType<typeof valueFlow>): boolean {
  const resolved = flow.resolve(value, "condition");
  const { node } = resolved;
  return node.type === "BinaryExpression" && (node.operator === "+" || node.operator === "-") &&
    [node.left, node.right].some((operand) => clockBase({ ...resolved, node: operand }, ctx, flow, false) !== null);
}

function cacheBound(
  ctx: Ctx, low: Value, high: Value, scope: N, hitBranch: N | null, flow: ReturnType<typeof valueFlow>,
): { field: CacheAccess; duration: Value | null } | null {
  const age = flow.resolve(low, "duration");
  if (age.node.type === "BinaryExpression" && age.node.operator === "-") {
    const clockNode = { ...age, node: age.node.left };
    if (isClock(flow.resolve(clockNode, "duration").node, ctx)) {
      const field = flow.cacheAccess({ ...age, node: age.node.right });
      if (field?.path.length) {
        const compareClock = clockBase(clockNode, ctx, flow, false);
        if (!compareClock) return { field, duration: null };
        const storedWrites = flow.cacheExpiryValues(field, scope, hitBranch);
        const matchingClock = storedWrites.length > 0 && storedWrites.some((w) => !w.outsideScope) &&
          storedWrites.every(({ value, unknownMutation }) =>
            !unknownMutation && value !== null && clockBase(value, ctx, flow, false) === compareClock && !isShiftedClock(value, ctx, flow),
          );
        return { field, duration: matchingClock ? high : null };
      }
    }
  }
  if (!isClock(age.node, ctx)) return null;
  const compareClock = clockBase(age, ctx, flow, false);
  if (!compareClock) return null;
  const field = flow.cacheAccess(high);
  if (!field?.path.length) return null;
  const expiries = flow.cacheExpiryValues(field, scope, hitBranch);
  const [expiryWrite] = expiries;
  if (expiries.length !== 1 || !expiryWrite || expiryWrite.unknownMutation || expiryWrite.outsideScope || !expiryWrite.value) {
    return { field, duration: null };
  }
  const rawExpiry = expiryWrite.value;
  let expiry = flow.resolve(rawExpiry, "condition");
  if (compareClock === "date" && expiry.node.type === "NewExpression") {
    const callee = unwrap(expiry.node.callee);
    const fn = ctx.fnOf.get(callee);
    const args = expiry.node.arguments as N[];
    if (
      callee.type === "Identifier" &&
      callee.name === "Date" &&
      fn &&
      !declared(callee, fn) &&
      args.length === 1 &&
      args[0]!.type !== "SpreadElement"
    ) {
      expiry = flow.resolve({ ...expiry, node: args[0]! }, "condition");
    }
  }
  const { node } = expiry;
  if (node.type !== "BinaryExpression" || node.operator !== "+") return { field, duration: null };
  const leftClock = clockBase({ ...expiry, node: node.left }, ctx, flow, true);
  if (leftClock !== null) return { field, duration: leftClock === compareClock ? { ...expiry, node: node.right } : null };
  const rightClock = clockBase({ ...expiry, node: node.right }, ctx, flow, true);
  if (rightClock !== null) return { field, duration: rightClock === compareClock ? { ...expiry, node: node.left } : null };
  return { field, duration: null };
}

const belongsToCache = (value: CacheAccess, clock: CacheAccess) => {
  const parent = clock.path.slice(0, -1);
  return value.owner === clock.owner && parent.every((key, i) => key === value.path[i]) &&
    (value.path.length === parent.length || (value.path.length === clock.path.length && value.path.at(-1) !== clock.path.at(-1)));
};

const sameCacheField = (a: CacheAccess, b: CacheAccess) =>
  a.owner === b.owner && a.path.length === b.path.length && a.path.every((key, i) => key === b.path[i]);

function cacheGuards(ctx: Ctx, scope: N, flow: ReturnType<typeof valueFlow>) {
  type FieldGroup = { field: CacheAccess; vars: Set<string>; staticCapMs: number | null; unbounded: boolean };
  type GuardEntry = {
    guard: N;
    refreshBranch: N | null;
    caches: CacheAccess[];
    clockFields: CacheAccess[];
    vars: Set<string>;
    staticCapMs: number | null;
    nonzeroVars: Set<string>;
    unbounded: boolean;
  };
  const blocks = new Map<N, GuardEntry[]>();
  const minTerms = (root: Value): Value[] | null => {
    const terms: Value[] = [];
    const collect = (value: Value, depth: number): boolean => {
      if (terms.length >= 64) return false;
      const resolved = flow.resolve(value, "condition");
      const conv = flow.convertKind(resolved.node);
      if (conv?.kind === "Number") {
        const inner = flow.resolve({ ...resolved, node: conv.arg }, "condition");
        if (flow.isMathMin(inner.node)) return collect(inner, depth);
      }
      if (flow.isMathMin(resolved.node)) {
        return depth < 16 && (resolved.node.arguments as N[]).every((node) => collect({ node, frame: resolved.frame }, depth + 1));
      }
      terms.push(resolved);
      return true;
    };
    return collect(root, 0) ? terms : null;
  };
  const isPersistentOwner = (owner: Declaration): boolean =>
    ctx.fnOf.get(owner.site)?.node === null && !within(owner.site, scope);
  for (const guard of nodesWithin(ctx, scope)) {
    const block = ctx.parent.get(guard);
    if (guard.type !== "IfStatement" || !block || ctx.fnOf.get(guard)?.node !== scope) continue;
    const yes = branchReturn(guard.consequent);
    const no = branchReturn(guard.alternate);
    if (!!yes === !!no) continue;
    const returned = flow.dependencies({ node: (yes ?? no)!, frame: null }, false);
    if (!returned) continue;
    const caches = returned.flatMap((value) => flow.cacheAccess(value) ?? []).filter((c) => isPersistentOwner(c.owner));
    if (caches.length === 0) continue;
    if (flow.isUnreachableIn(guard, scope, null)) continue;
    const groups: FieldGroup[] = [];
    const groupFor = (field: CacheAccess): FieldGroup => {
      let g = groups.find((x) => sameCacheField(x.field, field));
      if (!g) {
        g = { field, vars: new Set(), staticCapMs: null, unbounded: false };
        groups.push(g);
      }
      return g;
    };
    const hitBranch = yes !== null ? guard.consequent : guard.alternate;
    for (const { low, high } of requiredComparisons(ctx, guard.test, yes !== null, flow)) {
      const bound = cacheBound(ctx, low, high, scope, hitBranch, flow);
      if (!bound || !caches.some((cache) => belongsToCache(cache, bound.field))) continue;
      const g = groupFor(bound.field);
      if (g.unbounded) continue;
      const terms = bound.duration && minTerms(bound.duration);
      if (!terms) {
        g.unbounded = true;
        continue;
      }
      for (const term of terms) {
        const literalMs = flow.evalStaticNumber(term);
        if (literalMs !== null) {
          const clamped = Math.max(0, literalMs);
          g.staticCapMs = g.staticCapMs === null ? clamped : Math.min(g.staticCapMs, clamped);
          continue;
        }
        const made = flow.dependencies(term, false, true);
        if (!made) {
          g.unbounded = true;
          break;
        }
        const termVars = new Set<string>();
        for (const v of made) {
          const name = flow.binding(v);
          if (name && CACHE_VAR.test(name)) termVars.add(name);
        }
        if (termVars.size !== 1) {
          g.unbounded = true;
          break;
        }
        g.vars.add([...termVars][0]!);
      }
    }
    const refreshBranch = yes !== null ? guard.alternate : guard.consequent;
    if (groups.length > 0) {
      const matchedCaches = caches.filter((c) => groups.some((g) => belongsToCache(c, g.field)));
      const clockFields = groups.map((g) => g.field);
      const candidateOwners = new Set(clockFields.map((f) => f.owner));
      const { mutated: hitMutated, opaqueOwners } = hitBranch
        ? flow.mutatedFieldsIn(hitBranch, candidateOwners, clockFields)
        : { mutated: [], opaqueOwners: new Set<Declaration>() };
      const nonSliding = groups.filter((g) => !hitMutated.some((m) => sameCacheField(m, g.field)));
      const slidingGroups = groups.filter((g) => hitMutated.some((m) => sameCacheField(m, g.field)));
      const nonzeroVars = new Set<string>();
      let activeGroups: FieldGroup[];
      if (nonSliding.length === 0) {
        activeGroups = groups;
      } else {
        activeGroups = [...nonSliding];
        for (const sg of slidingGroups) {
          if (!sg.unbounded && (sg.staticCapMs === null || sg.staticCapMs > 0)) {
            for (const v of sg.vars) nonzeroVars.add(v);
          } else {
            activeGroups.push(sg);
          }
        }
      }
      const hasUnconfirmedMultiFieldCap = nonSliding.length >= 2 && nonSliding.some((g) => opaqueOwners.has(g.field.owner));
      const unbounded = hasUnconfirmedMultiFieldCap || activeGroups.some((g) => g.unbounded);
      const vars = new Set<string>();
      let staticCapMs: number | null = null;
      for (const g of activeGroups) {
        for (const v of g.vars) vars.add(v);
        if (g.staticCapMs !== null) staticCapMs = staticCapMs === null ? g.staticCapMs : Math.min(staticCapMs, g.staticCapMs);
      }
      (blocks.get(block) ?? blocks.set(block, []).get(block)!).push({
        guard,
        refreshBranch,
        caches: matchedCaches,
        clockFields,
        vars,
        staticCapMs,
        nonzeroVars,
        unbounded,
      });
    }
  }
  const slotMatchesCache = (slot: CacheAccess, cache: CacheAccess): boolean => {
    if (slot.owner !== cache.owner) return false;
    return cache.path.length <= slot.path.length
      ? cache.path.every((k, i) => k === slot.path[i])
      : slot.path.every((k, i) => k === cache.path[i]);
  };
  return (read: N): { cache_ms_var: string | null; cache_ms_vars?: string[]; cache_ms_max_ms?: number; cache_ms_nonzero_vars?: string[] } => {
    const stored = flow.storedCacheSlots(read, scope);
    if (stored.length === 0) return { cache_ms_var: null };
    const matchesStored = (entry: GuardEntry) =>
      stored.some((s) => !entry.clockFields.some((cf) => sameCacheField(s, cf)) && entry.caches.some((c) => slotMatchesCache(s, c)));
    let nearest: GuardEntry | undefined;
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
      let candidate: GuardEntry | undefined;
      for (let i = lo - 1; i >= 0; i--) {
        const entry = list[i]!;
        if ((afterStatement(entry.guard, read, ctx) || (entry.refreshBranch && within(read, entry.refreshBranch))) && matchesStored(entry)) {
          candidate = entry;
          break;
        }
      }
      if (candidate && (!nearest || candidate.guard.end > nearest.guard.end)) nearest = candidate;
    }
    if (!nearest || nearest.unbounded) return { cache_ms_var: null };
    const sortedVars = [...nearest.vars].sort();
    const sortedNonzero = [...nearest.nonzeroVars].sort();
    return {
      cache_ms_var: sortedVars.length === 1 ? sortedVars[0]! : null,
      ...(sortedVars.length > 1 ? { cache_ms_vars: sortedVars } : {}),
      ...(nearest.staticCapMs !== null ? { cache_ms_max_ms: nearest.staticCapMs } : {}),
      ...(sortedNonzero.length > 0 ? { cache_ms_nonzero_vars: sortedNonzero } : {}),
    };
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
  let flow: ReturnType<typeof valueFlow> | null = null;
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
      flow ??= valueFlow(ctx, uses, ops);
      const own = o.fn.node;
      if (own && !units.has(own)) units.set(own, cacheGuards(ctx, own, flow));
      const option = o.call.arguments.some((arg: N) => arg.type === "SpreadElement") ? { cache_ttl_seconds: null } : flow.option(o.call.arguments[1]);
      const cache = own ? units.get(own)!(o.call) : { cache_ms_var: null };
      drafts.push({
        symbol: fn,
        at: o.call.start,
        fact: {
          kind: "kv.flag-read", binding: o.binding, key_expr: o.keyText.slice(0, 200), fn, loc,
          ...cache,
          ...option,
        },
      });
    }
  }
  return drafts;
}
