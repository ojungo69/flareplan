import type { DedupSignal, SideEffect } from "../../../core/schema/code.ts";
import {
  afterStatement,
  bindingCall,
  bindingOf,
  boundNames,
  type Ctx,
  declarationOf,
  declaredIn,
  type Draft,
  finallyMayOverrideReturn,
  isEnvRoot,
  isFunction,
  keyName,
  locAt,
  literalString,
  envBindingName,
  memberName,
  namesOnly,
  type N,
  type NotExamined,
  nodesWithin,
  outerOf,
  spot,
  unitName,
  unwrap,
  within,
} from "../ast.ts";
import { resultPaths, type D1Stmt, type ResultPath } from "./d1.ts";
import { isGlobalFetch } from "./handlers.ts";
import { KV_METHODS, type KvOp } from "./kv.ts";

const SIDE_EFFECTS: SideEffect[] = ["external_fetch", "d1_write", "kv_write", "queue_send", "r2_write", "do_call"];
const SIGNALS: DedupSignal[] = ["dedup_key_before_effect", "on_conflict", "idempotency_header", "message_id_check"];
const SEND = new Set(["send", "sendBatch"]);
// A multipart upload's parts and completion run on the handle these return: the write counts where the handle is made.
const R2_WRITE = new Set(["put", "delete", "createMultipartUpload", "resumeMultipartUpload"]);
const DO_STUB = new Set(["get", "getByName"]);
const LOOP_METHODS = new Set(["forEach", "map"]);

/** `queue.produce`: send/sendBatch on a binding the config types as a queue producer. */
export function produceDrafts(ctx: Ctx): Draft[] {
  return ctx.nodes.flatMap((n): Draft[] => {
    const c = bindingCall(n, ctx);
    if (c?.kind !== "queue_producer" || !SEND.has(c.method)) return [];
    const fn = unitName(c.fn);
    return [{ symbol: fn, at: n.start, fact: { kind: "queue.produce", binding: c.binding, fn, loc: locAt(ctx, n.start) } }];
  });
}

/** Each call node that has an effect outside the Worker. */
function effectsByCall(ctx: Ctx, kv: KvOp[], stmts: D1Stmt[]): Map<N, SideEffect> {
  const out = new Map<N, SideEffect>();
  for (const o of kv) if (o.op === "put" || o.op === "delete") out.set(o.call, "kv_write");
  // Any SQL but a literal SELECT may write, and counts as a write to be safe: exec() text, SQL kept in a variable
  // or built at run time (both reported by d1Statements), and SQL that is neither a read nor a known write (a CTE).
  // A statement writes where it runs. A statement handed to unexamined code may run there.
  for (const s of stmts) if (s.shape.op !== "select") {
    for (const r of s.runs) out.set(r.node, "d1_write");
    if (s.executionUnseen) out.set(s.call, "d1_write");
  }
  for (const n of ctx.nodes) {
    if (isGlobalFetch(n, ctx)) out.set(n, "external_fetch");
    const c = bindingCall(n, ctx);
    if (c?.kind === "queue_producer" && SEND.has(c.method)) out.set(n, "queue_send");
    else if (c?.kind === "r2" && R2_WRITE.has(c.method)) out.set(n, "r2_write");
    else if (c?.kind === "d1" && c.method === "exec") out.set(n, "d1_write");
    else if (c?.kind === "durable_object" && DO_STUB.has(c.method)) out.set(n, "do_call");
  }
  return out;
}

/** Function-valued members by name: instance methods, fields and object properties holding a function. */
function methodsOf(holder: N | undefined, functions: ReadonlyMap<string, N>, ctx: Ctx, program: N): Map<string, N> {
  const out = new Map<string, N>();
  const resolveVal = (m: N): N | null => {
    // A getter runs when the member is read: calling the member calls what the getter returns, not the getter.
    if (m.kind === "get" || m.kind === "set") return null;
    const value = m.value ? unwrap(m.value) : null;
    // `{ handle }` and `{ handle: handleFn }` name a top-level function only when lexically bound at program scope.
    const fn = value?.type === "Identifier" ? (declarationOf(value, ctx)?.scope === program ? functions.get(value.name) : undefined) : value;
    return isFunction(fn) ? fn : null;
  };
  const record = (m: N) => {
    const name = keyName(m.key, m.computed);
    if (name === null) return;
    const fn = resolveVal(m);
    if (fn) out.set(name, fn);
    else out.delete(name);
  };
  if (holder?.type === "ClassBody") {
    for (const m of holder.body as N[]) {
      if (m.type === "MethodDefinition" && !m.static && m.kind !== "constructor") record(m);
    }
    for (const m of holder.body as N[]) {
      if (m.type === "PropertyDefinition" && !m.static) record(m);
    }
  } else if (holder?.type === "ObjectExpression") {
    for (const m of holder.properties as N[]) {
      if (m.type === "Property") record(m);
    }
  }
  return out;
}

/** Methods of the class or object literal holding `fn`, so `this.process(m)` can be followed. */
function siblingMethods(ctx: Ctx, fn: N, functions: ReadonlyMap<string, N>, program: N): Map<string, N> {
  const body = ctx.parent.get(ctx.parent.get(fn) ?? fn);
  return methodsOf(body, functions, ctx, program);
}

/** A value written to a name or a member after its declaration; `value` is null when what is written is not seen. */
type Write = { at: N; ref: N };
type MemberWrite = Write & { member: string | null };
const GLOBAL_OBJECTS = new Set(["globalThis", "self"]);
// Object.assign(o, …), Object.defineProperty(o, …), Reflect.set(o, …): members of `o` set to values not followed.
const DEFINES = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

/**
 * What the file writes after declarations: `x = v`, `x ??= v`, `[x] = list`, `for (x of list)`;
 * `o.k = v`, `o.k.j = v` and Object.assign(o, …) under `o` (`this` too).
 */
function writesOf(ctx: Ctx): { names: Map<string, Write[]>; members: MemberWrite[] } {
  const names = new Map<string, Write[]>();
  const members: MemberWrite[] = [];
  const add = <T>(map: Map<string, T[]>, k: string, w: T) => {
    const list = map.get(k);
    if (list) list.push(w);
    else map.set(k, [w]);
  };
  const toMember = (target: N, at: N) => {
    let e = unwrap(target);
    let member = null;
    while (e.type === "MemberExpression") {
      member = memberName(e);
      e = unwrap(e.object);
    }
    if (e.type === "Identifier" || e.type === "ThisExpression") members.push({ at, ref: e, member });
  };
  const to = (target: N, at: N) => {
    const t = unwrap(target);
    if (t.type === "MemberExpression") toMember(t, at);
    else if (t.type === "Identifier") add(names, t.name, { at, ref: t });
    else if (t.type === "AssignmentPattern") to(t.left, at);
    else if (t.type === "RestElement") to(t.argument, at);
    else if (t.type === "ArrayPattern") for (const el of t.elements) if (el) to(el, at);
    if (t.type === "ObjectPattern") for (const p of t.properties) to(p.type === "RestElement" ? p.argument : p.value, at);
  };
  const inDeclaration = (pattern: N) => {
    let node = pattern;
    let parent = ctx.parent.get(node);
    while (parent && ["ArrayPattern", "ObjectPattern", "Property", "RestElement", "AssignmentPattern"].includes(parent.type)) {
      node = parent;
      parent = ctx.parent.get(node);
    }
    return parent?.type === "VariableDeclarator" && parent.id === node;
  };
  for (const n of ctx.nodes) {
    if (n.type === "AssignmentExpression" || n.type === "AssignmentPattern" && !inDeclaration(n)) to(n.left, n);
    else if (n.type === "UpdateExpression" || (n.type === "UnaryExpression" && n.operator === "delete")) to(n.argument, n);
    else if ((n.type === "ForOfStatement" || n.type === "ForInStatement") && n.left.type !== "VariableDeclaration") to(n.left, n);
    else if (n.type === "CallExpression" && n.arguments[0]) {
      const callee = unwrap(n.callee);
      const base = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
      if (base?.type === "Identifier" && (base.name === "Object" || base.name === "Reflect") && DEFINES.has(memberName(callee) ?? "")) toMember(n.arguments[0], n);
    }
  }
  return { names, members };
}

/**
 * Every value name the module binds at its top level, whatever its shape: a destructured or exported declaration, an
 * import, `import x = require(…)`, a namespace, an enum, a function or a class. topLevel() resolves only some of them.
 */
function topNames(program: N): Set<string> {
  const out = new Set<string>();
  for (const s of program.body) {
    const d = (s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration") && s.declaration ? s.declaration : s;
    if (d.importKind === "type") continue;
    if (d.type === "VariableDeclaration") for (const v of d.declarations) for (const name of boundNames(v.id)) out.add(name);
    if (d.type === "ImportDeclaration") for (const sp of d.specifiers) if (sp.importKind !== "type") out.add(sp.local.name);
    // An interface or a type alias binds no value.
    if (d.id?.type === "Identifier" && d.type !== "TSInterfaceDeclaration" && d.type !== "TSTypeAliasDeclaration") out.add(d.id.name);
  }
  return out;
}

/** The call `x` is handed to as an argument, directly or inside an object or array literal; null when none. */
function argumentOf(ctx: Ctx, x: N): N | null {
  for (let c = x, p = ctx.parent.get(c); p; c = p, p = ctx.parent.get(p)) {
    if (p.type === "TemplateLiteral" && ctx.parent.get(p)?.type === "TaggedTemplateExpression") return ctx.parent.get(p)!;
    if (p.type === "CallExpression" || p.type === "NewExpression") return p.arguments.includes(c) ? p : null;
    if (unwrap(p) === p && !["ObjectExpression", "ArrayExpression", "SpreadElement"].includes(p.type) && !(p.type === "Property" && p.value === c)) return null;
  }
  return null;
}

/** A path through a destructuring pattern, with the object member consumed by each property. */
function boundThrough(p: N, path: ResultPath, duplicate: ValueOnDuplicate): { id: N; rest: ResultPath; duplicate: ValueOnDuplicate }[] {
  if (p.type === "Identifier") return [{ id: p, rest: path, duplicate }];
  if (p.type === "AssignmentPattern") {
    // Defaults apply to undefined, not to the zero changes returned for a duplicate.
    if (path.length > 0 || duplicate !== undefined) return boundThrough(p.left, path, duplicate);
    const fallback = unwrap(p.right);
    return fallback.type === "Literal" && (fallback.value === null || ["number", "string", "boolean"].includes(typeof fallback.value))
      ? boundThrough(p.left, path, fallback.value) : [];
  }
  if (p.type === "ArrayPattern") return p.elements.flatMap((e: N | null, i: number) =>
    e && path[0]?.includes(String(i)) ? boundThrough(e, path.slice(1), undefined) : []);
  if (p.type !== "ObjectPattern") return [];
  return p.properties.flatMap((q: N) => {
    const k = q.type === "Property" ? keyName(q.key, q.computed) : null;
    return k !== null && path[0]?.includes(k) ? boundThrough(q.value, path.slice(1), k === "0" ? undefined : duplicate) : [];
  });
}

function comparedOnDuplicate(bin: N, cur: N, duplicate: ValueOnDuplicate): boolean | undefined {
  const other = unwrap(bin.left === cur ? bin.right : bin.left);
  // An unbound identifier cannot be treated as the undefined literal.
  if (other.type !== "Literal") return undefined;
  const a = bin.left === cur ? duplicate : other.value;
  const b = bin.left === cur ? other.value : duplicate;
  switch (bin.operator) {
    case "===": return a === b;
    case "!==": return a !== b;
    case "==": return a == b;
    case "!=": return a != b;
    case "<": return typeof a === "number" && typeof b === "number" ? a < b : undefined;
    case "<=": return typeof a === "number" && typeof b === "number" ? a <= b : undefined;
    case ">": return typeof a === "number" && typeof b === "number" ? a > b : undefined;
    case ">=": return typeof a === "number" && typeof b === "number" ? a >= b : undefined;
    default: return undefined;
  }
}

/** The test's duplicate path must exclude this effect by branch selection or by exiting the statement list. */
function skipsEffect(test: N, duplicate: boolean, effect: N, ctx: Ctx): boolean {
  const branch = ctx.parent.get(test);
  if (!branch) return false;
  if (branch.type === "LogicalExpression" && branch.left === test) {
    return (branch.operator === "&&" && !duplicate || branch.operator === "||" && duplicate) && within(effect, branch.right);
  }
  if (branch.type !== "IfStatement" && branch.type !== "ConditionalExpression") return false;
  const skipped = duplicate ? branch.alternate : branch.consequent;
  if (skipped && within(effect, skipped)) return true;
  if (branch.type !== "IfStatement" || !afterStatement(branch, effect, ctx)) return false;
  let taken = duplicate ? branch.consequent : branch.alternate;
  while (taken?.type === "BlockStatement") taken = taken.body.at(-1);
  if (taken?.type === "ReturnStatement") return !taken.argument || unwrap(taken.argument).type === "Literal";
  if (taken?.type !== "ContinueStatement" || taken.label) return false;
  for (let p = ctx.parent.get(taken); p; p = ctx.parent.get(p)) {
    if (["ForOfStatement", "ForInStatement", "ForStatement", "WhileStatement", "DoWhileStatement"].includes(p.type)) return within(effect, p.body);
    if (isFunction(p)) break;
  }
  return false;
}

function isAwaited(expr: N, ctx: Ctx): boolean {
  let c = expr;
  let p = ctx.parent.get(c);
  while (p && unwrap(p) !== p) [c, p] = [p, ctx.parent.get(p)];
  return p?.type === "AwaitExpression";
}

function isReturnedFrom(expr: N, ctx: Ctx, fn: N): boolean {
  let c = expr;
  let p = ctx.parent.get(c);
  while (p && unwrap(p) !== p) [c, p] = [p, ctx.parent.get(p)];
  if (p === fn && fn.type === "ArrowFunctionExpression" && p.body === c) return true;
  return p?.type === "ReturnStatement" && ctx.fnOf.get(p)?.node === fn && !finallyMayOverrideReturn(p, fn, ctx);
}

function settledPromiseArrayState(expr: N, ctx: Ctx, fn: N): "awaited" | "returned" | null {
  let c = expr;
  let p = ctx.parent.get(c);
  while (p && unwrap(p) !== p) [c, p] = [p, ctx.parent.get(p)];
  if (!p || p.type !== "CallExpression" || p.arguments.length !== 1 || unwrap(p.arguments[0]) !== unwrap(expr)) return null;
  const callee = unwrap(p.callee);
  const method = callee.type === "MemberExpression" ? memberName(callee) : null;
  if (method !== "allSettled") return null;
  const obj = unwrap(callee.object);
  if (obj.type !== "Identifier" || obj.name !== "Promise" || declarationOf(obj, ctx) !== undefined) return null;
  if (isAwaited(p, ctx)) return "awaited";
  if (isReturnedFrom(p, ctx, fn)) return "returned";
  return null;
}

function isSettledPromiseArray(expr: N, ctx: Ctx, fn: N): boolean {
  return settledPromiseArrayState(expr, ctx, fn) !== null;
}

/**
 * Whether a function written in place runs where it stands: handed to a call (`forEach((m) => …)`, also inside an
 * object or array literal), called at once, or returned (also inside a literal) to run where the call that makes it
 * runs. Any other (kept in a local, declared, a method of an object kept in a local) runs where it is called.
 * shortcut: a returned function, and a method of an object a factory returns, count where the factory runs, not where
 * they are called later; place them at those calls if consumers keep clients made that way.
 */
function runsInPlace(ctx: Ctx, g: N): boolean {
  if (argumentOf(ctx, g)) return true;
  let c = g;
  let p = ctx.parent.get(c);
  while (p && unwrap(p) !== p) [c, p] = [p, ctx.parent.get(p)];
  return ((p?.type === "CallExpression" || p?.type === "NewExpression") && p.callee === c) || returnedValue(ctx, g);
}

/** Whether a value is returned from the function around it, alone or in an object or array literal. */
function returnedValue(ctx: Ctx, x: N): boolean {
  let c = x;
  for (let p = ctx.parent.get(c); p; c = p, p = ctx.parent.get(p)) {
    if (p.type === "ReturnStatement") return !finallyMayOverrideReturn(p, ctx.fnOf.get(p)?.node, ctx);
    if (p.type === "ArrowFunctionExpression") return p.body === c;
    if (unwrap(p) === p && !["ObjectExpression", "ArrayExpression", "SpreadElement"].includes(p.type) && !(p.type === "Property" && p.value === c)) return false;
  }
  return false;
}

// Completeness is opt-in. Recognising a receiver's origin alone never certifies its methods.
const GLOBAL_CALLS = new Set(["String", "Number", "Boolean", "structuredClone"]);
const NATIVE_BUILDERS = new Set(["Error"]);
const GLOBAL_METHODS = new Map<string, ReadonlySet<string>>([
  ["console", new Set(["assert", "debug", "dir", "error", "info", "log", "table", "trace", "warn"])],
  ["JSON", new Set(["parse", "stringify"])],
  ["Math", new Set(["abs", "ceil", "floor", "max", "min", "pow", "round", "sqrt", "trunc"])],
  ["Array", new Set(["isArray"])],
  ["Object", new Set(["keys", "values", "entries"])],
  ["Date", new Set(["now"])],
]);
const BINDING_METHODS = new Map<string, ReadonlySet<string>>([
  ["kv", KV_METHODS],
  ["d1", new Set(["prepare", "exec", "batch", "withSession", "getBookmark"])],
  ["r2", new Set(["get", "head", "list", ...R2_WRITE])],
  ["queue_producer", SEND],
  ["durable_object", new Set(["idFromName", "idFromString", "newUniqueId", ...DO_STUB])],
]);
const STATEMENT_METHODS = new Set(["bind", "run", "first", "all", "raw"]);
const PREPARE = new Set(["prepare"]);
const MULTIPART = new Set(["createMultipartUpload", "resumeMultipartUpload"]);
const MULTIPART_METHODS = new Set(["uploadPart", "complete", "abort"]);
const CALLS = new Set(["CallExpression", "NewExpression", "TaggedTemplateExpression", "ImportExpression"]);
const UNSUPPORTED = new Set(["ClassDeclaration", "ClassExpression", "ForInStatement", "YieldExpression", "SpreadElement", "JSXElement", "JSXFragment"]);
const CHAIN_MAX = 100;

const MAX_STATIC_DEPTH = 32;
const MAX_SPECIALIZED_VISITS = 32;

type StaticPrimitive = boolean | number | string | null | undefined;
type StaticVal =
  | { kind: "prim"; value: StaticPrimitive }
  | { kind: "obj"; props: ReadonlyMap<string, StaticPrimitive>; complete: boolean };

function serializeStaticVal(v: StaticVal): string {
  const serPrim = (p: StaticPrimitive): string => {
    if (p === undefined) return "U";
    if (p === null) return "N";
    if (typeof p === "boolean") return p ? "T" : "F";
    if (typeof p === "string") return `S:${JSON.stringify(p)}`;
    if (Object.is(p, -0)) return "D:-0";
    if (Number.isNaN(p)) return "D:NaN";
    return `D:${String(p)}`;
  };
  if (v.kind === "prim") return serPrim(v.value);
  const entries = [...v.props.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `O:${v.complete ? 1 : 0}:{${entries.map(([k, val]) => `${JSON.stringify(k)}=>${serPrim(val)}`).join(",")}}`;
}

type Role = "env" | "batch" | "messages" | "message";
type Decl = NonNullable<ReturnType<typeof declarationOf>>;
type AckOrigin = { kind: "param"; index: number } | { kind: "decl"; decl: Decl };
type Target = { fn: N; given: Map<string, Role>; givenValues: Map<string, StaticVal>; paramValues: Map<number, StaticVal>; args: N[]; unconfirmed?: boolean };
type Bound = {
  scope: N;
  from: N | null;
  role?: Role;
  fixed: boolean;
  simple: boolean;
  loop?: boolean;
  key?: string;
  staticKey?: string;
  staticVal?: StaticVal;
  defaultExpr?: N;
};

/** A declaration or a const whose value is exactly this arrow. */
function directFunction(fn: N, ctx: Ctx): boolean {
  if (fn.type === "FunctionDeclaration") return !fn.generator;
  const { cur, parent } = outerOf(fn, ctx);
  return fn.type === "ArrowFunctionExpression" && parent?.type === "VariableDeclarator" && parent.init === cur && ctx.parent.get(parent)?.kind === "const";
}

type Placed = { node: N; at: number; visit: string | null; effect?: SideEffect };
type Decision = { node: N; duplicate: boolean; consumer: boolean };
type ValueOnDuplicate = number | string | null | undefined | boolean;

/** Follow calls for effect evidence and record each place completeness cannot be established. */
function reach(ctx: Ctx, root: N, effectOf: Map<N, SideEffect>, executionUnseen: Set<N>): {
  scope: Placed[];
  unseen: Placed[];
  isLoopAcked(body: N, decl: Decl, settlesReturn: boolean, isForOf: boolean, fn?: N): boolean;
  decisions(start: N, paths: ResultPath[], method: string | null): Decision[];
  roleOf(ref: N, visit: string | null): Role | undefined;
} {
  const out: Placed[] = [];
  const writes = writesOf(ctx);
  const writesAt = new Set([...writes.members.map((w) => w.at), ...[...writes.names.values()].flatMap((list) => list.map((w) => w.at))]);
  const program = ctx.nodes[0]!;
  const functions = new Map([...ctx.functions].filter(([name]) => !writes.names.has(name)));
  const methods = siblingMethods(ctx, root, functions, program);
  const tops = topNames(program);
  // Every identifier by name, so the references a top-level value has outside a scope are found without a walk each.
  const idents = new Map<string, N[]>();
  for (const n of ctx.nodes) if (n.type === "Identifier") (idents.get(n.name) ?? idents.set(n.name, []).get(n.name)!).push(n);
  /**
   * A function kept in a local only to be handed back (`const post = …; return { post }`): every reference to the name
   * is returned, alone or in a literal, so it counts where the call that makes it runs, as one written in the `return`
   * does (see runsInPlace).
   */
  const handedBack = (g: N): boolean => {
    let c = g;
    let p = ctx.parent.get(c);
    while (p && unwrap(p) !== p) [c, p] = [p, ctx.parent.get(p)];
    const id = p?.type === "VariableDeclarator" && p.init === c ? p.id : g.type === "FunctionDeclaration" ? g.id : null;
    const decl = id?.type === "Identifier" ? declarationOf(id, ctx) : null;
    if (!decl) return false;
    const refs = (idents.get(id.name) ?? []).filter((r) => r !== id && within(r, decl.scope) && !namesOnly(ctx, r) && declarationOf(r, ctx) === decl);
    return refs.length > 0 && refs.every((r) => returnedValue(ctx, r));
  };
  const unseen: Placed[] = [];
  const throwsMemo = new Map<string, boolean>();
  const throwsActive = new Set<N>();
  const keyOf = (t: Target) => {
    const roles = [...t.given].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, role]) => `${name}:${role}`).join("\0");
    const vals = [...t.givenValues].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, v]) => `${name}=${serializeStaticVal(v)}`).join("\0");
    const params = [...t.paramValues].sort(([a], [b]) => a - b).map(([idx, v]) => `${idx}=${serializeStaticVal(v)}`).join("\0");
    return `${ctx.index.get(t.fn)}\0${roles}\x01${vals}\x02${params}`;
  };
  const topValues = new Map<string, N>();
  const topConsts = new Map<string, N>();
  const sameName = (a: N, b: N) => declarationOf(a, ctx) === declarationOf(b, ctx);
  const rewritten = (ref: N) => (writes.names.get(ref.name) ?? []).some((w) => sameName(ref, w.ref));
  const baseOf = (expr: N): N => {
    let e = unwrap(expr);
    while (e.type === "MemberExpression") e = unwrap(e.object);
    return e;
  };
  // A write through any simple alias can change the original object's methods, including env binding methods.
  const aliases = new Map<unknown, Set<unknown>>();
  const objectKey = (ref: N) => ref.type === "ThisExpression" ? "this" : ref.type === "Identifier" ? (declarationOf(ref, ctx) ?? ref.name) : null;
  const link = (a: unknown, b: unknown) => (aliases.get(a) ?? aliases.set(a, new Set()).get(a)!).add(b);
  for (const n of ctx.nodes) {
    if (n.type !== "VariableDeclarator" || !n.init) continue;
    const source = objectKey(baseOf(n.init));
    const scope = declaredIn(ctx.parent.get(n)!, ctx);
    const fn = ctx.fnOf.get(n)!;
    const isTopConst = ctx.parent.get(n)?.kind === "const" && n.id.type === "Identifier";
    for (const name of boundNames(n.id)) {
      if (scope === program) {
        if (!topValues.has(name)) {
          topValues.set(name, unwrap(n.init));
          if (isTopConst) topConsts.set(name, unwrap(n.init));
        } else {
          topConsts.delete(name);
        }
      }
      if (source === null) continue;
      for (const decl of fn.names.get(name)?.get(scope) ?? []) {
        link(decl, source);
        link(source, decl);
      }
    }
  }
  const changedObjects = new Set(writes.members.map((w) => objectKey(w.ref)));
  for (const key of changedObjects) for (const alias of aliases.get(key) ?? []) changedObjects.add(alias);
  const changed = (e: N) => changedObjects.has(objectKey(baseOf(e)));
  const changedGlobals = new Set(writes.members.flatMap(({ ref, member }) => GLOBAL_OBJECTS.has(ref.name) && !declarationOf(ref, ctx) ? [member] : []));
  const rewriteOf = (e: N) => e.type === "Identifier" && (rewritten(e) || declarationOf(e, ctx) === null);
  const global = (e: N, name: string) =>
    e.type === "Identifier" && e.name === name && !declarationOf(e, ctx) && !tops.has(name) && !rewriteOf(e) && !changed(e) && !changedGlobals.has(name) && !changedGlobals.has(null);
  const platformFetch = (n: N): boolean => {
    if (!isGlobalFetch(n, ctx) || changedGlobals.has("fetch")) return false;
    const callee = unwrap(n.callee);
    if (callee.type === "Identifier") return global(callee, "fetch");
    const obj = unwrap(callee.object);
    return global(obj, obj.name);
  };

  // Only the WorkerEntrypoint's own methods and lexical arrows have its this.env.
  const holder = ctx.parent.get(ctx.parent.get(root) ?? root);
  const entry = holder?.type === "ClassBody" ? ctx.parent.get(holder) : null;
  const entryEnv = !!entry?.superClass && (entry.superClass.name === "WorkerEntrypoint" || memberName(entry.superClass) === "WorkerEntrypoint");
  const workerThis = (expr: N): boolean => {
    if (!entryEnv || changed(expr)) return false;
    for (let fn = ctx.fnOf.get(expr); fn?.node; fn = fn.parent ?? undefined) {
      const parent = ctx.parent.get(fn.node);
      if (parent && !parent.static && ctx.parent.get(parent) === holder) return true;
      if (fn.node.type !== "ArrowFunctionExpression") return false;
    }
    return false;
  };

  const isWriteTarget = (expr: N): boolean => {
    let cur = expr;
    let p = ctx.parent.get(cur);
    while (p) {
      if (unwrap(p) !== p || (p.type === "Property" && p.value === cur) || p.type === "ObjectPattern" || p.type === "ArrayPattern" || p.type === "RestElement" || (p.type === "AssignmentPattern" && p.left === cur)) {
        cur = p;
        p = ctx.parent.get(p);
        continue;
      }
      break;
    }
    return Boolean(
      (p?.type === "AssignmentExpression" && p.left === cur) ||
      ((p?.type === "ForInStatement" || p?.type === "ForOfStatement") && p.left === cur) ||
      p?.type === "UpdateExpression" ||
      (p?.type === "UnaryExpression" && p.operator === "delete"),
    );
  };
  const fnUsesThis = (fnNode: N): boolean =>
    fnNode.type !== "ArrowFunctionExpression" &&
    nodesWithin(ctx, fnNode).some((node) => {
      if (node.type !== "ThisExpression") return false;
      let ownerFn = ctx.fnOf.get(node)?.node;
      while (ownerFn && ownerFn.type === "ArrowFunctionExpression" && ownerFn !== fnNode) {
        ownerFn = ctx.fnOf.get(ownerFn)?.parent?.node;
      }
      return ownerFn === fnNode;
    });
  const fnThisMutatesOrEscapes = (fnNode: N): boolean => {
    for (const node of nodesWithin(ctx, fnNode)) {
      if (node.type !== "ThisExpression") continue;
      let ownerFn = ctx.fnOf.get(node)?.node;
      while (ownerFn && ownerFn.type === "ArrowFunctionExpression" && ownerFn !== fnNode) {
        ownerFn = ctx.fnOf.get(ownerFn)?.parent?.node;
      }
      if (ownerFn !== fnNode) continue;
      const { cur, parent } = outerOf(node, ctx);
      if (parent?.type !== "MemberExpression" || parent.object !== cur || memberName(parent) === null) return true;
      if (isWriteTarget(parent)) return true;
    }
    return false;
  };

  const scopeOf = (f: N, given: Map<string, Role>, givenValues: Map<string, StaticVal>, paramValues: ReadonlyMap<number, StaticVal>, captured?: (ref: N) => Bound | null, throwDepth = 0) => {
    const localThrowsMemo = new Map<string, boolean>();
    const nodes = nodesWithin(ctx, f);
    const bound = new Map<string, Bound[]>();
    const bind = (name: string, b: Bound) => bound.set(name, [...(bound.get(name) ?? []), b]);
    const bindParam = (fnNode: N, param: N) => {
      const isRootFn = fnNode === f;
      const simple = param.type === "Identifier";
      const fixed = simple || param.type === "ObjectPattern";
      if (param.type === "Identifier") {
        bind(param.name, {
          scope: fnNode, from: null,
          role: isRootFn ? given.get(param.name) : undefined,
          staticVal: isRootFn ? givenValues.get(param.name) : undefined,
          fixed, simple,
        });
      } else if (param.type === "AssignmentPattern") {
        const def = isRootFn ? unwrap(param.right) : undefined;
        if (param.left.type === "Identifier") {
          bind(param.left.name, {
            scope: fnNode, from: null,
            role: isRootFn ? given.get(param.left.name) : undefined,
            staticVal: isRootFn ? givenValues.get(param.left.name) : undefined,
            defaultExpr: def,
            fixed, simple,
          });
        } else if (param.left.type === "ObjectPattern") {
          for (const name of boundNames(param.left)) {
            const prop = param.left.properties.find((q: N) =>
              q.type === "Property" && ((q.value.type === "Identifier" && q.value.name === name) ||
                (q.value.type === "AssignmentPattern" && q.value.left.type === "Identifier" && q.value.left.name === name)));
            const propDef = isRootFn && prop?.value.type === "AssignmentPattern" ? unwrap(prop.value.right) : undefined;
            bind(name, {
              scope: fnNode, from: null,
              role: isRootFn ? given.get(name) : undefined,
              staticVal: isRootFn ? givenValues.get(name) : undefined,
              defaultExpr: propDef,
              fixed, simple,
            });
          }
        } else {
          for (const name of boundNames(param.left)) {
            bind(name, { scope: fnNode, from: null, role: isRootFn ? given.get(name) : undefined, fixed, simple });
          }
        }
      } else if (param.type === "ObjectPattern") {
        for (const name of boundNames(param)) {
          const prop = param.properties.find((q: N) =>
            q.type === "Property" && ((q.value.type === "Identifier" && q.value.name === name) ||
              (q.value.type === "AssignmentPattern" && q.value.left.type === "Identifier" && q.value.left.name === name)));
          const propDef = isRootFn && prop?.value.type === "AssignmentPattern" ? unwrap(prop.value.right) : undefined;
          bind(name, {
            scope: fnNode, from: null,
            role: isRootFn ? given.get(name) : undefined,
            staticVal: isRootFn ? givenValues.get(name) : undefined,
            defaultExpr: propDef,
            fixed, simple,
          });
        }
      } else {
        for (const name of boundNames(param)) {
          bind(name, { scope: fnNode, from: null, role: isRootFn ? given.get(name) : undefined, fixed, simple });
        }
      }
    };
    for (const n of nodes) {
      if (n.type === "VariableDeclarator") {
        const decl = ctx.parent.get(n)!;
        const loop = ctx.parent.get(decl)!;
        const iterated = loop.type === "ForOfStatement";
        const from = n.init ?? (iterated ? loop.right : null);
        const scope = declaredIn(decl, ctx);
        const fixed = decl.kind === "const" || (iterated && decl.kind === "let");
        for (const name of boundNames(n.id)) {
          const prop = n.id.type === "ObjectPattern" ? n.id.properties.find((p: N) => p.type === "Property" && p.value.type === "Identifier" && p.value.name === name) : null;
          const key = prop ? keyName(prop.key, prop.computed) ?? undefined : undefined;
          const staticProp = n.id.type === "ObjectPattern" ? n.id.properties.find((p: N) =>
            p.type === "Property" && ((p.value.type === "Identifier" && p.value.name === name) ||
              (p.value.type === "AssignmentPattern" && p.value.left.type === "Identifier" && p.value.left.name === name))) : null;
          const staticKey = staticProp ? keyName(staticProp.key, staticProp.computed) ?? undefined : undefined;
          const propDef = fixed && staticProp?.value.type === "AssignmentPattern" ? unwrap(staticProp.value.right) : undefined;
          bind(name, {
            scope, from, fixed, simple: n.id.type === "Identifier", loop: iterated, key,
            ...(staticKey && staticKey !== key ? { staticKey } : {}),
            ...(propDef ? { defaultExpr: propDef } : {}),
          });
        }
      } else if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id && n !== f) {
        bind(n.id.name, { scope: declaredIn(n, ctx), from: n, fixed: n.type === "FunctionDeclaration", simple: true });
      } else if (n.type === "CatchClause") {
        for (const name of boundNames(n.param)) bind(name, { scope: n, from: null, fixed: false, simple: false });
      } else if (isFunction(n)) {
        if (n.type === "FunctionExpression" && n.id) bind(n.id.name, { scope: n, from: n, fixed: true, simple: true });
        for (const param of n.params) bindParam(n, param);
      }
    }
    const parts = new Set(nodes.filter((n) => n !== f && isFunction(n) && !runsInPlace(ctx, n) && !handedBack(n)));
    const resolved = new Map<N, Bound | null>();
    const redeclared = new Set<N>();
    const resolve = (ref: N): Bound | null => {
      if (resolved.has(ref)) return resolved.get(ref)!;
      const scope = declarationOf(ref, ctx)?.scope;
      const matches = scope ? (bound.get(ref.name) ?? []).filter((b) => b.scope === scope) : [];
      if (matches.length > 1) redeclared.add(ref);
      const b = matches.length === 1 ? matches[0]! : matches.length === 0 && captured ? captured(ref) : null;
      resolved.set(ref, b);
      return b;
    };
    const valueOf = (ref: N) => {
      const local = resolve(ref);
      if (local) return local.from;
      return declarationOf(ref, ctx)?.scope === program ? (functions.get(ref.name) ?? topValues.get(ref.name) ?? null) : null;
    };
    const roles = new Map<N, Role | undefined>();
    const roleOf = (expr: N, depth = 0): Role | undefined => {
      const e = unwrap(expr);
      if (roles.has(e)) return roles.get(e);
      if (depth > CHAIN_MAX) return undefined;
      roles.set(e, undefined);
      const role = roleNow(e, depth);
      roles.set(e, role);
      return role;
    };
    const roleNow = (e: N, depth: number): Role | undefined => {
      if (changed(e)) return undefined;
      if (e.type === "Identifier" && !rewriteOf(e)) {
        if (declarationOf(e, ctx)?.site.type === "ImportSpecifier" && isEnvRoot(e, ctx.fnOf.get(e)!)) return "env";
        const b = resolve(e);
        if (!b?.fixed) return undefined;
        if (b.role) return b.role !== "env" || b.simple ? b.role : undefined;
        if (b.from) {
          const from = roleOf(b.from, depth + 1);
          if (b.key === "messages" && from === "batch") return "messages";
          if (b.loop) return b.simple && from === "messages" ? "message" : undefined;
          if (b.simple) return from;
        }
        if (b.simple && isFunction(b.scope) && b.scope !== f && b.scope.params[0]?.name === e.name) {
          const call = argumentOf(ctx, b.scope);
          if (call && call.type === "CallExpression" && unwrap(call.arguments[0]) === b.scope) {
            const callee = unwrap(call.callee);
            if (LOOP_METHODS.has(memberName(callee) ?? "") && roleOf(callee.object, depth + 1) === "messages") return "message";
          }
        }
      } else if (e.type === "MemberExpression") {
        const obj = unwrap(e.object);
        if (memberName(e) === "env" && obj.type === "ThisExpression" && workerThis(obj)) return "env";
        const base = roleOf(obj, depth + 1);
        if (base === "batch" && memberName(e) === "messages") return "messages";
        if (base === "messages" && e.computed && /^\d+$/.test(memberName(e) ?? "")) return "message";
      }
      return undefined;
    };
    const bindingMemo = [new Map<N, string | null>(), new Map<N, string | null>()];
    /** Resolve a binding using the roles at this call site. */
    const bindingName = (expr: N, fixed: boolean, depth = 0): string | null => {
      const e = unwrap(expr);
      const memo = bindingMemo[Number(fixed)]!;
      if (memo.has(e)) return memo.get(e)!;
      if (depth > CHAIN_MAX || changed(e)) return null;
      memo.set(e, null);
      let name: string | null = null;
      if (e.type === "Identifier" && !rewriteOf(e)) {
        const b = resolve(e);
        if (b?.from && !b.loop && (!fixed || b.fixed)) name = b.simple ? bindingName(b.from, fixed, depth + 1) : roleOf(b.from) === "env" ? (b.key ?? null) : null;
        else if (b?.role === "env") name = bindingOf(e, ctx.fnOf.get(e)!)?.name ?? null;
      } else if (e.type === "MemberExpression") {
        if (roleOf(e.object) === "env") name = memberName(e);
      } else if (e.type === "CallExpression" && memberName(unwrap(e.callee)) === "withSession") {
        const candidate = bindingName(unwrap(e.callee).object, fixed, depth + 1);
        if (candidate !== null && ctx.kinds.get(candidate) === "d1") name = candidate;
      }
      // A binding name that holds a home path is not read (decision 21): which binding it is is not known.
      name = envBindingName(name);
      memo.set(e, name);
      return name;
    };
    const callOn = (n: N, fixed = true) => {
      const callee = unwrap(n.callee);
      const method = memberName(callee);
      if (method === null) return null;
      const binding = bindingName(callee.object, fixed);
      if (binding === null) return null;
      return { kind: ctx.kinds.get(binding), method };
    };
    const isDeclId = (r: N, decl: Decl): boolean => {
      if (r === decl.site) return true;
      if (decl.site.type === "VariableDeclarator") return within(r, decl.site.id);
      if (isFunction(decl.scope)) {
        for (let c: N | undefined = r, p = ctx.parent.get(c); c && within(c, decl.site); c = p, p = p ? ctx.parent.get(p) : undefined) {
          if (p?.type === "AssignmentPattern" && p.right === c) return false;
          if (p?.type === "Property" && p.computed && p.key === c) return false;
          if (c === decl.site) return true;
        }
      }
      return false;
    };
    const objectEscapesInFn = (ident: N, allowRef?: N): boolean => {
      const decl = declarationOf(ident, ctx);
      if (!decl) return true;
      const varDecl = decl.site.type === "VariableDeclarator" ? ctx.parent.get(decl.site) : null;
      if (varDecl && ctx.parent.get(varDecl)?.type === "ExportNamedDeclaration") return true;
      return (idents.get(ident.name) ?? []).some((r) => {
        if (r === allowRef || !within(r, decl.scope) || namesOnly(ctx, r) || declarationOf(r, ctx) !== decl || isDeclId(r, decl)) return false;
        const { cur, parent } = outerOf(r, ctx);
        if (parent?.type === "MemberExpression" && parent.object === cur && memberName(parent) !== null) return false;
        if (parent?.type === "VariableDeclarator" && parent.init === cur && parent.id.type === "ObjectPattern") return false;
        return true;
      });
    };
    const truthyVal = (v: StaticVal): boolean => (v.kind === "obj" ? true : Boolean(v.value));
    const staticMemo = new Map<N, StaticVal | null>();
    const staticActive = new Set<N>();
    const propOfObj = (obj: StaticVal, key: string): StaticVal | null => {
      if (obj.kind === "prim") return null;
      if (obj.props.has(key)) return { kind: "prim", value: obj.props.get(key) };
      // Never fold Object.prototype properties or __proto__ accesses to undefined.
      if (key === "__proto__" || key in Object.prototype) return null;
      return obj.complete ? { kind: "prim", value: undefined } : null;
    };
    const staticValueOf = (expr: N, depth = 0, allowObjRef?: N): StaticVal | null => {
      const e = unwrap(expr);
      const useCache = !allowObjRef;
      if (useCache && staticMemo.has(e)) return staticMemo.get(e)!;
      if (depth > MAX_STATIC_DEPTH || staticActive.has(e)) return null;
      staticActive.add(e);
      const val = staticValueNow(e, depth, allowObjRef);
      staticActive.delete(e);
      if (useCache) staticMemo.set(e, val);
      return val;
    };
    const staticValueNow = (e: N, depth: number, allowObjRef?: N): StaticVal | null => {
      if (e.type === "Literal") {
        if (e.regex || e.bigint !== undefined) return null;
        if (e.value === null || typeof e.value === "boolean" || typeof e.value === "number" || typeof e.value === "string") {
          return { kind: "prim", value: e.value };
        }
        return null;
      }
      if (e.type === "TemplateLiteral") {
        let out = e.quasis[0]?.value.cooked ?? "";
        for (let i = 0; i < e.expressions.length; i++) {
          const ev = staticValueOf(e.expressions[i]!, depth + 1);
          if (ev?.kind !== "prim") return null;
          out += String(ev.value) + (e.quasis[i + 1]?.value.cooked ?? "");
        }
        return { kind: "prim", value: out };
      }
      if (e.type === "Identifier") {
        if (global(e, "undefined")) return { kind: "prim", value: undefined };
        if (global(e, "NaN")) return { kind: "prim", value: NaN };
        if (global(e, "Infinity")) return { kind: "prim", value: Infinity };
        const rewrittenStatic = (() => {
          const decl = declarationOf(e, ctx);
          if (decl === null) return true;
          const isParam = Boolean(decl && isFunction(decl.scope) && Array.isArray(decl.scope.params) && decl.scope.params.includes(decl.site));
          return (writes.names.get(e.name) ?? []).some(
            (w) => sameName(e, w.ref) && !(isParam && w.at.type === "AssignmentPattern" && within(w.at, decl!.site)),
          );
        })();
        if (rewrittenStatic || redeclared.has(e)) return null;
        const b = resolve(e);
        const safeObj = (v: StaticVal | null): StaticVal | null =>
          v?.kind === "obj" && (changed(e) || objectEscapesInFn(e, allowObjRef)) ? null : v;
        if (b) {
          if (b.staticVal !== undefined) {
            if (b.staticVal.kind === "prim" && b.staticVal.value === undefined && b.defaultExpr) {
              return safeObj(staticValueOf(b.defaultExpr, depth + 1));
            }
            return safeObj(b.staticVal);
          }
          if (b.fixed && b.from && !b.loop) {
            if (b.simple) return safeObj(staticValueOf(b.from, depth + 1, allowObjRef === e ? e : undefined));
            const k = b.key ?? b.staticKey;
            if (k !== undefined) {
              const targetRef = unwrap(b.from);
              const fromVal = staticValueOf(b.from, depth + 1, targetRef.type === "Identifier" ? targetRef : undefined);
              const got = fromVal ? propOfObj(fromVal, k) : null;
              if (got?.kind === "prim" && got.value === undefined && b.defaultExpr) {
                return safeObj(staticValueOf(b.defaultExpr, depth + 1));
              }
              return safeObj(got);
            }
          }
          return null;
        }
        if (declarationOf(e, ctx)?.scope === program) {
          const init = topConsts.get(e.name);
          if (!init) return null;
          return safeObj(staticValueOf(init, depth + 1));
        }
        return null;
      }
      if (e.type === "ObjectExpression") {
        if (changed(e)) return null;
        const props = new Map<string, StaticPrimitive>();
        let complete = true;
        for (const p of e.properties as N[]) {
          if (p.type === "SpreadElement") return null;
          const k = p.type === "Property" ? keyName(p.key, p.computed) : null;
          if (k === null) return null;
          if (!p.computed && k === "__proto__") return null;
          if (p.kind !== "init") {
            props.delete(k);
            complete = false;
            continue;
          }
          const v = staticValueOf(p.value, depth + 1);
          if (v?.kind === "prim") props.set(k, v.value);
          else {
            props.delete(k);
            complete = false;
          }
        }
        return { kind: "obj", props, complete };
      }
      if (e.type === "MemberExpression") {
        const objNode = unwrap(e.object);
        const allowId = objNode.type === "Identifier" ? objNode : undefined;
        const objVal = staticValueOf(e.object, depth + 1, allowId);
        if (e.optional && objVal?.kind === "prim" && (objVal.value === null || objVal.value === undefined)) {
          return { kind: "prim", value: undefined };
        }
        if (changed(e.object)) return null;
        const name = memberName(e);
        if (name === null || !objVal || objVal.kind !== "obj") return null;
        return propOfObj(objVal, name);
      }
      if (e.type === "UnaryExpression") {
        if (e.operator === "!") {
          const t = staticTruthiness(e.argument, depth + 1);
          return t === null ? null : { kind: "prim", value: !t };
        }
        const v = staticValueOf(e.argument, depth + 1);
        if (!v) return null;
        if (e.operator === "void") return { kind: "prim", value: undefined };
        if (e.operator === "typeof") {
          return { kind: "prim", value: v.kind === "obj" ? "object" : v.value === null ? "object" : typeof v.value };
        }
        if (v.kind === "prim") {
          if (e.operator === "+") return { kind: "prim", value: Number(v.value) };
          if (e.operator === "-") return { kind: "prim", value: -Number(v.value) };
        }
        return null;
      }
      if (e.type === "BinaryExpression") {
        const lv = staticValueOf(e.left, depth + 1);
        const rv = staticValueOf(e.right, depth + 1);
        if (lv?.kind !== "prim" || rv?.kind !== "prim") return null;
        switch (e.operator) {
          case "===": return { kind: "prim", value: lv.value === rv.value };
          case "!==": return { kind: "prim", value: lv.value !== rv.value };
          case "==": return { kind: "prim", value: lv.value == rv.value };
          case "!=": return { kind: "prim", value: lv.value != rv.value };
          case "<":
          case "<=":
          case ">":
          case ">=":
            if ((typeof lv.value === "number" && typeof rv.value === "number") || (typeof lv.value === "string" && typeof rv.value === "string")) {
              if (e.operator === "<") return { kind: "prim", value: lv.value < rv.value };
              if (e.operator === "<=") return { kind: "prim", value: lv.value <= rv.value };
              if (e.operator === ">") return { kind: "prim", value: lv.value > rv.value };
              return { kind: "prim", value: lv.value >= rv.value };
            }
            return null;
          default:
            return null;
        }
      }
      if (e.type === "LogicalExpression") {
        const lv = staticValueOf(e.left, depth + 1);
        if (!lv) return null;
        if (e.operator === "&&") return truthyVal(lv) ? staticValueOf(e.right, depth + 1) : lv;
        if (e.operator === "||") return truthyVal(lv) ? lv : staticValueOf(e.right, depth + 1);
        if (e.operator === "??") {
          return lv.kind === "obj" || (lv.value !== null && lv.value !== undefined) ? lv : staticValueOf(e.right, depth + 1);
        }
        return null;
      }
      if (e.type === "ConditionalExpression") {
        const t = staticTruthiness(e.test, depth + 1);
        if (t === true) return staticValueOf(e.consequent, depth + 1);
        if (t === false) return staticValueOf(e.alternate, depth + 1);
        return null;
      }
      if (e.type === "SequenceExpression") {
        const exprs = e.expressions as N[];
        if (exprs.length === 0) return null;
        let last: StaticVal | null = null;
        for (const item of exprs) {
          last = staticValueOf(item, depth + 1);
          if (last === null) return null;
        }
        return last;
      }
      if (e.type === "CallExpression" && unwrap(e.callee).type === "Identifier" && global(unwrap(e.callee), "Boolean")) {
        if (e.arguments.length === 0) return { kind: "prim", value: false };
        if (e.arguments.length === 1 && e.arguments[0]!.type !== "SpreadElement") {
          const t = staticTruthiness(e.arguments[0]!, depth + 1);
          return t === null ? null : { kind: "prim", value: t };
        }
      }
      return null;
    };
    const staticTruthiness = (expr: N, depth = 0): boolean | null => {
      if (depth > MAX_STATIC_DEPTH) return null;
      const val = staticValueOf(expr, depth);
      if (val !== null) return truthyVal(val);
      const e = unwrap(expr);
      if (e.type === "UnaryExpression" && e.operator === "!") {
        const inner = staticTruthiness(e.argument, depth + 1);
        return inner === null ? null : !inner;
      }
      if (e.type === "LogicalExpression") {
        if (e.operator === "&&") {
          const lt = staticTruthiness(e.left, depth + 1);
          if (lt === false) return false;
          const rt = staticTruthiness(e.right, depth + 1);
          if (lt === true) return rt;
          if (rt === false) return false;
          return null;
        }
        if (e.operator === "||") {
          const lt = staticTruthiness(e.left, depth + 1);
          if (lt === true) return true;
          const rt = staticTruthiness(e.right, depth + 1);
          if (lt === false) return rt;
          if (rt === true) return true;
          return null;
        }
        if (e.operator === "??") {
          const lv = staticValueOf(e.left, depth + 1);
          if (lv !== null) return lv.kind === "obj" || (lv.value !== null && lv.value !== undefined) ? truthyVal(lv) : staticTruthiness(e.right, depth + 1);
        }
      }
      if (e.type === "CallExpression" && unwrap(e.callee).type === "Identifier" && global(unwrap(e.callee), "Boolean")) {
        if (e.arguments.length === 0) return false;
        if (e.arguments.length === 1 && e.arguments[0]!.type !== "SpreadElement") return staticTruthiness(e.arguments[0]!, depth + 1);
      }
      return null;
    };
    const pureObjectDefault = (expr: N): StaticVal | null => {
      const e = unwrap(expr);
      if (e.type !== "ObjectExpression") return null;
      const props = new Map<string, StaticPrimitive>();
      let complete = true;
      for (const p of e.properties as N[]) {
        if (p.type === "SpreadElement") return null;
        const k = p.type === "Property" ? keyName(p.key, p.computed) : null;
        if (k === null) return null;
        if (!p.computed && k === "__proto__") return null;
        if (p.kind !== "init") {
          props.delete(k);
          complete = false;
          continue;
        }
        const v = unwrap(p.value);
        if (v.type === "Literal" && !v.regex && v.bigint === undefined && (v.value === null || ["boolean", "number", "string"].includes(typeof v.value))) {
          props.set(k, v.value);
        } else if (v.type === "Identifier" && global(v, "undefined")) {
          props.set(k, undefined);
        } else {
          props.delete(k);
          complete = false;
        }
      }
      return { kind: "obj", props, complete };
    };
    const withArgs = (fn: N, args: N[], message = false, argsKnown = true, unconfirmed = false): Target => {
      const given = new Map<string, Role>();
      const givenValues = new Map<string, StaticVal>();
      const paramValues = new Map<number, StaticVal>();
      let spreadSeen = false;
      for (const [i, p] of fn.params.entries()) {
        const arg = args[i];
        if (arg?.type === "SpreadElement") {
          spreadSeen = true;
          break;
        }
        const role = arg ? roleOf(arg) : i === args.length && message ? "message" : undefined;
        if (role) {
          if (p.type === "Identifier") given.set(p.name, role);
          if (p.type === "ObjectPattern" && role === "env") for (const name of boundNames(p)) given.set(name, "env");
          if (p.type === "ObjectPattern" && role === "batch") for (const prop of p.properties) {
            if (prop.type === "Property" && keyName(prop.key, prop.computed) === "messages" && prop.value.type === "Identifier") given.set(prop.value.name, "messages");
          }
        }
        let argVal: StaticVal | null = null;
        if (arg) {
          const uArg = unwrap(arg);
          argVal = staticValueOf(arg, 0, uArg.type === "Identifier" ? uArg : undefined);
        } else if (argsKnown && !spreadSeen && !(message && i === args.length)) {
          argVal = { kind: "prim", value: undefined };
        }
        if (!argVal) continue;
        paramValues.set(i, argVal);
        if (p.type === "Identifier") givenValues.set(p.name, argVal);
        else if (p.type === "AssignmentPattern") {
          if (p.left.type === "Identifier") givenValues.set(p.left.name, argVal);
          else if (p.left.type === "ObjectPattern") {
            const objVal = argVal.kind === "prim" && argVal.value === undefined ? pureObjectDefault(p.right) : argVal;
            if (objVal?.kind === "obj") {
              for (const prop of p.left.properties as N[]) {
                if (prop.type !== "Property") continue;
                const k = keyName(prop.key, prop.computed);
                if (k === null) continue;
                const pv = propOfObj(objVal, k);
                if (!pv) continue;
                if (prop.value.type === "Identifier") givenValues.set(prop.value.name, pv);
                else if (prop.value.type === "AssignmentPattern" && prop.value.left.type === "Identifier") {
                  givenValues.set(prop.value.left.name, pv);
                }
              }
            }
          }
        } else if (p.type === "ObjectPattern" && argVal.kind === "obj") {
          for (const prop of p.properties as N[]) {
            if (prop.type !== "Property") continue;
            const k = keyName(prop.key, prop.computed);
            if (k === null) continue;
            const pv = propOfObj(argVal, k);
            if (!pv) continue;
            if (prop.value.type === "Identifier") givenValues.set(prop.value.name, pv);
            else if (prop.value.type === "AssignmentPattern" && prop.value.left.type === "Identifier") {
              givenValues.set(prop.value.left.name, pv);
            }
          }
        }
      }
      return unconfirmed ? { fn, given, givenValues, paramValues, args, unconfirmed: true } : { fn, given, givenValues, paramValues, args };
    };
    const leafMemo = new Map<N, N[]>();
    const leavesOf = (expr: N, depth = 0): N[] => {
      const e = unwrap(expr);
      if (leafMemo.has(e)) return leafMemo.get(e)!;
      leafMemo.set(e, [e]);
      if (depth > CHAIN_MAX) return [e];
      let leaves = [e];
      if (e.type === "ConditionalExpression") leaves = [...leavesOf(e.consequent, depth + 1), ...leavesOf(e.alternate, depth + 1)];
      else if (e.type === "LogicalExpression") leaves = [...leavesOf(e.left, depth + 1), ...leavesOf(e.right, depth + 1)];
      else if (e.type === "Identifier" && !rewriteOf(e)) {
        const value = valueOf(e);
        if (value && value.type !== "ClassDeclaration" && (resolve(e)?.fixed ?? true)) leaves = leavesOf(value, depth + 1);
      }
      const distinct = [...new Set(leaves)];
      leafMemo.set(e, distinct);
      return distinct;
    };
    const classThisMutatesOrEscapes = (body: N): boolean => {
      for (const m of body.body as N[]) {
        if (m.type === "StaticBlock" || m.static) continue;
        if (m.type === "MethodDefinition") {
          if (m.kind !== "constructor" && keyName(m.key, m.computed) === null) return true;
          if (isFunction(m.value) && fnThisMutatesOrEscapes(m.value)) return true;
        } else if (m.type === "PropertyDefinition") {
          if (keyName(m.key, m.computed) === null) return true;
          const val = m.value ? unwrap(m.value) : null;
          if (!val) continue;
          if (isFunction(val)) {
            if (fnThisMutatesOrEscapes(val)) return true;
          } else {
            const fieldOwner = ctx.fnOf.get(val)?.node;
            for (const node of nodesWithin(ctx, val)) {
              if (node.type !== "ThisExpression") continue;
              let ownerFn = ctx.fnOf.get(node)?.node;
              while (ownerFn && ownerFn.type === "ArrowFunctionExpression" && ownerFn !== fieldOwner && within(ownerFn, val)) {
                ownerFn = ctx.fnOf.get(ownerFn)?.parent?.node;
              }
              if (ownerFn !== fieldOwner) continue;
              const { cur, parent } = outerOf(node, ctx);
              if (parent?.type !== "MemberExpression" || parent.object !== cur || memberName(parent) === null || isWriteTarget(parent)) return true;
            }
          }
        }
      }
      return false;
    };
    const objectThisMutatesOrEscapes = (initObj: N, seen = new Set<N>()): boolean => {
      if (seen.has(initObj)) return true;
      seen.add(initObj);
      const isFnNode = (x: N): boolean => isFunction(x);
      for (const p of initObj.properties as N[]) {
        if (p.type !== "Property" || p.kind !== "init" || keyName(p.key, p.computed) === null) return true;
        const val = unwrap(p.value);
        if (isFnNode(val)) {
          if (fnThisMutatesOrEscapes(val)) return true;
        } else if (val.type === "Literal" || (val.type === "TemplateLiteral" && val.expressions.length === 0) || (val.type === "Identifier" && global(val, "undefined"))) {
          continue;
        } else if (val.type === "ObjectExpression") {
          if (objectThisMutatesOrEscapes(val, seen)) return true;
        } else if (val.type === "Identifier") {
          const ref = fnRefInfo(val, 0, seen);
          if (!ref || ref.unconfirmed || fnThisMutatesOrEscapes(ref.fn)) return true;
        } else {
          seen.delete(initObj);
          return true;
        }
      }
      seen.delete(initObj);
      return false;
    };
    const isHolderThis = (expr: N | null | undefined): boolean => {
      if (!expr) return false;
      const e = unwrap(expr);
      if (e.type !== "ThisExpression" || changed(e)) return false;
      for (let fn = ctx.fnOf.get(e)?.node; fn; fn = ctx.fnOf.get(fn)?.parent?.node) {
        if ([...methods.values()].includes(fn)) return true;
        if (fn.type !== "ArrowFunctionExpression") break;
      }
      return false;
    };
    /** A literal object's statically selected method. Escaping or `this`-mutating objects remain unconfirmed (side effects only). */
    const fnRefInfo = (expr: N, depth = 0, seenObjs?: Set<N>): { fn: N; unconfirmed: boolean } | null => {
      if (depth > CHAIN_MAX) return null;
      const e = unwrap(expr);
      if (e.type === "Identifier") {
        if (rewriteOf(e)) return null;
        const local = resolve(e);
        if (redeclared.has(e) || (local && (!local.simple || local.loop))) return null;
        const rawInit = valueOf(e);
        const init = rawInit ? unwrap(rawInit) : null;
        const topFn = declarationOf(e, ctx)?.scope === program && functions.get(e.name) === init;
        if (isFunction(init) && (parts.has(init) || topFn || (!!captured && !!local) || init === f)) return { fn: init, unconfirmed: false };
        if (init?.type === "Identifier" && (local ? local.fixed : declarationOf(e, ctx)?.scope === program && topConsts.has(e.name))) {
          return fnRefInfo(init, depth + 1, seenObjs);
        }
        return null;
      }
      const method = memberName(e);
      if (method === null) return null;
      const obj = unwrap(e.object);
      if (changed(obj) || rewriteOf(obj)) return null;
      if (obj.type === "ThisExpression") {
        // A nested non-arrow function has its own this.
        for (let fn = ctx.fnOf.get(e)?.node; fn; fn = ctx.fnOf.get(fn)?.parent?.node) {
          if ([...methods.values()].includes(fn)) {
            const target = methods.get(method) ?? null;
            if (!target) return null;
            const thisMutates =
              [...methods.values()].some((mfn) => fnThisMutatesOrEscapes(mfn)) ||
              (holder?.type === "ObjectExpression" && objectThisMutatesOrEscapes(holder, seenObjs)) ||
              (holder?.type === "ClassBody" && classThisMutatesOrEscapes(holder));
            return { fn: target, unconfirmed: thisMutates };
          }
          if (fn.type !== "ArrowFunctionExpression") break;
        }
        return null;
      }
      if (obj.type !== "Identifier") return null;
      const objLocal = resolve(obj);
      if (redeclared.has(obj) || (objLocal && (!objLocal.simple || objLocal.loop))) return null;
      const rawObj = valueOf(obj);
      const init = rawObj ? unwrap(rawObj) : null;
      if (init?.type !== "ObjectExpression" || init.properties.some((p: N) => p.type !== "Property" || keyName(p.key, p.computed) === null)) return null;
      const unconfirmed = objectEscapesInFn(obj) || objectThisMutatesOrEscapes(init, seenObjs);
      const prop = (init.properties as N[]).findLast((p) => keyName(p.key, p.computed) === method);
      if (prop?.kind !== "init") return null;
      const val = unwrap(prop.value);
      if (isFunction(val)) return { fn: val, unconfirmed };
      const inner = fnRefInfo(val, depth + 1, seenObjs);
      if (!inner) return null;
      const reboundThis = [...methods.values()].includes(inner.fn) && fnUsesThis(inner.fn);
      return { fn: inner.fn, unconfirmed: unconfirmed || inner.unconfirmed || reboundThis };
    };
    const fnRef = (expr: N, depth = 0): N | null => fnRefInfo(expr, depth)?.fn ?? null;
    const isSafeFnUse = (node: N, parent: N | undefined): boolean => {
      if (parent?.type === "CallExpression" && parent.callee === node) return true;
      if (parent?.type === "MemberExpression" && parent.object === node && (memberName(parent) === "call" || memberName(parent) === "apply")) {
        const m = outerOf(parent, ctx);
        return m.parent?.type === "CallExpression" && m.parent.callee === m.cur;
      }
      return false;
    };
    const fnCallApplyUnconfirmed = (fnExpr: N, targetFn: N, depth = 0): boolean => {
      if (depth > CHAIN_MAX) return true;
      if (
        changedObjects.has("Function") ||
        changedObjects.has("globalThis") ||
        changedObjects.has("self") ||
        changedGlobals.has("Function") ||
        changedGlobals.has(null) ||
        (idents.get("Function") ?? []).some((r) => !declarationOf(r, ctx) && !namesOnly(ctx, r))
      ) {
        return true;
      }
      if (targetFn.type === "FunctionExpression" && targetFn.id && changed(targetFn.id)) return true;
      const e = unwrap(fnExpr);
      if (changed(e)) return true;
      if (e.type === "Identifier") {
        const visited = new Set<unknown>();
        let cur: N | null = e;
        while (cur && cur.type === "Identifier") {
          const decl = declarationOf(cur, ctx);
          if (!decl || visited.has(decl)) return true;
          visited.add(decl);
          if (changed(cur)) return true;
          const siteParent = ctx.parent.get(decl.site);
          if (siteParent?.type === "ExportNamedDeclaration" || siteParent?.type === "ExportDefaultDeclaration") return true;
          if (decl.site.type === "VariableDeclarator" && siteParent && ctx.parent.get(siteParent)?.type === "ExportNamedDeclaration") return true;
          for (const r of idents.get(cur.name) ?? []) {
            if (!within(r, decl.scope) || namesOnly(ctx, r) || declarationOf(r, ctx) !== decl || isDeclId(r, decl)) continue;
            const { cur: node, parent } = outerOf(r, ctx);
            if (!isSafeFnUse(node, parent)) return true;
          }
          const rawInit = valueOf(cur);
          const init = rawInit ? unwrap(rawInit) : null;
          if (init?.type === "Identifier") cur = init;
          else break;
        }
        return false;
      }
      if (e.type === "MemberExpression") {
        const obj = unwrap(e.object);
        const propName = memberName(e);
        if (propName === null) return true;
        if (obj.type === "ThisExpression") {
          if (holder?.type === "ClassBody") {
            const cls = ctx.parent.get(holder);
            if (cls?.id && changed(cls.id)) return true;
          }
          if (holder) {
            for (const node of nodesWithin(ctx, holder)) {
              if (node.type !== "ThisExpression") continue;
              const { cur: thisNode, parent } = outerOf(node, ctx);
              if (parent?.type === "MemberExpression" && parent.object === thisNode && memberName(parent) === propName) {
                const m = outerOf(parent, ctx);
                if (!isSafeFnUse(m.cur, m.parent)) return true;
              }
            }
          }
          let initVal: N | null = null;
          if (holder?.type === "ClassBody") {
            for (const m of holder.body as N[]) {
              if (m.type === "MethodDefinition" && !m.static && m.kind !== "constructor" && keyName(m.key, m.computed) === propName) {
                initVal = m.value ? unwrap(m.value) : null;
              }
            }
            for (const m of holder.body as N[]) {
              if (m.type === "PropertyDefinition" && !m.static && keyName(m.key, m.computed) === propName) {
                initVal = m.value ? unwrap(m.value) : null;
              }
            }
          } else if (holder?.type === "ObjectExpression") {
            const prop = (holder.properties as N[]).findLast((p) => p.type === "Property" && keyName(p.key, p.computed) === propName);
            if (prop?.kind === "init" && prop.value) initVal = unwrap(prop.value);
          }
          if (initVal && !isFunction(initVal)) return fnCallApplyUnconfirmed(initVal, targetFn, depth + 1);
          return false;
        }
        if (obj.type === "Identifier") {
          const decl = declarationOf(obj, ctx);
          if (!decl) return true;
          for (const r of idents.get(obj.name) ?? []) {
            if (!within(r, decl.scope) || namesOnly(ctx, r) || declarationOf(r, ctx) !== decl || isDeclId(r, decl)) continue;
            const { cur: oNode, parent } = outerOf(r, ctx);
            if (parent?.type === "MemberExpression" && parent.object === oNode && memberName(parent) === propName) {
              const m = outerOf(parent, ctx);
              if (!isSafeFnUse(m.cur, m.parent)) return true;
            }
          }
          const rawObj = valueOf(obj);
          const initObj = rawObj ? unwrap(rawObj) : null;
          if (initObj?.type === "ObjectExpression") {
            const prop = (initObj.properties as N[]).findLast((p) => p.type === "Property" && keyName(p.key, p.computed) === propName);
            if (prop?.kind !== "init") return true;
            const val = prop.value ? unwrap(prop.value) : null;
            if (val && !isFunction(val)) return fnCallApplyUnconfirmed(val, targetFn, depth + 1);
          }
          return false;
        }
        return true;
      }
      return true;
    };
    const targetOf = (n: N): Target | null => {
      if (n.type !== "CallExpression") return null;
      const callee = unwrap(n.callee);
      const ref = fnRefInfo(callee);
      if (ref) return withArgs(ref.fn, n.arguments, false, true, ref.unconfirmed);
      const method = memberName(callee);
      if (method !== "call" && method !== "apply") return null;
      const via = fnRefInfo(callee.object);
      if (!via) return null;
      const firstArg = n.arguments[0] as N | undefined;
      const firstSpread = firstArg?.type === "SpreadElement";
      const thisArg = firstArg && !firstSpread ? firstArg : null;
      const memberUnconfirmed = fnCallApplyUnconfirmed(callee.object, via.fn);
      const receiverUnconfirmed = fnUsesThis(via.fn) && !isHolderThis(thisArg);
      const secondArg = !firstSpread ? (n.arguments[1] as N | undefined) : undefined;
      const list = secondArg && secondArg.type !== "SpreadElement" ? unwrap(secondArg) : null;
      const applyList = !secondArg ? [] : list?.type === "ArrayExpression" && list.elements.every(Boolean) ? list.elements : [];
      const callArgs = firstSpread ? [] : method === "call" ? n.arguments.slice(1) : applyList;
      const argsKnown = !firstSpread && (method === "call" || !secondArg || (list?.type === "ArrayExpression" && list.elements.every(Boolean)));
      return withArgs(via.fn, callArgs, false, argsKnown, via.unconfirmed || memberUnconfirmed || receiverUnconfirmed || firstSpread);
    };
    const callbackOf = (leaf: N, messages: boolean): Target[] => {
      const bind = leaf.type === "CallExpression" && memberName(unwrap(leaf.callee)) === "bind";
      const refs = bind ? leavesOf(unwrap(leaf.callee).object) : [leaf];
      const args: N[] = bind ? leaf.arguments.slice(1) : [];
      return refs.flatMap((e) => {
        const fn = isFunction(e) ? e : fnRef(e);
        return fn && (parts.has(fn) || !within(fn, f)) ? [withArgs(fn, args, messages, false)] : [];
      });
    };
    const messageIterator = (n: N): boolean => {
      const callee = n.type === "CallExpression" ? unwrap(n.callee) : null;
      return !!callee && LOOP_METHODS.has(memberName(callee) ?? "") && roleOf(callee.object) === "messages";
    };
    const fromHandle = (expr: N, kind: string, methods: ReadonlySet<string>, chain?: string, depth = 0): boolean => {
      const e = unwrap(expr);
      if (depth > CHAIN_MAX || changed(e) || rewriteOf(e)) return false;
      if (e.type === "AwaitExpression") return fromHandle(e.argument, kind, methods, chain, depth + 1);
      if (e.type === "Identifier") {
        const b = resolve(e);
        return !!b?.fixed && !!b.from && b.simple && !b.loop && fromHandle(b.from, kind, methods, chain, depth + 1);
      }
      if (e.type !== "CallExpression" || !within(e, f)) return false;
      const b = callOn(e);
      if (b) return b.kind === kind && methods.has(b.method);
      const callee = unwrap(e.callee);
      return !!chain && memberName(callee) === chain && fromHandle(callee.object, kind, methods, chain, depth + 1);
    };
    const isStatement = (e: N) => fromHandle(e, "d1", PREPARE, "bind");
    const globalCall = (n: N): boolean => {
      if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
      const callee = unwrap(n.callee);
      if (platformFetch(n)) return true;
      if (callee.type === "Identifier") {
        if (!global(callee, callee.name)) return false;
        const known = n.type === "NewExpression" ? NATIVE_BUILDERS : GLOBAL_CALLS;
        return known.has(callee.name) && n.arguments.every((a: N) => plainArgument(a));
      }
      if (n.type !== "CallExpression" || callee.type !== "MemberExpression") return false;
      const obj = unwrap(callee.object);
      const method = memberName(callee);
      if (obj.type !== "Identifier" || !global(obj, obj.name) || !GLOBAL_METHODS.get(obj.name)?.has(method ?? "")) return false;
      if (obj.name === "console") return true;
      if (!n.arguments.every((a: N) => plainArgument(a))) return false;
      // JSON's optional reviver/replacer can run code.
      const callback = n.arguments[1] ? unwrap(n.arguments[1]) : null;
      return obj.name !== "JSON" || !callback || (callback.type === "Literal" && callback.value === null) || global(callback, "undefined");
    };
    const allowedPrimitive = (n: N): boolean => {
      if (globalCall(n)) return true;
      if (n.type !== "CallExpression") return false;
      const callee = unwrap(n.callee);
      const method = memberName(callee);
      if (method === null) return false;
      const b = callOn(n);
      if (b) {
        if (b.kind === "d1" && method === "prepare" && !bindingCall(n, ctx)) return false;
        if (b.kind === "d1" && method === "batch") {
          const list = n.arguments[0] ? unwrap(n.arguments[0]) : null;
          return list?.type === "ArrayExpression" && list.elements.every((e: N | null) => e && isStatement(e));
        }
        return BINDING_METHODS.get(b.kind ?? "")?.has(method) ?? false;
      }
      const obj = unwrap(callee.object);
      const role = roleOf(obj);
      if (role === "message") return method === "ack" || method === "retry";
      if (role === "batch") return method === "ackAll" || method === "retryAll";
      if (STATEMENT_METHODS.has(method) && isStatement(obj)) return true;
      if (MULTIPART_METHODS.has(method) && fromHandle(obj, "r2", MULTIPART)) return true;
      return method === "fetch" && fromHandle(obj, "durable_object", DO_STUB);
    };
    const directArgs = new Map<N, boolean>();
    /** A helper argument cannot contain code or an unclassified call result. Do not guess at a factory's return. */
    const plainArgument = (expr: N, depth = 0): boolean => {
      const e = unwrap(expr);
      if (directArgs.has(e)) return directArgs.get(e)!;
      if (depth > CHAIN_MAX) return false;
      directArgs.set(e, false);
      const plain = plainNow(e, depth);
      directArgs.set(e, plain);
      return plain;
    };
    const plainNow = (e: N, depth: number): boolean => {
      const plain = (v: N) => plainArgument(v, depth + 1);
      if (rewriteOf(e) || changed(e)) return false;
      if (e.type === "SpreadElement") return false;
      if (e.type === "Identifier") {
        const value = valueOf(e);
        return value ? plain(value) : !!resolve(e) || global(e, "undefined");
      }
      if (e.type === "MemberExpression") return plain(e.object) && (!e.computed || plain(e.property));
      if (e.type === "ObjectExpression") return e.properties.every((p: N) => p.type === "Property" && p.kind === "init" && (!p.computed || plain(p.key)) && plain(p.value));
      if (e.type === "ArrayExpression") return e.elements.every((v: N | null) => !v || plain(v));
      if (e.type === "ConditionalExpression") return plain(e.test) && plain(e.consequent) && plain(e.alternate);
      if (e.type === "LogicalExpression") return plain(e.left) && plain(e.right);
      if (e.type === "AwaitExpression") return plain(e.argument);
      if (CALLS.has(e.type)) return within(e, f) && allowedPrimitive(e);
      return ["Literal", "TemplateLiteral", "BinaryExpression", "UnaryExpression"].includes(e.type);
    };
    const externalMemo = new Map<N, boolean>();
    const unseenValue = (expr: N, depth = 0): boolean => {
      const e = unwrap(expr);
      if (externalMemo.has(e)) return externalMemo.get(e)!;
      if (depth > CHAIN_MAX) return true;
      externalMemo.set(e, true);
      const unseen = unseenValueNow(e, depth);
      externalMemo.set(e, unseen);
      return unseen;
    };
    const unseenValueNow = (e: N, depth: number): boolean => {
      if (rewriteOf(e) || changed(e)) return true;
      if (within(e, f) && e.type !== "Identifier") return false; // Visited in its own right.
      if (e.type === "Identifier") {
        const init = valueOf(e);
        return redeclared.has(e) || (!!init && unseenValue(init, depth + 1));
      }
      if (["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration", "ClassDeclaration"].includes(e.type)) return false;
      return nodesWithin(ctx, e).some((n) => {
        if (CALLS.has(n.type) || n.type === "Property" && (n.kind !== "init" || keyName(n.key, n.computed) === "then")) return true;
        return n.type === "Identifier" && !namesOnly(ctx, n) && unseenValue(n, depth + 1);
      });
    };
    const allowed = (n: N, t: Target | null): boolean => {
      if (n.type !== "CallExpression" && n.type !== "NewExpression") return false;
      if (n.arguments.some((a: N) => a.type === "SpreadElement")) return false;
      if (allowedPrimitive(n)) return true;
      if (t && !t.unconfirmed && unwrap(n.callee).type === "Identifier" && directFunction(t.fn, ctx)) return n.arguments.every((a: N) => plainArgument(a));
      if (!messageIterator(n) || n.arguments.length !== 1) return false;
      const method = memberName(unwrap(n.callee));
      const cb: N = unwrap(n.arguments[0]);
      const inline = isFunction(cb);
      const targetFn = inline ? cb : (cb as N).type === "Identifier" ? fnRef(cb as N) : null;
      if (!targetFn || targetFn.generator) return false;
      if (method === "forEach" && targetFn.async) return false;
      return inline || directFunction(targetFn, ctx);
    };
    const effect = (n: N): SideEffect | undefined => {
      if (n.type !== "CallExpression") return undefined;
      const callee = unwrap(n.callee);
      if (isGlobalFetch(n, ctx)) return platformFetch(n) ? "external_fetch" : undefined;
      const b = callOn(n, false);
      if (b?.kind === "kv" && (b.method === "put" || b.method === "delete")) return "kv_write";
      if (b?.kind === "r2" && R2_WRITE.has(b.method)) return "r2_write";
      if (b?.kind === "queue_producer" && SEND.has(b.method)) return "queue_send";
      if (b?.kind === "durable_object" && DO_STUB.has(b.method)) return "do_call";
      if (b?.kind === "d1" && b.method === "exec") return "d1_write";
      if (effectOf.has(n) && (b || (STATEMENT_METHODS.has(memberName(callee) ?? "") && isStatement(callee.object)))) return effectOf.get(n);
      return undefined;
    };
    const isAck = (n: N) => {
      const callee = unwrap(n.callee);
      return memberName(callee) === "ack" && roleOf(callee.object) === "message";
    };
    const isRetry = (n: N) => {
      const callee = unwrap(n.callee);
      return memberName(callee) === "retry" && roleOf(callee.object) === "message";
    };
    const ackOrigin = (expr: N): AckOrigin | null => {
      let e = unwrap(expr);
      const seen = new Set<N>();
      while (e.type === "Identifier" && !seen.has(e)) {
        seen.add(e);
        if (changed(e) || rewriteOf(e)) return null;
        const b = resolve(e);
        if (!b?.fixed) return null;
        if (b.from && b.simple && !b.loop) {
          e = unwrap(b.from);
          continue;
        }
        if (b.from === null && b.simple && isFunction(b.scope)) {
          if (b.scope === f) {
            const index = (f.params as N[]).findIndex((p) => p.type === "Identifier" && p.name === e.name);
            return index >= 0 ? { kind: "param", index } : null;
          }
          const decl = declarationOf(e, ctx);
          return decl ? { kind: "decl", decl } : null;
        }
        if (b.loop && b.simple) {
          const decl = declarationOf(e, ctx);
          return decl ? { kind: "decl", decl } : null;
        }
        return null;
      }
      return null;
    };
    const knownIteration = (n: N) => {
      const list = unwrap(n.right);
      return !n.await && (list.type === "ArrayExpression" || roleOf(list) === "messages");
    };
    const fnAlwaysThrows = (t: Target, depth: number): boolean => {
      if (depth > 8 || t.unconfirmed || t.fn.generator || throwsActive.has(t.fn)) return false;
      if (!nodesWithin(ctx, t.fn).some((n) => n.type === "ThrowStatement" || n.type === "CallExpression")) return false;
      const cache = !within(t.fn, root) ? throwsMemo : localThrowsMemo;
      const k = keyOf(t);
      if (cache.has(k)) return cache.get(k)!;
      throwsActive.add(t.fn);
      let throws = false;
      try {
        const calleeCaptured = !within(t.fn, root) ? undefined : within(t.fn, f) ? resolve : captured;
        const cs = scopeOf(t.fn, t.given, t.givenValues, t.paramValues, calleeCaptured, depth);
        throws = t.fn.body.type === "BlockStatement" ? cs.stmtAlwaysThrows(t.fn.body) : cs.exprAlwaysThrows(t.fn.body);
      } finally {
        throwsActive.delete(t.fn);
      }
      cache.set(k, throws);
      return throws;
    };
    const unwrapKeepingChain = (n: N): N => {
      let x = n;
      while (x.type === "ParenthesizedExpression" || x.type === "TSAsExpression" || x.type === "TSSatisfiesExpression" || x.type === "TSNonNullExpression" || x.type === "TSTypeAssertion") {
        x = x.expression;
      }
      return x;
    };
    const unwrapTsOnly = (n: N): N => {
      let x = n;
      while (x.type === "TSAsExpression" || x.type === "TSSatisfiesExpression" || x.type === "TSNonNullExpression" || x.type === "TSTypeAssertion") {
        x = x.expression;
      }
      return x;
    };
    const nonNullTypes = new Set([
      "ObjectExpression", "ArrayExpression", "FunctionExpression", "ArrowFunctionExpression",
      "TemplateLiteral", "NewExpression", "ClassExpression",
    ]);
    const isStaticNonNullish = (expr: N, depth = 0): boolean => {
      if (depth > MAX_STATIC_DEPTH) return false;
      const e = unwrap(expr);
      if (nonNullTypes.has(e.type)) return true;
      const sv = staticValueOf(e, 0, e.type === "Identifier" ? e : undefined);
      if (sv && (sv.kind === "obj" || (sv.value !== null && sv.value !== undefined))) return true;
      const info = fnRefInfo(e);
      if (info && !info.unconfirmed) return true;
      if (e.type === "Identifier" && !rewriteOf(e) && !changed(e)) {
        const b = resolve(e);
        if (b?.fixed && b.simple && b.from) return isStaticNonNullish(b.from, depth + 1);
      }
      return false;
    };
    const isStaticNullish = (expr: N, depth = 0): boolean => {
      if (depth > MAX_STATIC_DEPTH) return false;
      const raw = unwrapKeepingChain(expr);
      if (raw.type === "ChainExpression" && chainAlwaysShortCircuits(raw.expression, depth + 1)) return true;
      const e = unwrap(raw);
      const sv = staticValueOf(e, 0, e.type === "Identifier" ? e : undefined);
      return Boolean(sv && sv.kind === "prim" && (sv.value === null || sv.value === undefined));
    };
    const chainAlwaysShortCircuits = (node: N, depth = 0): boolean => {
      if (depth > MAX_STATIC_DEPTH) return false;
      const e = unwrapTsOnly(node);
      if (e.type === "MemberExpression") {
        return chainAlwaysShortCircuits(e.object, depth + 1) || (Boolean(e.optional) && isStaticNullish(e.object, depth + 1));
      }
      if (e.type === "CallExpression") {
        return chainAlwaysShortCircuits(e.callee, depth + 1) || (Boolean(e.optional) && isStaticNullish(e.callee, depth + 1));
      }
      return false;
    };
    const exprAlwaysRejects = (expr: N, depth = 0): boolean => {
      if (depth > MAX_STATIC_DEPTH) return false;
      const raw = unwrapKeepingChain(expr);
      if (raw.type === "ChainExpression") {
        const chainRes = evalChainThrows(raw.expression, depth + 1);
        if (chainRes.throws) return true;
        if (chainRes.mayShortCircuit) return false;
        return exprAlwaysRejects(raw.expression, depth + 1);
      }
      const arg = unwrap(raw);
      if (arg.type === "CallExpression") {
        if (arg.optional && !isStaticNonNullish(arg.callee)) return false;
        const t = targetOf(arg);
        if (t && !t.unconfirmed && !t.fn.generator && t.fn.async && fnAlwaysThrows(t, throwDepth + 1)) return true;
        const c = unwrap(arg.callee);
        if (isFunction(c) && !c.generator && c.async && fnAlwaysThrows(withArgs(c, arg.arguments, false, true, false), throwDepth + 1)) return true;
        if (c.type === "MemberExpression" && memberName(c) === "reject" && unwrap(c.object).type === "Identifier" && global(unwrap(c.object), "Promise")) {
          return true;
        }
      }
      if (arg.type === "Identifier" && !rewriteOf(arg) && !changed(arg)) {
        const b = resolve(arg);
        if (b?.fixed && b.simple && b.from && !b.loop && !(b.scope === f && b.from.start > arg.start)) {
          return exprAlwaysRejects(b.from, depth + 1);
        }
      }
      return false;
    };
    const exprThrowsMemo = new Map<N, boolean>();
    const evalChainThrows = (node: N, depth: number): { throws: boolean; mayShortCircuit: boolean } => {
      if (depth > MAX_STATIC_DEPTH) return { throws: false, mayShortCircuit: false };
      const e = unwrapTsOnly(node);
      if (e.type === "MemberExpression") {
        const base = evalChainThrows(e.object, depth + 1);
        if (base.throws) return { throws: true, mayShortCircuit: false };
        const mayShort = base.mayShortCircuit || (Boolean(e.optional) && !isStaticNonNullish(e.object));
        if (mayShort) return { throws: false, mayShortCircuit: true };
        return { throws: Boolean(e.computed && exprAlwaysThrows(e.property, depth + 1)), mayShortCircuit: false };
      }
      if (e.type === "CallExpression") {
        const base = evalChainThrows(e.callee, depth + 1);
        if (base.throws) return { throws: true, mayShortCircuit: false };
        const mayShort = base.mayShortCircuit || (Boolean(e.optional) && !isStaticNonNullish(e.callee));
        if (mayShort) return { throws: false, mayShortCircuit: true };
        if ((e.arguments as N[]).some((a) => exprAlwaysThrows(a.type === "SpreadElement" ? a.argument : a, depth + 1))) {
          return { throws: true, mayShortCircuit: false };
        }
        const t = targetOf(e);
        return { throws: Boolean(t && !t.unconfirmed && !t.fn.generator && !t.fn.async && fnAlwaysThrows(t, throwDepth + 1)), mayShortCircuit: false };
      }
      return { throws: exprAlwaysThrows(e, depth + 1), mayShortCircuit: false };
    };
    const exprAlwaysThrows = (expr: N | null | undefined, depth = 0): boolean => {
      if (!expr || depth > MAX_STATIC_DEPTH) return false;
      const raw = unwrapKeepingChain(expr);
      if (depth === 0 && exprThrowsMemo.has(raw)) return exprThrowsMemo.get(raw)!;
      const compute = (): boolean => {
        if (raw.type === "ChainExpression") return evalChainThrows(raw.expression, depth + 1).throws;
        const e = unwrap(raw);
        if (e.type === "CallExpression") {
          if (exprAlwaysThrows(e.callee, depth + 1)) return true;
          if (e.optional && !isStaticNonNullish(e.callee)) return false;
          if ((e.arguments as N[]).some((a) => exprAlwaysThrows(a.type === "SpreadElement" ? a.argument : a, depth + 1))) return true;
          const t = targetOf(e);
          if (t) return !t.unconfirmed && !t.fn.generator && !t.fn.async && fnAlwaysThrows(t, throwDepth + 1);
          const callee = unwrap(e.callee);
          return isFunction(callee) && !callee.generator && !callee.async && fnAlwaysThrows(withArgs(callee, e.arguments, false, true, false), throwDepth + 1);
        }
        if (e.type === "AwaitExpression") {
          return exprAlwaysThrows(e.argument, depth + 1) || exprAlwaysRejects(e.argument, depth + 1);
        }
        if (e.type === "NewExpression") {
          return exprAlwaysThrows(e.callee, depth + 1) || (e.arguments as N[]).some((a) => exprAlwaysThrows(a.type === "SpreadElement" ? a.argument : a, depth + 1));
        }
        if (e.type === "MemberExpression") {
          if (exprAlwaysThrows(e.object, depth + 1)) return true;
          if (e.optional && !isStaticNonNullish(e.object)) return false;
          return Boolean(e.computed && exprAlwaysThrows(e.property, depth + 1));
        }
        if (e.type === "UnaryExpression") return exprAlwaysThrows(e.argument, depth + 1);
        if (e.type === "BinaryExpression") return exprAlwaysThrows(e.left, depth + 1) || exprAlwaysThrows(e.right, depth + 1);
        if (e.type === "LogicalExpression") {
          if (exprAlwaysThrows(e.left, depth + 1)) return true;
          if (e.operator === "&&" && staticTruthiness(e.left) === true) return exprAlwaysThrows(e.right, depth + 1);
          if (e.operator === "||" && staticTruthiness(e.left) === false) return exprAlwaysThrows(e.right, depth + 1);
          if (e.operator === "??") {
            const lv = staticValueOf(e.left);
            if (lv?.kind === "prim" && (lv.value === null || lv.value === undefined)) return exprAlwaysThrows(e.right, depth + 1);
          }
          return false;
        }
        if (e.type === "ConditionalExpression") {
          if (exprAlwaysThrows(e.test, depth + 1)) return true;
          const t = staticTruthiness(e.test);
          if (t === true) return exprAlwaysThrows(e.consequent, depth + 1);
          if (t === false) return exprAlwaysThrows(e.alternate, depth + 1);
          return exprAlwaysThrows(e.consequent, depth + 1) && exprAlwaysThrows(e.alternate, depth + 1);
        }
        if (e.type === "SequenceExpression") return (e.expressions as N[]).some((x) => exprAlwaysThrows(x, depth + 1));
        if (e.type === "AssignmentExpression") {
          return exprAlwaysThrows(e.left, depth + 1) || (!["&&=", "||=", "??="].includes(e.operator) && exprAlwaysThrows(e.right, depth + 1));
        }
        if (e.type === "ArrayExpression") {
          return (e.elements as (N | null)[]).some((el) => el && exprAlwaysThrows(el.type === "SpreadElement" ? el.argument : el, depth + 1));
        }
        if (e.type === "ObjectExpression") {
          return (e.properties as N[]).some((p) => {
            if (p.type === "SpreadElement") return exprAlwaysThrows(p.argument, depth + 1);
            return (p.computed && exprAlwaysThrows(p.key, depth + 1)) || (p.kind === "init" && exprAlwaysThrows(p.value, depth + 1));
          });
        }
        if (e.type === "TemplateLiteral") return (e.expressions as N[]).some((x) => exprAlwaysThrows(x, depth + 1));
        return false;
      };
      const out = compute();
      if (depth === 0) exprThrowsMemo.set(raw, out);
      return out;
    };
    type StmtFlow = {
      canFallThrough: boolean;
      alwaysThrows: boolean;
      canReturn: boolean;
      canBreak: boolean;
      canContinue: boolean;
      breakLabels: ReadonlySet<string>;
      continueLabels: ReadonlySet<string>;
    };
    const EMPTY_LABELS: ReadonlySet<string> = new Set();
    const NO_FLOW: StmtFlow = {
      canFallThrough: true,
      alwaysThrows: false,
      canReturn: false,
      canBreak: false,
      canContinue: false,
      breakLabels: EMPTY_LABELS,
      continueLabels: EMPTY_LABELS,
    };
    const ALWAYS_THROWS_FLOW: StmtFlow = {
      canFallThrough: false,
      alwaysThrows: true,
      canReturn: false,
      canBreak: false,
      canContinue: false,
      breakLabels: EMPTY_LABELS,
      continueLabels: EMPTY_LABELS,
    };
    const unionLabels = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => {
      if (a.size === 0) return b;
      if (b.size === 0) return a;
      const out = new Set(a);
      for (const l of b) out.add(l);
      return out;
    };
    const withoutLabel = (s: ReadonlySet<string>, name: string): ReadonlySet<string> => {
      if (!s.has(name)) return s;
      const out = new Set(s);
      out.delete(name);
      return out;
    };
    const withoutLabels = (s: ReadonlySet<string>, drop: ReadonlySet<string>): ReadonlySet<string> => {
      if (s.size === 0 || drop.size === 0) return s;
      let out: Set<string> | null = null;
      for (const l of s) {
        if (drop.has(l)) (out ??= new Set(s)).delete(l);
      }
      return out ?? s;
    };
    const isDeclaredSafeIdent = (e: N): boolean => {
      if (e.name === "undefined" && declarationOf(e, ctx) === undefined) return true;
      const decl = declarationOf(e, ctx);
      if (!decl) return false;
      if (decl.site.type === "FunctionDeclaration") return true;
      if (
        decl.scope.type === "FunctionDeclaration" ||
        decl.scope.type === "FunctionExpression" ||
        decl.scope.type === "ArrowFunctionExpression"
      ) {
        return decl.site.end < e.start && !within(e, decl.site);
      }
      if (decl.site.type === "VariableDeclarator") {
        const declStmt = ctx.parent.get(decl.site);
        if (declStmt?.type !== "VariableDeclaration") return false;
        if (declStmt.kind === "var") return true;
        const parent = ctx.parent.get(declStmt);
        if ((parent?.type === "ForOfStatement" || parent?.type === "ForInStatement") &&
            parent.left === declStmt && within(e, parent.body)) return true;
        if ((declStmt.kind === "const" || declStmt.kind === "let") && decl.site.end < e.start && !within(e, decl.site)) {
          return (
            parent === decl.scope &&
            (decl.scope.type === "Program" ||
              (decl.scope.type === "BlockStatement" && ctx.fnOf.get(e)?.node === ctx.fnOf.get(decl.site)?.node)) &&
            within(e, decl.scope)
          );
        }
      }
      return false;
    };
    const exprMayThrow = (expr: N | null | undefined, depth = 0): boolean => {
      if (!expr) return false;
      if (depth > MAX_STATIC_DEPTH) return true;
      const e = unwrap(expr);
      if (e.type === "Literal" || e.type === "FunctionExpression" || e.type === "ArrowFunctionExpression") return false;
      if (e.type === "TemplateLiteral") return (e.expressions as N[]).length > 0;
      if (e.type === "Identifier") return !isDeclaredSafeIdent(e);
      if (e.type === "ArrayExpression") {
        return (e.elements as (N | null)[]).some((el) => el !== null && (el.type === "SpreadElement" || exprMayThrow(el, depth + 1)));
      }
      if (e.type === "ObjectExpression") {
        return (e.properties as N[]).some((p) => p.type !== "Property" || p.computed || p.kind !== "init" || exprMayThrow(p.value, depth + 1));
      }
      if (e.type === "SequenceExpression") return (e.expressions as N[]).some((x) => exprMayThrow(x, depth + 1));
      if (e.type === "UnaryExpression" && (e.operator === "!" || e.operator === "void" || e.operator === "typeof")) {
        return exprMayThrow(e.argument, depth + 1);
      }
      if (e.type === "BinaryExpression" && (e.operator === "===" || e.operator === "!==")) {
        return exprMayThrow(e.left, depth + 1) || exprMayThrow(e.right, depth + 1);
      }
      if (e.type === "LogicalExpression") {
        if (exprMayThrow(e.left, depth + 1)) return true;
        if (e.operator === "&&" && staticTruthiness(e.left) === false) return false;
        if (e.operator === "||" && staticTruthiness(e.left) === true) return false;
        if (e.operator === "??") {
          const lv = staticValueOf(e.left);
          if (lv && (lv.kind === "obj" || (lv.value !== null && lv.value !== undefined))) return false;
        }
        return exprMayThrow(e.right, depth + 1);
      }
      if (e.type === "ConditionalExpression") {
        if (exprMayThrow(e.test, depth + 1)) return true;
        const t = staticTruthiness(e.test);
        if (t === true) return exprMayThrow(e.consequent, depth + 1);
        if (t === false) return exprMayThrow(e.alternate, depth + 1);
        return exprMayThrow(e.consequent, depth + 1) || exprMayThrow(e.alternate, depth + 1);
      }
      return true;
    };
    const stmtMayThrow = (stmt: N | null | undefined, depth = 0): boolean => {
      if (!stmt) return false;
      if (depth > 1000) return true;
      if (
        stmt.type === "EmptyStatement" ||
        stmt.type === "DebuggerStatement" ||
        stmt.type === "FunctionDeclaration" ||
        stmt.type === "TSTypeAliasDeclaration" ||
        stmt.type === "TSInterfaceDeclaration" ||
        stmt.type === "BreakStatement" ||
        stmt.type === "ContinueStatement"
      ) {
        return false;
      }
      if (stmt.type === "ReturnStatement") return Boolean(stmt.argument && exprMayThrow(stmt.argument));
      if (stmt.type === "ExpressionStatement") return exprMayThrow(stmt.expression);
      if (stmt.type === "VariableDeclaration") {
        const disposable = stmt.kind === "using" || stmt.kind === "await using";
        return (stmt.declarations as N[]).some((d) =>
          d.id?.type !== "Identifier" || Boolean(d.init && (exprMayThrow(d.init) || (disposable && !isStaticNullish(d.init)))),
        );
      }
      if (stmt.type === "BlockStatement") {
        for (const s of stmt.body as N[]) {
          if (stmtMayThrow(s, depth + 1)) return true;
          if (alwaysExits(s)) return false;
        }
        return false;
      }
      if (stmt.type === "LabeledStatement") return stmtMayThrow(stmt.body, depth + 1);
      if (stmt.type === "IfStatement") {
        if (exprMayThrow(stmt.test)) return true;
        const t = staticTruthiness(stmt.test);
        if (t === true) return stmtMayThrow(stmt.consequent, depth + 1);
        if (t === false) return Boolean(stmt.alternate && stmtMayThrow(stmt.alternate, depth + 1));
        return stmtMayThrow(stmt.consequent, depth + 1) || Boolean(stmt.alternate && stmtMayThrow(stmt.alternate, depth + 1));
      }
      if (stmt.type === "WhileStatement") {
        if (exprMayThrow(stmt.test)) return true;
        if (staticTruthiness(stmt.test) === false) return false;
        return stmtMayThrow(stmt.body, depth + 1);
      }
      if (stmt.type === "DoWhileStatement") return stmtMayThrow(stmt.body, depth + 1) || exprMayThrow(stmt.test);
      if (stmt.type === "ForStatement") {
        if (stmt.init && (stmt.init.type === "VariableDeclaration" ? stmtMayThrow(stmt.init, depth + 1) : exprMayThrow(stmt.init))) return true;
        if (stmt.test && exprMayThrow(stmt.test)) return true;
        if (stmt.test && staticTruthiness(stmt.test) === false) return false;
        return stmtMayThrow(stmt.body, depth + 1) || Boolean(stmt.update && exprMayThrow(stmt.update));
      }
      if (stmt.type === "ForOfStatement") {
        if (stmt.await || exprMayThrow(stmt.right)) return true;
        const right = unwrap(stmt.right);
        const emptyLit = (right.type === "ArrayExpression" && right.elements.length === 0) || (right.type === "Literal" && right.value === "");
        return emptyLit ? false : true;
      }
      if (stmt.type === "TryStatement") {
        if (stmt.finalizer && stmtMayThrow(stmt.finalizer, depth + 1)) return true;
        if (!stmtMayThrow(stmt.block, depth + 1)) return false;
        return !(
          stmt.handler &&
          (!stmt.handler.param || stmt.handler.param.type === "Identifier") &&
          !stmtMayThrow(stmt.handler.body, depth + 1)
        );
      }
      return true;
    };
    const stmtFlowMemo = new Map<N, StmtFlow>();
    const stmtFlow = (stmt: N | null | undefined, depth = 0): StmtFlow => {
      if (!stmt || depth > 1000) return NO_FLOW;
      const cached = stmtFlowMemo.get(stmt);
      if (cached) return cached;
      const compute = (): StmtFlow => {
        if (stmt.type === "FunctionDeclaration" || stmt.type === "FunctionExpression" || stmt.type === "ArrowFunctionExpression") return NO_FLOW;
        if (stmt.type === "ThrowStatement") return ALWAYS_THROWS_FLOW;
        if (stmt.type === "ReturnStatement") {
          return stmt.argument && exprAlwaysThrows(stmt.argument)
            ? ALWAYS_THROWS_FLOW
            : { canFallThrough: false, alwaysThrows: false, canReturn: true, canBreak: false, canContinue: false, breakLabels: EMPTY_LABELS, continueLabels: EMPTY_LABELS };
        }
        if (stmt.type === "BreakStatement") {
          return stmt.label
            ? { canFallThrough: false, alwaysThrows: false, canReturn: false, canBreak: false, canContinue: false, breakLabels: new Set([stmt.label.name]), continueLabels: EMPTY_LABELS }
            : { canFallThrough: false, alwaysThrows: false, canReturn: false, canBreak: true, canContinue: false, breakLabels: EMPTY_LABELS, continueLabels: EMPTY_LABELS };
        }
        if (stmt.type === "ContinueStatement") {
          return stmt.label
            ? { canFallThrough: false, alwaysThrows: false, canReturn: false, canBreak: false, canContinue: false, breakLabels: EMPTY_LABELS, continueLabels: new Set([stmt.label.name]) }
            : { canFallThrough: false, alwaysThrows: false, canReturn: false, canBreak: false, canContinue: true, breakLabels: EMPTY_LABELS, continueLabels: EMPTY_LABELS };
        }
        if (stmt.type === "ExpressionStatement") return exprAlwaysThrows(stmt.expression) ? ALWAYS_THROWS_FLOW : NO_FLOW;
        if (stmt.type === "VariableDeclaration") {
          return (stmt.declarations as N[]).some((d) => Boolean(d.init && exprAlwaysThrows(d.init))) ? ALWAYS_THROWS_FLOW : NO_FLOW;
        }
        if (stmt.type === "BlockStatement") {
          let canReturn = false;
          let canBreak = false;
          let canContinue = false;
          let breakLabels: ReadonlySet<string> = EMPTY_LABELS;
          let continueLabels: ReadonlySet<string> = EMPTY_LABELS;
          for (const s of stmt.body as N[]) {
            const r = stmtFlow(s, depth + 1);
            canReturn ||= r.canReturn;
            canBreak ||= r.canBreak;
            canContinue ||= r.canContinue;
            breakLabels = unionLabels(breakLabels, r.breakLabels);
            continueLabels = unionLabels(continueLabels, r.continueLabels);
            if (!r.canFallThrough) {
              return {
                canFallThrough: false,
                alwaysThrows: r.alwaysThrows && !canReturn && !canBreak && !canContinue && breakLabels.size === 0 && continueLabels.size === 0,
                canReturn,
                canBreak,
                canContinue,
                breakLabels,
                continueLabels,
              };
            }
          }
          return { canFallThrough: true, alwaysThrows: false, canReturn, canBreak, canContinue, breakLabels, continueLabels };
        }
        if (stmt.type === "LabeledStatement") {
          const inner = stmtFlow(stmt.body, depth + 1);
          const name = stmt.label?.name;
          if (!name) return inner;
          const breaksHere = inner.breakLabels.has(name);
          const continuesHere = inner.continueLabels.has(name);
          if (!breaksHere && !continuesHere) return inner;
          return {
            canFallThrough: inner.canFallThrough || breaksHere,
            alwaysThrows: !breaksHere && !continuesHere && inner.alwaysThrows,
            canReturn: inner.canReturn,
            canBreak: inner.canBreak,
            canContinue: inner.canContinue,
            breakLabels: withoutLabel(inner.breakLabels, name),
            continueLabels: withoutLabel(inner.continueLabels, name),
          };
        }
        if (stmt.type === "IfStatement") {
          if (exprAlwaysThrows(stmt.test)) return ALWAYS_THROWS_FLOW;
          const t = staticTruthiness(stmt.test);
          if (t === true) return stmtFlow(stmt.consequent, depth + 1);
          if (t === false) return stmt.alternate ? stmtFlow(stmt.alternate, depth + 1) : NO_FLOW;
          const a = stmtFlow(stmt.consequent, depth + 1);
          const b = stmt.alternate ? stmtFlow(stmt.alternate, depth + 1) : NO_FLOW;
          return {
            canFallThrough: a.canFallThrough || b.canFallThrough,
            alwaysThrows: a.alwaysThrows && b.alwaysThrows,
            canReturn: a.canReturn || b.canReturn,
            canBreak: a.canBreak || b.canBreak,
            canContinue: a.canContinue || b.canContinue,
            breakLabels: unionLabels(a.breakLabels, b.breakLabels),
            continueLabels: unionLabels(a.continueLabels, b.continueLabels),
          };
        }
        if (stmt.type === "TryStatement") {
          const fin = stmt.finalizer ? stmtFlow(stmt.finalizer, depth + 1) : null;
          if (fin && !fin.canFallThrough) return fin;
          const blk = stmtFlow(stmt.block, depth + 1);
          const hnd = stmt.handler && stmtMayThrow(stmt.block) ? stmtFlow(stmt.handler.body, depth + 1) : null;
          const finEscapes = Boolean(
            fin && (fin.canReturn || fin.canBreak || fin.canContinue || fin.breakLabels.size > 0 || fin.continueLabels.size > 0),
          );
          return {
            canFallThrough: blk.canFallThrough || Boolean(hnd?.canFallThrough),
            alwaysThrows: !finEscapes && blk.alwaysThrows && (!hnd || hnd.alwaysThrows),
            canReturn: blk.canReturn || Boolean(hnd?.canReturn) || Boolean(fin?.canReturn),
            canBreak: blk.canBreak || Boolean(hnd?.canBreak) || Boolean(fin?.canBreak),
            canContinue: blk.canContinue || Boolean(hnd?.canContinue) || Boolean(fin?.canContinue),
            breakLabels: unionLabels(unionLabels(blk.breakLabels, hnd?.breakLabels ?? EMPTY_LABELS), fin?.breakLabels ?? EMPTY_LABELS),
            continueLabels: unionLabels(unionLabels(blk.continueLabels, hnd?.continueLabels ?? EMPTY_LABELS), fin?.continueLabels ?? EMPTY_LABELS),
          };
        }
        if (stmt.type === "WhileStatement") {
          if (exprAlwaysThrows(stmt.test)) return ALWAYS_THROWS_FLOW;
          const t = staticTruthiness(stmt.test);
          if (t === false) return NO_FLOW;
          const body = stmtFlow(stmt.body, depth + 1);
          return {
            canFallThrough: t !== true || body.canBreak,
            alwaysThrows: t === true && body.alwaysThrows,
            canReturn: body.canReturn,
            canBreak: false,
            canContinue: false,
            breakLabels: body.breakLabels,
            continueLabels: body.continueLabels,
          };
        }
        if (stmt.type === "DoWhileStatement") {
          const body = stmtFlow(stmt.body, depth + 1);
          const ownLabels = new Set<string>();
          for (let p = ctx.parent.get(stmt); p?.type === "LabeledStatement"; p = ctx.parent.get(p)) {
            if (p.label?.name) ownLabels.add(p.label.name);
          }
          const continuesHere = body.canContinue || [...body.continueLabels].some((l) => ownLabels.has(l));
          const reachesTest = body.canFallThrough || continuesHere;
          const testThrows =
            !body.canBreak &&
            !body.canReturn &&
            body.breakLabels.size === 0 &&
            [...body.continueLabels].every((l) => ownLabels.has(l)) &&
            exprAlwaysThrows(stmt.test);
          return {
            canFallThrough: body.canBreak || (reachesTest && !exprAlwaysThrows(stmt.test) && staticTruthiness(stmt.test) !== true),
            alwaysThrows: body.alwaysThrows || testThrows,
            canReturn: body.canReturn,
            canBreak: false,
            canContinue: false,
            breakLabels: body.breakLabels,
            continueLabels: withoutLabels(body.continueLabels, ownLabels),
          };
        }
        if (stmt.type === "ForStatement") {
          if (stmt.init && (stmt.init.type === "VariableDeclaration" ? stmtFlow(stmt.init, depth + 1).alwaysThrows : exprAlwaysThrows(stmt.init))) {
            return ALWAYS_THROWS_FLOW;
          }
          if (stmt.test && exprAlwaysThrows(stmt.test)) return ALWAYS_THROWS_FLOW;
          const t = stmt.test ? staticTruthiness(stmt.test) : true;
          if (stmt.test && t === false) return NO_FLOW;
          const body = stmtFlow(stmt.body, depth + 1);
          const infinite = !stmt.test || t === true;
          return {
            canFallThrough: !infinite || body.canBreak,
            alwaysThrows: infinite && body.alwaysThrows,
            canReturn: body.canReturn,
            canBreak: false,
            canContinue: false,
            breakLabels: body.breakLabels,
            continueLabels: body.continueLabels,
          };
        }
        if (stmt.type === "ForOfStatement" || stmt.type === "ForInStatement") {
          if (exprAlwaysThrows(stmt.right)) return ALWAYS_THROWS_FLOW;
          if (stmt.type === "ForOfStatement" && isEmptyIterable(stmt.right)) return NO_FLOW;
          const body = stmtFlow(stmt.body, depth + 1);
          return {
            canFallThrough: true,
            alwaysThrows: false,
            canReturn: body.canReturn,
            canBreak: false,
            canContinue: false,
            breakLabels: body.breakLabels,
            continueLabels: body.continueLabels,
          };
        }
        if (stmt.type === "SwitchStatement") {
          if (switchReachability(stmt).alwaysThrows) return ALWAYS_THROWS_FLOW;
          let canReturn = false;
          let canContinue = false;
          let breakLabels: ReadonlySet<string> = EMPTY_LABELS;
          let continueLabels: ReadonlySet<string> = EMPTY_LABELS;
          for (const c of stmt.cases as N[]) {
            for (const s of c.consequent as N[]) {
              const r = stmtFlow(s, depth + 1);
              canReturn ||= r.canReturn;
              canContinue ||= r.canContinue;
              breakLabels = unionLabels(breakLabels, r.breakLabels);
              continueLabels = unionLabels(continueLabels, r.continueLabels);
              if (!r.canFallThrough) break;
            }
          }
          return { canFallThrough: true, alwaysThrows: false, canReturn, canBreak: false, canContinue, breakLabels, continueLabels };
        }
        return NO_FLOW;
      };
      const res = compute();
      stmtFlowMemo.set(stmt, res);
      return res;
    };
    const stmtAlwaysThrows = (stmt: N | null | undefined) => stmtFlow(stmt).alwaysThrows;
    const alwaysExits = (stmt: N | null | undefined): boolean => !stmtFlow(stmt).canFallThrough;
    const switchReachability = (sw: N): { alwaysThrows: true; tested: number } | { alwaysThrows: false; tested: number; canEnter: boolean[]; canSkipAll: boolean } => {
      if (exprAlwaysThrows(sw.discriminant)) return { alwaysThrows: true, tested: 0 };
      const cases = sw.cases as N[];
      const disc = staticValueOf(sw.discriminant);
      const canEnter = new Array<boolean>(cases.length).fill(false);
      let defIdx = -1;
      let matched = false;
      let matchAborted = false;
      let canEnterEarlier = false;
      let tested = 0;
      for (let i = 0; i < cases.length; i++) {
        const c = cases[i]!;
        if (c.test === null) {
          defIdx = i;
          continue;
        }
        tested = i + 1;
        if (exprAlwaysThrows(c.test)) {
          if (!canEnterEarlier) return { alwaysThrows: true, tested };
          matchAborted = true;
          break;
        }
        if (disc?.kind === "prim") {
          const tv = staticValueOf(c.test);
          if (tv?.kind === "prim") {
            if (tv.value === disc.value) {
              canEnter[i] = true;
              matched = true;
              canEnterEarlier = true;
              break;
            }
          } else {
            canEnter[i] = true;
            canEnterEarlier = true;
          }
        } else {
          canEnter[i] = true;
          canEnterEarlier = true;
        }
      }
      if (!matched && !matchAborted && defIdx >= 0) canEnter[defIdx] = true;
      return { alwaysThrows: false, tested, canEnter, canSkipAll: !matched && !matchAborted && defIdx < 0 };
    };
    const switchCaseReachable = (sw: N, targetCase: N): boolean => {
      const reach = switchReachability(sw);
      if (reach.alwaysThrows) return false;
      const cases = sw.cases as N[];
      const targetIdx = cases.indexOf(targetCase);
      if (targetIdx < 0) return true;
      let flowing = false;
      for (let i = 0; i < cases.length; i++) {
        if (reach.canEnter[i]) flowing = true;
        if (i === targetIdx) return flowing;
        if (flowing && (cases[i]!.consequent as N[]).some((s) => alwaysExits(s))) flowing = false;
      }
      return false;
    };
    const isEmptyIterable = (expr: N, depth = 0): boolean => {
      if (depth > MAX_STATIC_DEPTH) return false;
      const e = unwrap(expr);
      if (e.type === "ArrayExpression") {
        return e.elements.every((el: N | null) => el?.type === "SpreadElement" && isEmptyIterable(el.argument, depth + 1));
      }
      const sv = staticValueOf(e, depth);
      if (sv?.kind === "prim" && sv.value === "") return true;
      if (e.type === "NewExpression") {
        const callee = unwrap(e.callee);
        if (callee.type === "Identifier") {
          if (global(callee, "Set") || global(callee, "Map")) {
            return e.arguments.length === 0 || (e.arguments.length === 1 && e.arguments[0]!.type !== "SpreadElement" && isEmptyIterable(e.arguments[0]!, depth + 1));
          }
          if (global(callee, "Array")) {
            if (e.arguments.length === 0) return true;
            if (e.arguments.length === 1 && e.arguments[0]!.type !== "SpreadElement") {
              const av = staticValueOf(e.arguments[0]!, depth + 1);
              return av?.kind === "prim" && av.value === 0;
            }
          }
        }
      }
      if (e.type === "Identifier" && !rewriteOf(e) && !changed(e) && !redeclared.has(e)) {
        const decl = declarationOf(e, ctx);
        if (!decl) return false;
        const varDecl = decl.site.type === "VariableDeclarator" ? ctx.parent.get(decl.site) : null;
        if (varDecl && ctx.parent.get(varDecl)?.type === "ExportNamedDeclaration") return false;
        const local = resolve(e);
        if (local && (!local.fixed || !local.simple || local.loop)) return false;
        const rawInit = local ? local.from : decl.scope === program ? (topConsts.get(e.name) ?? null) : null;
        if (!rawInit || !isEmptyIterable(rawInit, depth + 1)) return false;
        const refs = (idents.get(e.name) ?? []).filter(
          (r) => !namesOnly(ctx, r) && declarationOf(r, ctx) === decl && !isDeclId(r, decl),
        );
        return refs.length > 0 && refs.every((r) => {
          const { cur, parent } = outerOf(r, ctx);
          return parent?.type === "ForOfStatement" && parent.right === cur;
        });
      }
      return false;
    };
    const isNonEmptyIterable = (expr: N | null | undefined): boolean => {
      if (!expr) return false;
      const u = unwrap(expr);
      if (!u) return false;
      if (u.type === "ArrayExpression") {
        return (u.elements as (N | null)[]).some((el) => el === null || el.type !== "SpreadElement");
      }
      if (u.type === "StringLiteral") return typeof u.value === "string" && u.value.length > 0;
      return false;
    };
    const destructuringObjectVal = (objPat: N, depth: number): StaticVal | null => {
      if (depth > MAX_STATIC_DEPTH) return null;
      const paramIdx = (f.params as N[]).indexOf(objPat);
      if (paramIdx >= 0) return paramValues.get(paramIdx) ?? null;
      const parent = ctx.parent.get(objPat);
      if (!parent) return null;
      if (parent.type === "VariableDeclarator" && parent.id === objPat && parent.init) {
        const u = unwrap(parent.init);
        return staticValueOf(parent.init, 0, u.type === "Identifier" ? u : undefined);
      }
      if (parent.type === "AssignmentExpression" && parent.left === objPat && parent.operator === "=") {
        const u = unwrap(parent.right);
        return staticValueOf(parent.right, 0, u.type === "Identifier" ? u : undefined);
      }
      if (parent.type === "AssignmentPattern" && parent.left === objPat) {
        if (assignmentDefaultRuns(parent, depth + 1)) {
          const pIdx = (f.params as N[]).indexOf(parent);
          return pIdx >= 0 ? pureObjectDefault(parent.right) : staticValueOf(parent.right);
        }
        const pIdx = (f.params as N[]).indexOf(parent);
        if (pIdx >= 0) return paramValues.get(pIdx) ?? null;
      }
      return null;
    };
    const assignmentDefaultRuns = (p: N, depth = 0): boolean => {
      if (depth > MAX_STATIC_DEPTH) return false;
      const paramIdx = (f.params as N[]).indexOf(p);
      if (paramIdx >= 0) {
        const pv = paramValues.get(paramIdx);
        return pv?.kind === "prim" && pv.value === undefined;
      }
      const parent = ctx.parent.get(p);
      if (!parent) return false;
      if (parent.type === "Property" && parent.value === p) {
        const key = keyName(parent.key, parent.computed);
        const objPat = ctx.parent.get(parent);
        if (key === null || objPat?.type !== "ObjectPattern") return false;
        const objVal = destructuringObjectVal(objPat, depth + 1);
        if (!objVal || objVal.kind !== "obj") return false;
        const pv = propOfObj(objVal, key);
        return pv?.kind === "prim" && pv.value === undefined;
      }
      if (parent.type === "ArrayPattern") {
        const elemIdx = (parent.elements as (N | null)[]).indexOf(p);
        if (elemIdx < 0) return false;
        const arrParent = ctx.parent.get(parent);
        let arrExpr: N | null = null;
        if (arrParent?.type === "VariableDeclarator" && arrParent.id === parent && arrParent.init) arrExpr = unwrap(arrParent.init);
        else if (arrParent?.type === "AssignmentExpression" && arrParent.left === parent && arrParent.operator === "=") arrExpr = unwrap(arrParent.right);
        else if (arrParent?.type === "AssignmentPattern" && arrParent.left === parent && assignmentDefaultRuns(arrParent, depth + 1)) arrExpr = unwrap(arrParent.right);
        if (!arrExpr || arrExpr.type !== "ArrayExpression") return false;
        const els = arrExpr.elements as (N | null)[];
        const checkLimit = Math.min(elemIdx + 1, els.length);
        for (let i = 0; i < checkLimit; i++) {
          if (els[i]?.type === "SpreadElement") return false;
        }
        if (elemIdx >= els.length) return true;
        const el = els[elemIdx];
        if (!el) return true;
        const ev = staticValueOf(el);
        return ev?.kind === "prim" && ev.value === undefined;
      }
      return false;
    };
    const branchReachable = (node: N): boolean => {
      if (node.type === "CallExpression" && (chainAlwaysShortCircuits(node.callee) || (node.optional && isStaticNullish(node.callee)))) return false;
      for (let cur: N | undefined = node, p = ctx.parent.get(cur); cur && cur !== f && p; cur = p, p = ctx.parent.get(p)) {
        if (p.type === "IfStatement" || p.type === "ConditionalExpression") {
          if (cur !== p.test && exprAlwaysThrows(p.test)) return false;
          const t = staticTruthiness(p.test);
          if (cur === p.consequent && t === false) return false;
          if (cur === p.alternate && t === true) return false;
        } else if (p.type === "LogicalExpression" && p.right === cur) {
          if (exprAlwaysThrows(p.left)) return false;
          if (p.operator === "&&" && staticTruthiness(p.left) === false) return false;
          if (p.operator === "||" && staticTruthiness(p.left) === true) return false;
          if (p.operator === "??") {
            const lv = staticValueOf(p.left);
            if (lv && (lv.kind === "obj" || (lv.value !== null && lv.value !== undefined))) return false;
          }
        } else if (p.type === "SequenceExpression") {
          const exprs = p.expressions as N[];
          const idx = exprs.indexOf(cur);
          if (idx > 0 && exprs.slice(0, idx).some((e) => exprAlwaysThrows(e))) return false;
        } else if (p.type === "MemberExpression" && p.computed && p.property === cur) {
          if (evalChainThrows(p.object, 0).throws) return false;
          if (chainAlwaysShortCircuits(p.object) || (p.optional && isStaticNullish(p.object))) return false;
        } else if (p.type === "CallExpression" || p.type === "NewExpression") {
          if (cur !== p.callee) {
            if (p.type === "CallExpression" ? evalChainThrows(p.callee, 0).throws : exprAlwaysThrows(p.callee)) return false;
            if (p.type === "CallExpression" && (chainAlwaysShortCircuits(p.callee) || (p.optional && isStaticNullish(p.callee)))) return false;
            const args = p.arguments as N[];
            const idx = args.indexOf(cur);
            if (idx > 0 && args.slice(0, idx).some((a) => exprAlwaysThrows(a.type === "SpreadElement" ? a.argument : a))) return false;
          }
        } else if (p.type === "BinaryExpression" && p.right === cur) {
          if (exprAlwaysThrows(p.left)) return false;
        } else if (p.type === "AssignmentExpression" && p.right === cur) {
          if (exprAlwaysThrows(p.left)) return false;
        } else if (p.type === "VariableDeclaration") {
          const decls = p.declarations as N[];
          const idx = decls.indexOf(cur);
          if (idx > 0 && decls.slice(0, idx).some((d) => Boolean(d.init && exprAlwaysThrows(d.init)))) return false;
        } else if (p.type === "ArrayExpression") {
          const els = p.elements as (N | null)[];
          const idx = els.indexOf(cur);
          if (idx > 0 && els.slice(0, idx).some((el) => el && exprAlwaysThrows(el.type === "SpreadElement" ? el.argument : el))) return false;
        } else if (p.type === "ObjectExpression") {
          const props = p.properties as N[];
          const idx = props.indexOf(cur);
          if (idx > 0 && props.slice(0, idx).some((pr) => pr.type === "SpreadElement" ? exprAlwaysThrows(pr.argument) : (pr.computed && exprAlwaysThrows(pr.key)) || (pr.kind === "init" && exprAlwaysThrows(pr.value)))) return false;
        } else if (p.type === "Property" && p.value === cur && p.computed) {
          if (exprAlwaysThrows(p.key)) return false;
        } else if (p.type === "TemplateLiteral") {
          const exprs = p.expressions as N[];
          const idx = exprs.indexOf(cur);
          if (idx > 0 && exprs.slice(0, idx).some((e) => exprAlwaysThrows(e))) return false;
        } else if (p.type === "WhileStatement" && p.body === cur) {
          if (exprAlwaysThrows(p.test) || staticTruthiness(p.test) === false) return false;
        } else if (p.type === "ForStatement" && (p.body === cur || p.update === cur)) {
          if (p.init && (p.init.type === "VariableDeclaration" ? alwaysExits(p.init) : exprAlwaysThrows(p.init))) return false;
          if (p.test && (exprAlwaysThrows(p.test) || staticTruthiness(p.test) === false)) return false;
        } else if (p.type === "ForOfStatement" && p.body === cur) {
          if (exprAlwaysThrows(p.right) || isEmptyIterable(p.right)) return false;
        } else if (p.type === "BlockStatement") {
          const stmts = p.body as N[];
          const idx = stmts.indexOf(cur);
          if (idx > 0 && stmts.slice(0, idx).some((s) => alwaysExits(s))) return false;
        } else if (p.type === "SwitchCase") {
          const stmts = p.consequent as N[];
          const idx = stmts.indexOf(cur);
          if (idx > 0 && stmts.slice(0, idx).some((s) => alwaysExits(s))) return false;
        } else if (p.type === "SwitchStatement") {
          if (!switchCaseReachable(p, cur)) return false;
        } else if (p.type === "AssignmentPattern" && p.right === cur) {
          if (!assignmentDefaultRuns(p)) return false;
        } else if (p.type === "CatchClause") {
          const tryStmt = ctx.parent.get(p);
          if (tryStmt?.type === "TryStatement" && tryStmt.handler === p && !stmtMayThrow(tryStmt.block)) return false;
        }
      }
      return true;
    };
    return {
      nodes, parts, targetOf, leavesOf, callbackOf, messageIterator, allowed, effect,
      unseenValue, isAck, isRetry, ackOrigin, knownIteration, branchReachable, resolve, roleOf,
      stmtAlwaysThrows, exprAlwaysThrows, staticTruthiness, isStaticNullish, isStaticNonNullish,
      stmtMayThrow, exprMayThrow, switchReachability, assignmentDefaultRuns, isEmptyIterable, isNonEmptyIterable, unwrap, unwrapKeepingChain, unwrapTsOnly,
    };
  };
  /**
   * Each same-file function followed, by function and the names its call gives known values (keyOf): visited once, it
   * keeps its own nodes and whether it runs code not seen; `callers` keeps where it is called from, a position in the
   * consumer or the key of a function that calls it. A call that gives other names known values is followed again.
   */
  type Visit = { nodes: Pick<Placed, "node" | "effect">[]; unseen: N[] };
  type ConfirmedCall = { toKey: string; argOrigins: (AckOrigin | null)[] };
  type VisitedFn = { key: string | null; fn: N; scope: ReturnType<typeof scopeOf>; confirmedCalls: Map<N, ConfirmedCall> };
  type Lexical = { key: string | null; scope: ReturnType<typeof scopeOf>; parts: Set<N>; parent?: Lexical };
  const followed = new Map<string, Visit>();
  const visitedFns = new Map<string | null, VisitedFn>();
  const fnVisits = new Map<N, number>();
  const callers = new Map<string, (number | string)[]>();
  const callsTo = new Map<N, Set<N>>();
  const roleAt = new Map<string | null, (n: N) => Role | undefined>();
  const lexicalParts = new Set<N>();
  const deferred: { fn: N; owner: Lexical }[] = [];
  const called = new Set<string>();
  const placement = (fn: N, owner: Lexical) => `${owner.key ?? "~"}>${ctx.index.get(fn)}`;
  const follow = (t: Target, from: number | string, lexical?: Lexical, argOrigins?: (AckOrigin | null)[]): ConfirmedCall | null => {
    if (t.fn === root) return null;
    let owner = lexical;
    while (owner && !owner.parts.has(t.fn)) owner = owner.parent;
    const part = owner && placement(t.fn, owner);
    if (part) called.add(part);
    let effective = t;
    let effectiveOrigins = argOrigins;
    let key = part ? `${part}:${keyOf(effective)}` : keyOf(effective);
    if (!followed.has(key) && (effective.givenValues.size > 0 || effective.paramValues.size > 0) && (fnVisits.get(effective.fn) ?? 0) >= MAX_SPECIALIZED_VISITS) {
      effective = { ...effective, givenValues: new Map(), paramValues: new Map() };
      effectiveOrigins = undefined;
      key = part ? `${part}:${keyOf(effective)}` : keyOf(effective);
    }
    (callers.get(key) ?? callers.set(key, []).get(key)!).push(from);
    if (!followed.has(key)) {
      fnVisits.set(effective.fn, (fnVisits.get(effective.fn) ?? 0) + 1);
      const own: Visit = { nodes: [], unseen: [] };
      followed.set(key, own);
      visit(effective.fn, key, own, effective.given, effective.givenValues, effective.paramValues, owner);
    }
    return effectiveOrigins === undefined ? null : { toKey: key, argOrigins: effectiveOrigins };
  };
  const visit = (f: N, key: string | null, own: Visit | null, names: Map<string, Role>, givenValues: Map<string, StaticVal>, paramValues: ReadonlyMap<number, StaticVal>, parent?: Lexical) => {
    const s = scopeOf(f, names, givenValues, paramValues, parent?.scope.resolve);
    roleAt.set(key, s.roleOf);
    const vfn: VisitedFn = { key, fn: f, scope: s, confirmedCalls: new Map() };
    visitedFns.set(key, vfn);
    const lexical: Lexical = { key, scope: s, parts: new Set(), parent };
    // A nested helper is evaluated where it is called, with the roles of its captured scope and arguments.
    let skip: N | null = null;
    for (const n of s.nodes) {
      if (skip && within(n, skip)) continue;
      if (s.parts.has(n)) {
        lexical.parts.add(n);
        lexicalParts.add(n);
        deferred.push({ fn: n, owner: lexical });
        skip = n;
      }
    }
    skip = null;
    for (const n of s.nodes) {
      if (skip && within(n, skip)) continue;
      if (lexical.parts.has(n)) {
        skip = n;
        continue;
      }
      const notSeen = () => own ? own.unseen.push(n) : unseen.push({ node: n, at: n.start, visit: null });
      const argsOf = (t: Target): (AckOrigin | null)[] => {
        const origins: (AckOrigin | null)[] = [];
        for (const a of t.args) {
          if (a.type === "SpreadElement") break;
          origins.push(s.ackOrigin(a));
        }
        return origins;
      };
      const effect = s.effect(n);
      if (effect || !effectOf.has(n)) {
        if (own) {
          if (effect) own.nodes.push({ node: n, effect });
        } else out.push({ node: n, at: n.start, visit: null, effect });
      } else notSeen();
      const read = n.type === "Identifier" && !namesOnly(ctx, n) && !(ctx.parent.get(n)?.type === "VariableDeclarator" && ctx.parent.get(n)!.id === n);
      const unsupported = UNSUPPORTED.has(n.type) ||
        (n.type === "ForOfStatement" && !s.knownIteration(n)) ||
        (n.type === "Property" && (n.kind !== "init" || keyName(n.key, n.computed) === "then"));
      if (writesAt.has(n) || executionUnseen.has(n) || (read && s.unseenValue(n)) || unsupported) notSeen();
      if (!CALLS.has(n.type)) continue;
      const target = s.targetOf(n);
      if (!s.allowed(n, target)) notSeen();
      if (target) {
        (callsTo.get(target.fn) ?? callsTo.set(target.fn, new Set()).get(target.fn)!).add(n);
        if (!target.fn.generator && !target.unconfirmed && s.branchReachable(n)) {
          const edge = follow(target, key ?? n.start, lexical, argsOf(target));
          if (edge) vfn.confirmedCalls.set(n, edge);
        } else {
          // Side effects inside unconfirmed or statically dead call sites still count, without propagating per-message ack.
          follow(target, key ?? n.start, lexical);
        }
      }
      // Still collect effects from callbacks we can name when the caller itself is outside the allowlist.
      if (n.type !== "CallExpression" && n.type !== "NewExpression") continue;
      const messages = s.messageIterator(n);
      const takesData = s.allowed(n, null) && !messages;
      for (const [i, arg] of n.arguments.entries()) {
        if (takesData) continue;
        // Side-effect exploration of callback arguments never confirms callback execution for per_message_ack.
        for (const leaf of s.leavesOf(arg)) for (const cb of s.callbackOf(leaf, messages && i === 0)) follow(cb, key ?? n.start, lexical);
      }
    }
  };
  const roles = new Map<string, Role>();
  const [batch, env] = root.params;
  if (batch?.type === "Identifier") roles.set(batch.name, "batch");
  if (batch?.type === "ObjectPattern") for (const prop of batch.properties) {
    if (prop.type === "Property" && keyName(prop.key, prop.computed) === "messages" && prop.value.type === "Identifier") roles.set(prop.value.name, "messages");
  }
  if (!entryEnv) for (const name of boundNames(env)) roles.set(name, "env");
  visit(root, null, null, roles, new Map(), new Map());
  // JavaScript runs some functions without a call written for them (a getter read, a thenable awaited): one no call
  // was seen for still counts, where it is written.
  for (const { fn, owner } of deferred) {
    if (!called.has(placement(fn, owner))) follow({ fn, given: new Map(), givenValues: new Map(), paramValues: new Map(), args: [] }, owner.key ?? fn.start, owner);
  }
  // A function runs at every position in the consumer its callers run at, through any chain of calls (recursion too):
  // its effects and unseen code count at each of them.
  const runsAt = new Map<string, Set<number>>([...callers.keys()].map((k) => [k, new Set<number>()]));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [key, froms] of callers) {
      const at = runsAt.get(key)!;
      for (const from of froms) {
        for (const p of typeof from === "number" ? [from] : [...runsAt.get(from)!]) {
          if (at.has(p)) continue;
          at.add(p);
          grew = true;
        }
      }
    }
  }
  for (const [key, own] of followed) {
    for (const at of runsAt.get(key)!) {
      for (const item of own.nodes) out.push({ ...item, at, visit: key });
      for (const node of own.unseen) unseen.push({ node, at, visit: key });
    }
  }

  // Must-ack dataflow analysis (spec §9.3): a loop counts as per_message_ack only when every normal path of that
  // loop establishes an ack (or explicit message.retry() when at least one path still acks) for the loop's message.
  type AckState = {
    sync: ReadonlySet<string>;
    async: ReadonlySet<string>;
    handledSync: ReadonlySet<string>;
    handledAsync: ReadonlySet<string>;
    someSync: ReadonlySet<string>;
    someAsync: ReadonlySet<string>;
    mayRetrySync: ReadonlySet<string>;
    mayRetryAsync: ReadonlySet<string>;
  };
  const EMPTY_KEY_SET: ReadonlySet<string> = new Set();
  const EMPTY_ACK: AckState = {
    sync: EMPTY_KEY_SET,
    async: EMPTY_KEY_SET,
    handledSync: EMPTY_KEY_SET,
    handledAsync: EMPTY_KEY_SET,
    someSync: EMPTY_KEY_SET,
    someAsync: EMPTY_KEY_SET,
    mayRetrySync: EMPTY_KEY_SET,
    mayRetryAsync: EMPTY_KEY_SET,
  };
  const EMPTY_ACK_MAP: ReadonlyMap<string, AckState> = new Map();
  type StmtAck = {
    fall: AckState | null;
    ret: AckState | null;
    retRej: AckState | null;
    retAlwaysRej: boolean;
    retExactRej: boolean;
    thr: AckState | null;
    brk: AckState | null;
    cont: AckState | null;
    brkLabels: ReadonlyMap<string, AckState>;
    contLabels: ReadonlyMap<string, AckState>;
  };
  const DEAD_ACK: StmtAck = {
    fall: null, ret: null, retRej: null, retAlwaysRej: false, retExactRej: true,
    thr: null, brk: null, cont: null, brkLabels: EMPTY_ACK_MAP, contLabels: EMPTY_ACK_MAP,
  };
  const NO_ACK: StmtAck = { ...DEAD_ACK, fall: EMPTY_ACK };
  type ExprAck = {
    normal: AckState | null;
    // Rejection becomes a throw only when the Promise is awaited.
    thr: AckState | null;
    rej: AckState | null;
    alwaysRejects: boolean;
    exactRej: boolean;
  };
  type FnAckSummary = {
    // A synchronous return or an async resolution.
    normal: AckState | null;
    syncThr: AckState | null;
    asyncRej: AckState | null;
    alwaysRejects: boolean;
    exactRej: boolean;
  };
  const EMPTY_SUMMARY: FnAckSummary = {
    normal: EMPTY_ACK, syncThr: null, asyncRej: null, alwaysRejects: false, exactRej: false,
  };
  const originKey = (o: AckOrigin): string => (o.kind === "param" ? `p:${o.index}` : `d:${o.decl.site.start}`);
  const declKey = (decl: Decl): string => `d:${decl.site.start}`;
  const unionKeySet = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => {
    if (a.size === 0) return b;
    if (b.size === 0) return a;
    if (a === b) return a;
    const next = new Set(a);
    for (const k of b) next.add(k);
    return next;
  };
  const intersectKeySet = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => {
    if (a.size === 0 || b.size === 0) return EMPTY_KEY_SET;
    if (a === b) return a;
    const next = new Set<string>();
    for (const k of a) if (b.has(k)) next.add(k);
    return next;
  };
  const subtractKeySet = (a: ReadonlySet<string>, b: ReadonlySet<string>): ReadonlySet<string> => {
    if (a.size === 0 || b.size === 0) return a;
    let changed = false;
    const next = new Set<string>();
    for (const k of a) {
      if (b.has(k)) changed = true;
      else next.add(k);
    }
    return changed ? next : a;
  };
  const equalKeySet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
    if (a === b) return true;
    if (a.size !== b.size) return false;
    for (const k of a) if (!b.has(k)) return false;
    return true;
  };
  // Cloudflare Queues applies the first ack()/retry() per message, so later calls in sequence are ignored.
  const seqState = (a: AckState, b: AckState): AckState => {
    if (a === EMPTY_ACK) return b;
    if (b === EMPTY_ACK) return a;
    return {
      sync: unionKeySet(a.sync, subtractKeySet(b.sync, a.handledSync)),
      async: unionKeySet(a.async, subtractKeySet(b.async, a.handledAsync)),
      handledSync: unionKeySet(a.handledSync, b.handledSync),
      handledAsync: unionKeySet(a.handledAsync, b.handledAsync),
      someSync: unionKeySet(a.someSync, subtractKeySet(b.someSync, a.handledSync)),
      someAsync: unionKeySet(a.someAsync, subtractKeySet(b.someAsync, a.handledAsync)),
      mayRetrySync: unionKeySet(a.mayRetrySync, subtractKeySet(b.mayRetrySync, a.sync)),
      mayRetryAsync: unionKeySet(a.mayRetryAsync, subtractKeySet(b.mayRetryAsync, a.async)),
    };
  };
  const intersectState = (a: AckState, b: AckState): AckState => {
    if (a === b) return a;
    return {
      sync: intersectKeySet(a.sync, b.sync),
      async: intersectKeySet(a.async, b.async),
      handledSync: intersectKeySet(a.handledSync, b.handledSync),
      handledAsync: intersectKeySet(a.handledAsync, b.handledAsync),
      someSync: unionKeySet(a.someSync, b.someSync),
      someAsync: unionKeySet(a.someAsync, b.someAsync),
      mayRetrySync: unionKeySet(a.mayRetrySync, b.mayRetrySync),
      mayRetryAsync: unionKeySet(a.mayRetryAsync, b.mayRetryAsync),
    };
  };
  const equalState = (a: AckState, b: AckState): boolean =>
    equalKeySet(a.sync, b.sync) &&
    equalKeySet(a.async, b.async) &&
    equalKeySet(a.handledSync, b.handledSync) &&
    equalKeySet(a.handledAsync, b.handledAsync) &&
    equalKeySet(a.someSync, b.someSync) &&
    equalKeySet(a.someAsync, b.someAsync) &&
    equalKeySet(a.mayRetrySync, b.mayRetrySync) &&
    equalKeySet(a.mayRetryAsync, b.mayRetryAsync);
  const equalOptState = (a: AckState | null, b: AckState | null): boolean =>
    a === b || (a !== null && b !== null && equalState(a, b));
  const equalSummary = (a: FnAckSummary, b: FnAckSummary): boolean =>
    equalOptState(a.normal, b.normal) &&
    equalOptState(a.syncThr, b.syncThr) &&
    equalOptState(a.asyncRej, b.asyncRej) &&
    a.alwaysRejects === b.alwaysRejects &&
    a.exactRej === b.exactRej;
  const joinOptState = (a: AckState | null, b: AckState | null): AckState | null =>
    a === null ? b : b === null ? a : intersectState(a, b);
  const seqOptState = (prefix: AckState, target: AckState | null): AckState | null =>
    target === null ? null : seqState(prefix, target);
  const seqOptSuffix = (target: AckState | null, suffix: AckState): AckState | null =>
    target === null ? null : seqState(target, suffix);
  const ackSingleton = (k: string): AckState => {
    const s = new Set([k]);
    return { ...EMPTY_ACK, sync: s, async: s, handledSync: s, handledAsync: s, someSync: s, someAsync: s };
  };
  const retrySingleton = (k: string): AckState => {
    const s = new Set([k]);
    return { ...EMPTY_ACK, handledSync: s, handledAsync: s, mayRetrySync: s, mayRetryAsync: s };
  };
  const asyncOnlyState = (s: AckState): AckState => ({
    sync: EMPTY_KEY_SET,
    async: s.async,
    handledSync: EMPTY_KEY_SET,
    handledAsync: s.handledAsync,
    someSync: EMPTY_KEY_SET,
    someAsync: s.someAsync,
    mayRetrySync: EMPTY_KEY_SET,
    mayRetryAsync: s.mayRetryAsync,
  });
  const syncPromotedState = (s: AckState, includeAsync: boolean): AckState => {
    const base: AckState = {
      sync: s.sync,
      async: s.sync,
      handledSync: s.handledSync,
      handledAsync: s.handledSync,
      someSync: s.someSync,
      someAsync: s.someSync,
      mayRetrySync: s.mayRetrySync,
      mayRetryAsync: s.mayRetrySync,
    };
    return includeAsync ? seqState(base, asyncOnlyState(s)) : base;
  };
  const joinLabelMaps = (
    a: ReadonlyMap<string, AckState>,
    b: ReadonlyMap<string, AckState>,
  ): ReadonlyMap<string, AckState> => {
    if (a.size === 0) return b;
    if (b.size === 0) return a;
    const out = new Map(a);
    for (const [lbl, s] of b) {
      const prev = out.get(lbl);
      out.set(lbl, prev ? intersectState(prev, s) : s);
    }
    return out;
  };
  const mapKeySet = (set: ReadonlySet<string>, argOrigins: (AckOrigin | null)[]): ReadonlySet<string> => {
    if (set.size === 0) return EMPTY_KEY_SET;
    const out = new Set<string>();
    for (const k of set) {
      if (k.startsWith("p:")) {
        const arg = argOrigins[Number(k.slice(2))];
        if (arg) out.add(originKey(arg));
      } else {
        out.add(k);
      }
    }
    return out;
  };
  const fnState = new Map<string, FnAckSummary>();
  const mapCalleeState = (toState: AckState, argOrigins: (AckOrigin | null)[], asReturned: boolean): AckState => {
    const seenTargets = new Set<string>();
    const aliasedTargets = new Set<string>();
    for (const arg of argOrigins) {
      if (!arg) continue;
      const target = originKey(arg);
      if (seenTargets.has(target)) aliasedTargets.add(target);
      else seenTargets.add(target);
    }
    for (const keys of [
      toState.sync, toState.async, toState.handledSync, toState.handledAsync,
      toState.someSync, toState.someAsync, toState.mayRetrySync, toState.mayRetryAsync,
    ]) {
      for (const k of keys) {
        if (!k.startsWith("p:") && seenTargets.has(k)) aliasedTargets.add(k);
      }
    }
    // The summary cannot establish the order of calls on distinct names that alias at this call site.
    const mSync = mapKeySet(toState.sync, argOrigins);
    const mHandledSync = mapKeySet(toState.handledSync, argOrigins);
    const mSomeSync = mapKeySet(toState.someSync, argOrigins);
    const mRetriedSync = mapKeySet(subtractKeySet(toState.handledSync, toState.someSync), argOrigins);
    const mMayRetrySync = mapKeySet(toState.mayRetrySync, argOrigins);
    const blockedSync = unionKeySet(mRetriedSync, intersectKeySet(aliasedTargets, mMayRetrySync));
    const syncSafe = subtractKeySet(mSync, blockedSync);
    const someSyncSafe = subtractKeySet(mSomeSync, blockedSync);
    const base: AckState = {
      sync: syncSafe,
      async: syncSafe,
      handledSync: mHandledSync,
      handledAsync: mHandledSync,
      someSync: someSyncSafe,
      someAsync: someSyncSafe,
      mayRetrySync: mMayRetrySync,
      mayRetryAsync: mMayRetrySync,
    };
    if (!asReturned) return base;
    const mRetriedAsync = mapKeySet(subtractKeySet(toState.handledAsync, toState.someAsync), argOrigins);
    const mMayRetryAsync = mapKeySet(toState.mayRetryAsync, argOrigins);
    const blockedAsync = unionKeySet(mRetriedAsync, intersectKeySet(aliasedTargets, mMayRetryAsync));
    return seqState(base, {
      ...EMPTY_ACK,
      async: subtractKeySet(mapKeySet(toState.async, argOrigins), blockedAsync),
      handledAsync: mapKeySet(toState.handledAsync, argOrigins),
      someAsync: subtractKeySet(mapKeySet(toState.someAsync, argOrigins), blockedAsync),
      mayRetryAsync: mMayRetryAsync,
    });
  };
  const dropMapLabel = (m: ReadonlyMap<string, AckState>, name: string): ReadonlyMap<string, AckState> => {
    if (!m.has(name)) return m;
    const out = new Map(m);
    out.delete(name);
    return out;
  };
  const dropMapLabels = (m: ReadonlyMap<string, AckState>, names: ReadonlySet<string>): ReadonlyMap<string, AckState> => {
    if (m.size === 0 || names.size === 0) return m;
    const out = new Map<string, AckState>();
    for (const [k, v] of m) if (!names.has(k)) out.set(k, v);
    return out;
  };
  const addPrefixMap = (target: Map<string, AckState>, src: ReadonlyMap<string, AckState>, prefix: AckState) => {
    for (const [lbl, st] of src) {
      const next = seqState(prefix, st);
      const prev = target.get(lbl);
      target.set(lbl, prev ? intersectState(prev, next) : next);
    }
  };
  const addSuffixMap = (target: Map<string, AckState>, src: ReadonlyMap<string, AckState>, suffix: AckState) => {
    for (const [lbl, st] of src) {
      const next = seqState(st, suffix);
      const prev = target.get(lbl);
      target.set(lbl, prev ? intersectState(prev, next) : next);
    }
  };
  const prefixAck = (prefix: AckState, exits: StmtAck): StmtAck => {
    if (prefix === EMPTY_ACK) return exits;
    const brkLabels = new Map<string, AckState>();
    const contLabels = new Map<string, AckState>();
    addPrefixMap(brkLabels, exits.brkLabels, prefix);
    addPrefixMap(contLabels, exits.contLabels, prefix);
    return {
      ...exits,
      fall: seqOptState(prefix, exits.fall),
      ret: seqOptState(prefix, exits.ret),
      retRej: seqOptState(prefix, exits.retRej),
      thr: seqOptState(prefix, exits.thr),
      brk: seqOptState(prefix, exits.brk),
      cont: seqOptState(prefix, exits.cont),
      brkLabels,
      contLabels,
    };
  };
  const joinAck = (a: StmtAck, b: StmtAck): StmtAck => ({
    fall: joinOptState(a.fall, b.fall),
    ret: joinOptState(a.ret, b.ret),
    retRej: joinOptState(a.retRej, b.retRej),
    retAlwaysRej: a.ret === null ? b.retAlwaysRej : b.ret === null ? a.retAlwaysRej : a.retAlwaysRej && b.retAlwaysRej,
    retExactRej: a.retExactRej && b.retExactRej,
    thr: joinOptState(a.thr, b.thr),
    brk: joinOptState(a.brk, b.brk),
    cont: joinOptState(a.cont, b.cont),
    brkLabels: joinLabelMaps(a.brkLabels, b.brkLabels),
    contLabels: joinLabelMaps(a.contLabels, b.contLabels),
  });
  const createAckEvaluator = () => {
    const stmtMemos = new Map<VisitedFn, Map<N, StmtAck>[]>();
    const getMemo = (vfn: VisitedFn, allowReturnAsync: boolean): Map<N, StmtAck> => {
      let arr = stmtMemos.get(vfn);
      if (!arr) {
        arr = [new Map(), new Map()];
        stmtMemos.set(vfn, arr);
      }
      return arr[allowReturnAsync ? 1 : 0]!;
    };
    const exprExit = (normal: AckState | null = EMPTY_ACK, thr: AckState | null = null, exactRej = false): ExprAck => ({
      normal, thr, rej: null, alwaysRejects: false, exactRej,
    });
    const seqExpr = (before: ExprAck, after: ExprAck): ExprAck => {
      if (before.normal === null) return exprExit(null, before.thr, true);
      return {
        ...after,
        normal: seqOptState(before.normal, after.normal),
        thr: joinOptState(before.thr, seqOptState(before.normal, after.thr)),
        rej: seqOptState(before.normal, after.rej),
      };
    };
    const joinExpr = (a: ExprAck, b: ExprAck): ExprAck => ({
      normal: joinOptState(a.normal, b.normal),
      thr: joinOptState(a.thr, b.thr),
      rej: joinOptState(a.rej, b.rej),
      alwaysRejects: a.normal === null ? b.alwaysRejects : b.normal === null ? a.alwaysRejects : a.alwaysRejects && b.alwaysRejects,
      exactRej: (a.normal === null || a.exactRej) && (b.normal === null || b.exactRej),
    });
    const operationMayThrow = (result: ExprAck): ExprAck => ({
      ...result,
      thr: joinOptState(result.thr, result.normal),
    });
    const cannotRejectPromise = (s: VisitedFn["scope"], expr: N): boolean => {
      const e = s.unwrap(expr);
      if (["Literal", "TemplateLiteral", "FunctionExpression", "ArrowFunctionExpression", "ArrayExpression"].includes(e.type)) return true;
      return e.type === "ObjectExpression" && (e.properties as N[]).every((p) => {
        if (p.type !== "Property") return false;
        const key = keyName(p.key, p.computed);
        return key !== null && key !== "then" && (key !== "__proto__" || p.computed || p.method || p.shorthand);
      });
    };
    const returnedRejection = (vfn: VisitedFn, expr: N, result: ExprAck) => {
      const exact = result.exactRej || cannotRejectPromise(vfn.scope, expr);
      return {
        retRej: exact ? result.rej : joinOptState(result.rej, result.normal),
        retAlwaysRej: result.normal !== null && result.alwaysRejects,
        retExactRej: exact,
      };
    };
    const trackedSettlement = (s: VisitedFn["scope"], call: N): AckState | null => {
      const ack = s.isAck(call);
      if (!ack && !s.isRetry(call)) return null;
      const origin = s.ackOrigin(s.unwrap(call.callee).object);
      if (!origin) return null;
      return ack ? ackSingleton(originKey(origin)) : retrySingleton(originKey(origin));
    };
    const evalArgs = (vfn: VisitedFn, args: N[], initial: ExprAck, depth: number): ExprAck => {
      let result = initial;
      for (const arg of args) {
        if (result.normal === null) break;
        const spread = arg.type === "SpreadElement";
        result = seqExpr(result, exprMustAck(vfn, spread ? arg.argument : arg, false, depth + 1));
        if (spread) result = operationMayThrow(result);
      }
      return result;
    };
    const evalCallAfterCallee = (
      vfn: VisitedFn,
      e: N,
      initial: ExprAck,
      asReturned: boolean,
      depth: number,
      settlement: AckState | null,
    ): ExprAck => {
      const args = evalArgs(vfn, e.arguments as N[], initial, depth + 1);
      const { normal: acc, thr } = args;
      if (acc === null) return exprExit(null, thr, true);
      if (settlement) {
        const spread = (e.arguments as N[]).some((arg) => arg.type === "SpreadElement");
        return exprExit(seqState(acc, settlement), spread ? joinOptState(thr, acc) : thr, true);
      }

      const s = vfn.scope;
      const callee = s.unwrap(e.callee);
      const edge = vfn.confirmedCalls.get(e);
      const summary = edge ? fnState.get(edge.toKey) ?? EMPTY_SUMMARY :
        isFunction(callee) && !callee.generator ? summarizeFn(vfn, callee, depth + 1) : null;
      const alwaysThrows = s.exprAlwaysThrows(e);
      if (!summary) return exprExit(alwaysThrows ? null : acc, joinOptState(thr, acc));

      const mapState = (state: AckState, includeAsync: boolean) =>
        edge ? mapCalleeState(state, edge.argOrigins, includeAsync) : syncPromotedState(state, includeAsync);
      const mappedSyncThr = summary.syncThr === null ? null : seqState(acc, mapState(summary.syncThr, false));
      const mappedRej = summary.asyncRej === null ? null : seqState(acc, mapState(summary.asyncRej, true));
      const callThr = joinOptState(thr, mappedSyncThr);
      if (summary.normal === null) {
        // Calling an async function still returns a Promise when its body can only reject.
        if (!summary.alwaysRejects) return exprExit(null, joinOptState(thr, mappedSyncThr ?? acc));
        return { normal: acc, thr: callThr, rej: mappedRej, alwaysRejects: true, exactRej: summary.exactRej };
      }
      const normal = seqState(acc, mapState(summary.normal, asReturned));
      return {
        normal: alwaysThrows ? null : normal,
        thr: alwaysThrows ? (callThr ?? normal) : callThr,
        rej: mappedRej,
        alwaysRejects: summary.alwaysRejects,
        exactRej: summary.exactRej,
      };
    };
    const evalChainAck = (
      vfn: VisitedFn,
      node: N,
      asReturned: boolean,
      depth: number,
      knownSettlement = false,
    ): ExprAck & { shortCircuit: AckState | null } => {
      if (depth > MAX_STATIC_DEPTH) return { ...exprExit(EMPTY_ACK, EMPTY_ACK), shortCircuit: EMPTY_ACK };
      const s = vfn.scope;
      const e = s.unwrapTsOnly(node);
      if (e.type !== "MemberExpression" && e.type !== "CallExpression") {
        return { ...exprMustAck(vfn, e, asReturned, depth + 1, knownSettlement), shortCircuit: null };
      }
      const member = e.type === "MemberExpression";
      const receiver = member ? e.object : e.callee;
      const settlement = member ? null : trackedSettlement(s, e);
      const base = evalChainAck(vfn, receiver, false, depth + 1, settlement !== null);
      if (base.normal === null) return base;
      let shortCircuit = base.shortCircuit;
      if (e.optional && !s.isStaticNonNullish(receiver)) {
        shortCircuit = joinOptState(shortCircuit, base.normal);
        if (s.isStaticNullish(receiver)) return { ...exprExit(null, base.thr, true), shortCircuit };
      }
      if (!member) return { ...evalCallAfterCallee(vfn, e, base, asReturned, depth + 1, settlement), shortCircuit };

      const prop = e.computed ? seqExpr(base, exprMustAck(vfn, e.property, false, depth + 1)) : base;
      const result = exprExit(prop.normal, prop.thr);
      return { ...(!knownSettlement && s.exprMayThrow(e) ? operationMayThrow(result) : result), shortCircuit };
    };
    const patternMustAck = (vfn: VisitedFn, pat: N | null | undefined, depth: number): ExprAck => {
      if (!pat) return exprExit();
      if (depth > MAX_STATIC_DEPTH) return exprExit(EMPTY_ACK, EMPTY_ACK);
      if (pat.type === "AssignmentPattern") {
        const rhs = vfn.scope.assignmentDefaultRuns(pat) ? exprMustAck(vfn, pat.right, false, depth + 1) : exprExit();
        return rhs.normal === null ? rhs : seqExpr(rhs, patternMustAck(vfn, pat.left, depth + 1));
      }
      if (pat.type === "ObjectPattern" || pat.type === "ArrayPattern") {
        let result = exprExit(EMPTY_ACK, EMPTY_ACK);
        const entries = (pat.type === "ObjectPattern" ? pat.properties : pat.elements) as (N | null)[];
        for (const entry of entries) {
          if (!entry) continue;
          result = operationMayThrow(result);
          if (entry.type === "Property" && entry.computed) {
            result = operationMayThrow(seqExpr(result, exprMustAck(vfn, entry.key, false, depth + 1)));
          }
          if (result.normal === null) break;
          const inner = entry.type === "Property" ? entry.value : entry;
          result = seqExpr(result, patternMustAck(vfn, inner, depth + 1));
        }
        return result;
      }
      if (pat.type === "RestElement") return patternMustAck(vfn, pat.argument, depth + 1);
      if (pat.type === "MemberExpression") return exprMustAck(vfn, pat, false, depth + 1);
      return exprExit();
    };
    const summarizeFn = (vfn: VisitedFn, fn: N, depth: number): FnAckSummary => {
      if (depth > MAX_STATIC_DEPTH) return EMPTY_SUMMARY;
      let params = exprExit();
      for (const param of fn.params as N[]) {
        params = seqExpr(params, patternMustAck(vfn, param, depth + 1));
        if (params.normal === null) break;
      }
      const { normal: paramState, thr: paramThr } = params;
      if (paramState === null) {
        if (!fn.async) return { normal: null, syncThr: paramThr, asyncRej: null, alwaysRejects: false, exactRej: true };
        return {
          normal: null, syncThr: null, asyncRej: paramThr && asyncOnlyState(paramThr),
          alwaysRejects: paramThr !== null, exactRej: true,
        };
      }

      let body: StmtAck;
      if (fn.body.type === "BlockStatement") {
        body = stmtMustAck(vfn, fn.body, true);
      } else {
        const result = exprMustAck(vfn, fn.body, true, depth + 1);
        body = { ...DEAD_ACK, ret: result.normal, thr: result.thr, ...returnedRejection(vfn, fn.body, result) };
      }
      const rawFall = seqOptState(paramState, body.fall);
      const rawRet = seqOptState(paramState, body.ret);
      const rawThr = joinOptState(paramThr, seqOptState(paramState, body.thr));
      const rawRetRej = seqOptState(paramState, body.retRej);
      if (!fn.async) {
        return {
          normal: joinOptState(rawFall, rawRet),
          syncThr: rawThr,
          asyncRej: rawRetRej && asyncOnlyState(rawRetRej),
          alwaysRejects: rawFall === null && rawRet !== null && body.retAlwaysRej,
          exactRej: (rawFall !== null && rawRet === null) || body.retExactRej,
        };
      }
      const rejected = joinOptState(rawThr, rawRetRej);
      const resolved = joinOptState(rawFall, body.retAlwaysRej ? null : rawRet);
      return {
        normal: resolved && asyncOnlyState(resolved),
        syncThr: null,
        asyncRej: rejected && asyncOnlyState(rejected),
        alwaysRejects: resolved === null && rejected !== null,
        exactRej: true,
      };
    };
    const exprMustAck = (
      vfn: VisitedFn,
      expr: N | null | undefined,
      asReturned: boolean,
      depth = 0,
      knownSettlement = false,
    ): ExprAck => {
      if (!expr) return exprExit(EMPTY_ACK, null, true);
      if (depth > MAX_STATIC_DEPTH) return exprExit(EMPTY_ACK, EMPTY_ACK);
      const s = vfn.scope;
      const raw = s.unwrapKeepingChain(expr);
      const e = raw.type === "ChainExpression" ? raw.expression : s.unwrap(raw);
      if (raw.type === "ChainExpression" || e.type === "CallExpression" || e.type === "MemberExpression") {
        const { shortCircuit, ...result } = evalChainAck(vfn, e, asReturned, depth + 1, knownSettlement);
        return shortCircuit === null ? result : joinExpr(result, exprExit(shortCircuit, null, true));
      }

      const evalExpr = (node: N, returned = false): ExprAck => exprMustAck(vfn, node, returned, depth + 1);
      if (e.type === "AwaitExpression") {
        const arg = evalExpr(e.argument, true);
        if (arg.normal === null) return exprExit(null, arg.thr);
        let thr = joinOptState(arg.thr, arg.rej);
        if (!arg.exactRej && s.exprMayThrow(e)) thr = joinOptState(thr, arg.normal);
        const alwaysThrows = arg.alwaysRejects || s.exprAlwaysThrows(e);
        return exprExit(alwaysThrows ? null : arg.normal, alwaysThrows ? (thr ?? arg.normal) : thr);
      }
      if (e.type === "NewExpression") {
        const args = evalArgs(vfn, e.arguments as N[], evalExpr(e.callee), depth);
        return operationMayThrow(exprExit(args.normal, args.thr));
      }
      if (e.type === "ConditionalExpression") {
        const test = evalExpr(e.test);
        if (test.normal === null) return exprExit(null, test.thr, true);
        const truthy = s.staticTruthiness(e.test);
        if (truthy === true) return seqExpr(test, evalExpr(e.consequent, asReturned));
        if (truthy === false) return seqExpr(test, evalExpr(e.alternate, asReturned));
        return seqExpr(test, joinExpr(evalExpr(e.consequent, asReturned), evalExpr(e.alternate, asReturned)));
      }
      const assignment = e.type === "AssignmentExpression";
      const logical = e.type === "LogicalExpression" || (assignment && ["&&=", "||=", "??="].includes(e.operator));
      if (logical) {
        const operator = assignment ? e.operator.slice(0, -1) : e.operator;
        const truthy = s.staticTruthiness(e.left);
        const rightAlways = operator === "??" ? s.isStaticNullish(e.left) : truthy === (operator === "&&");
        const rightNever = operator === "??" ? s.isStaticNonNullish(e.left) : truthy === (operator === "||");
        const left = evalExpr(e.left, rightNever && asReturned);
        if (left.normal === null || rightNever) return left;
        const right = evalExpr(e.right, asReturned);
        const continued = seqExpr(left, assignment && s.exprMayThrow(e) ? operationMayThrow(right) : right);
        if (rightAlways) return continued;
        return joinExpr(asReturned ? evalExpr(e.left, true) : left, continued);
      }
      if (e.type === "SequenceExpression") {
        let result = exprExit();
        const expressions = e.expressions as N[];
        for (const [i, node] of expressions.entries()) {
          result = seqExpr(result, evalExpr(node, asReturned && i === expressions.length - 1));
          if (result.normal === null) break;
        }
        return result;
      }
      if (e.type === "BinaryExpression") {
        const left = evalExpr(e.left);
        if (left.normal === null) return exprExit(null, left.thr, true);
        const result = seqExpr(left, evalExpr(e.right));
        const exit = exprExit(result.normal, result.thr, true);
        return ["===", "!=="].includes(e.operator) || !s.exprMayThrow(e) ? exit : operationMayThrow(exit);
      }
      if (assignment) {
        if (e.left.type === "ObjectPattern" || e.left.type === "ArrayPattern") {
          const right = evalExpr(e.right, asReturned);
          if (right.normal === null) return right;
          const result = seqExpr(right, patternMustAck(vfn, e.left, depth + 1));
          return { ...right, normal: result.normal, thr: result.thr };
        }
        const left = evalExpr(e.left);
        if (left.normal === null) return exprExit(null, left.thr, true);
        const result = seqExpr(left, evalExpr(e.right, asReturned && e.operator === "="));
        const exit = e.operator === "=" ? result : exprExit(result.normal, result.thr, true);
        return s.exprMayThrow(e) ? operationMayThrow(exit) : exit;
      }
      if (e.type === "UnaryExpression" || e.type === "UpdateExpression" || e.type === "YieldExpression") {
        const result = e.argument ? evalExpr(e.argument) : exprExit();
        const exit = exprExit(result.normal, result.thr, e.type !== "YieldExpression");
        const simple = e.type === "UnaryExpression" && ["!", "void", "typeof"].includes(e.operator);
        return !simple && s.exprMayThrow(e) ? operationMayThrow(exit) : exit;
      }
      if (e.type === "ArrayExpression") {
        const result = evalArgs(vfn, (e.elements as (N | null)[]).filter((el): el is N => el !== null), exprExit(), depth);
        return exprExit(result.normal, result.thr, true);
      }
      if (e.type === "ObjectExpression") {
        let result = exprExit();
        for (const p of e.properties as N[]) {
          if (p.type === "SpreadElement") {
            result = operationMayThrow(seqExpr(result, evalExpr(p.argument)));
          } else {
            if (p.computed) {
              result = seqExpr(result, evalExpr(p.key));
              if (keyName(p.key, true) === null) result = operationMayThrow(result);
            }
            if (result.normal !== null && p.kind === "init") result = seqExpr(result, evalExpr(p.value));
          }
          if (result.normal === null) break;
        }
        return exprExit(result.normal, result.thr, cannotRejectPromise(s, e));
      }
      if (e.type === "TemplateLiteral" || e.type === "TaggedTemplateExpression") {
        const tagged = e.type === "TaggedTemplateExpression";
        let result = tagged ? evalExpr(e.tag) : exprExit();
        const template = tagged ? e.quasi : e;
        for (const node of template.expressions as N[]) {
          if (result.normal === null) break;
          result = seqExpr(result, evalExpr(node));
          if (!tagged && s.exprMayThrow(e)) result = operationMayThrow(result);
        }
        const exit = exprExit(result.normal, result.thr, !tagged);
        return tagged ? operationMayThrow(exit) : exit;
      }
      const mayThrow = s.exprMayThrow(e);
      return exprExit(s.exprAlwaysThrows(e) ? null : EMPTY_ACK, mayThrow ? EMPTY_ACK : null, cannotRejectPromise(s, e));
    };
    const stmtMustAck = (
      vfn: VisitedFn,
      stmt: N | null | undefined,
      allowReturnAsync: boolean,
      depth = 0,
    ): StmtAck => {
      if (!stmt) return NO_ACK;
      if (depth > 1000) return { ...NO_ACK, thr: EMPTY_ACK };
      const memo = getMemo(vfn, allowReturnAsync);
      const cached = memo.get(stmt);
      if (cached) return cached;
      const s = vfn.scope;
      const runSeq = (stmts: readonly N[], initFall: AckState): StmtAck => {
        let exits: StmtAck = { ...NO_ACK, fall: initFall };
        for (const st of stmts) {
          if (exits.fall === null) break;
          const next = prefixAck(exits.fall, stmtMustAck(vfn, st, allowReturnAsync, depth + 1));
          exits = joinAck({ ...exits, fall: null }, next);
        }
        return exits;
      };
      const compute = (): StmtAck => {
        if (stmt.type === "FunctionDeclaration" || stmt.type === "FunctionExpression" || stmt.type === "ArrowFunctionExpression") return NO_ACK;
        if (stmt.type === "ThrowStatement") {
          const arg = exprMustAck(vfn, stmt.argument, false, 0);
          return { ...DEAD_ACK, thr: joinOptState(arg.normal, arg.thr) };
        }
        if (stmt.type === "ReturnStatement") {
          if (!stmt.argument) return { ...DEAD_ACK, ret: EMPTY_ACK };
          const arg = exprMustAck(vfn, stmt.argument, allowReturnAsync);
          if (!allowReturnAsync) return { ...DEAD_ACK, ret: arg.normal, thr: arg.thr };
          // An overriding finally can discard the returned Promise before the caller observes its settlement.
          const mayOverride = finallyMayOverrideReturn(stmt, ctx.fnOf.get(stmt)?.node ?? vfn.fn, ctx);
          const ret = mayOverride ? exprMustAck(vfn, stmt.argument, false).normal : arg.normal;
          return { ...DEAD_ACK, ret, thr: arg.thr, ...returnedRejection(vfn, stmt.argument, arg) };
        }
        if (stmt.type === "BreakStatement") {
          return stmt.label
            ? { ...DEAD_ACK, brkLabels: new Map([[stmt.label.name, EMPTY_ACK]]) }
            : { ...DEAD_ACK, brk: EMPTY_ACK };
        }
        if (stmt.type === "ContinueStatement") {
          return stmt.label
            ? { ...DEAD_ACK, contLabels: new Map([[stmt.label.name, EMPTY_ACK]]) }
            : { ...DEAD_ACK, cont: EMPTY_ACK };
        }
        if (stmt.type === "ExpressionStatement") {
          const r = exprMustAck(vfn, stmt.expression, false, 0);
          return { ...NO_ACK, fall: r.normal, thr: r.thr };
        }
        if (stmt.type === "VariableDeclaration") {
          let result = exprExit();
          const disposable = stmt.kind === "using" || stmt.kind === "await using";
          for (const d of stmt.declarations as N[]) {
            if (d.init) {
              result = seqExpr(result, exprMustAck(vfn, d.init, false));
              // Reading or registering the disposal method can throw before the next statement.
              if (disposable && !s.isStaticNullish(d.init)) result = operationMayThrow(result);
            }
            if (result.normal !== null) result = seqExpr(result, patternMustAck(vfn, d.id, 0));
            if (result.normal === null) break;
          }
          return { ...NO_ACK, fall: result.normal, thr: result.thr };
        }
        if (stmt.type === "BlockStatement") return runSeq(stmt.body as N[], EMPTY_ACK);
        if (stmt.type === "LabeledStatement") {
          const inner = stmtMustAck(vfn, stmt.body, allowReturnAsync, depth + 1);
          const name = stmt.label?.name;
          if (!name) return inner;
          const breakState = inner.brkLabels.get(name);
          const contState = inner.contLabels.get(name);
          if (breakState === undefined && contState === undefined) return inner;
          return {
            ...inner,
            fall: breakState !== undefined ? joinOptState(inner.fall, breakState) : inner.fall,
            brkLabels: dropMapLabel(inner.brkLabels, name),
            contLabels: dropMapLabel(inner.contLabels, name),
          };
        }
        if (stmt.type === "IfStatement") {
          const test = exprMustAck(vfn, stmt.test, false, 0);
          if (test.normal === null) return { ...DEAD_ACK, thr: test.thr };
          const tv = s.staticTruthiness(stmt.test);
          const a = tv === false ? DEAD_ACK : stmtMustAck(vfn, stmt.consequent, allowReturnAsync, depth + 1);
          const b = tv === true ? DEAD_ACK : stmtMustAck(vfn, stmt.alternate, allowReturnAsync, depth + 1);
          const exits = prefixAck(test.normal, joinAck(a, b));
          return { ...exits, thr: joinOptState(exits.thr, test.thr) };
        }
        if (stmt.type === "TryStatement") {
          const blk = stmtMustAck(vfn, stmt.block, allowReturnAsync, depth + 1);
          let tc = blk;
          if (stmt.handler && blk.thr !== null) {
            const param = stmt.handler.param;
            const pattern = patternMustAck(vfn, param, 0);
            const hnd = pattern.normal === null ? DEAD_ACK : prefixAck(pattern.normal, stmtMustAck(vfn, stmt.handler.body, allowReturnAsync, depth + 1));
            tc = joinAck({ ...blk, thr: null }, prefixAck(blk.thr, { ...hnd, thr: joinOptState(hnd.thr, pattern.thr) }));
          }
          if (!stmt.finalizer) return tc;
          const fin = stmtMustAck(vfn, stmt.finalizer, allowReturnAsync, depth + 1);
          const applyFin = (ex: AckState | null): AckState | null => (fin.fall === null || ex === null ? null : seqState(ex, fin.fall));
          const tcBrkLabels = new Map<string, AckState>();
          const tcContLabels = new Map<string, AckState>();
          let toFin: AckState | null = null;
          for (const exit of [tc.fall, tc.ret, tc.retRej, tc.thr, tc.brk, tc.cont, ...tc.brkLabels.values(), ...tc.contLabels.values()]) {
            toFin = joinOptState(toFin, exit);
          }
          const override = toFin === null ? DEAD_ACK : prefixAck(toFin, fin);
          if (fin.fall !== null) {
            addSuffixMap(tcBrkLabels, tc.brkLabels, fin.fall);
            addSuffixMap(tcContLabels, tc.contLabels, fin.fall);
          }
          return {
            fall: applyFin(tc.fall),
            ret: joinOptState(applyFin(tc.ret), override.ret),
            retRej: joinOptState(applyFin(tc.retRej), override.retRej),
            retAlwaysRej: fin.fall === null ? override.retAlwaysRej :
              (tc.ret !== null || override.ret !== null) &&
              (tc.ret === null || tc.retAlwaysRej) && (override.ret === null || override.retAlwaysRej),
            retExactRej: override.retExactRej && (fin.fall === null || tc.retExactRej),
            thr: joinOptState(applyFin(tc.thr), override.thr),
            brk: joinOptState(applyFin(tc.brk), override.brk),
            cont: joinOptState(applyFin(tc.cont), override.cont),
            brkLabels: joinLabelMaps(tcBrkLabels, override.brkLabels),
            contLabels: joinLabelMaps(tcContLabels, override.contLabels),
          };
        }
        if (stmt.type === "WhileStatement") {
          const test = exprMustAck(vfn, stmt.test, false, 0);
          if (test.normal === null) return { ...DEAD_ACK, thr: test.thr };
          const tv = s.staticTruthiness(stmt.test);
          if (tv === false) return { ...NO_ACK, fall: test.normal, thr: test.thr };
          const body = prefixAck(test.normal, stmtMustAck(vfn, stmt.body, allowReturnAsync, depth + 1));
          const ownLabels = new Set<string>();
          for (let p = ctx.parent.get(stmt); p?.type === "LabeledStatement"; p = ctx.parent.get(p)) {
            if (p.label?.name) ownLabels.add(p.label.name);
          }
          return {
            ...body,
            fall: tv === true ? body.brk : joinOptState(test.normal, body.brk),
            thr: joinOptState(test.thr, body.thr),
            brk: null,
            cont: null,
            contLabels: dropMapLabels(body.contLabels, ownLabels),
          };
        }
        if (stmt.type === "DoWhileStatement") {
          const body = stmtMustAck(vfn, stmt.body, allowReturnAsync, depth + 1);
          const test = exprMustAck(vfn, stmt.test, false, 0);
          const ownLabels = new Set<string>();
          for (let p = ctx.parent.get(stmt); p?.type === "LabeledStatement"; p = ctx.parent.get(p)) {
            if (p.label?.name) ownLabels.add(p.label.name);
          }
          let toTest = joinOptState(body.fall, body.cont);
          for (const lbl of ownLabels) toTest = joinOptState(toTest, body.contLabels.get(lbl) ?? null);
          const normalEnd = test.normal === null || s.staticTruthiness(stmt.test) === true ? null : seqOptSuffix(toTest, test.normal);
          return {
            ...body,
            fall: joinOptState(body.brk, normalEnd),
            thr: joinOptState(body.thr, toTest === null ? null : seqOptState(toTest, test.thr)),
            brk: null,
            cont: null,
            contLabels: dropMapLabels(body.contLabels, ownLabels),
          };
        }
        if (stmt.type === "ForStatement") {
          let pre = EMPTY_ACK;
          let thr: AckState | null = null;
          if (stmt.init) {
            if (stmt.init.type === "VariableDeclaration") {
              const initStmt = stmtMustAck(vfn, stmt.init, allowReturnAsync, depth + 1);
              if (initStmt.fall === null) return initStmt;
              pre = seqState(pre, initStmt.fall);
              thr = initStmt.thr;
            } else {
              const initExpr = exprMustAck(vfn, stmt.init, false, 0);
              thr = initExpr.thr;
              if (initExpr.normal === null) return { ...DEAD_ACK, thr };
              pre = initExpr.normal;
            }
          }
          if (stmt.test) {
            const test = exprMustAck(vfn, stmt.test, false, 0);
            thr = joinOptState(thr, seqOptState(pre, test.thr));
            if (test.normal === null) return { ...DEAD_ACK, thr };
            pre = seqState(pre, test.normal);
            if (s.staticTruthiness(stmt.test) === false) return { ...NO_ACK, fall: pre, thr };
          }
          const tv = stmt.test ? s.staticTruthiness(stmt.test) : true;
          const infinite = !stmt.test || tv === true;
          const body = prefixAck(pre, stmtMustAck(vfn, stmt.body, allowReturnAsync, depth + 1));
          const ownLabels = new Set<string>();
          for (let p = ctx.parent.get(stmt); p?.type === "LabeledStatement"; p = ctx.parent.get(p)) {
            if (p.label?.name) ownLabels.add(p.label.name);
          }
          if (stmt.update) {
            let toUpdate = joinOptState(body.fall, body.cont);
            for (const lbl of ownLabels) toUpdate = joinOptState(toUpdate, body.contLabels.get(lbl) ?? null);
            if (toUpdate !== null) {
              const update = exprMustAck(vfn, stmt.update, false);
              thr = joinOptState(thr, seqOptState(toUpdate, update.thr));
            }
          }
          return {
            ...body,
            fall: infinite ? body.brk : joinOptState(pre, body.brk),
            thr: joinOptState(thr, body.thr),
            brk: null,
            cont: null,
            contLabels: dropMapLabels(body.contLabels, ownLabels),
          };
        }
        if (stmt.type === "ForOfStatement" || stmt.type === "ForInStatement") {
          const rhs = exprMustAck(vfn, stmt.right, false, 0);
          if (rhs.normal === null) return { ...DEAD_ACK, thr: rhs.thr };
          if (stmt.type === "ForOfStatement" && s.isEmptyIterable(stmt.right)) return { ...NO_ACK, fall: rhs.normal, thr: rhs.thr };
          const body = prefixAck(rhs.normal, stmtMustAck(vfn, stmt.body, allowReturnAsync, depth + 1));
          const thr = joinOptState(joinOptState(rhs.thr, rhs.normal), body.thr);
          const ownLabels = new Set<string>();
          for (let p = ctx.parent.get(stmt); p?.type === "LabeledStatement"; p = ctx.parent.get(p)) {
            if (p.label?.name) ownLabels.add(p.label.name);
          }
          let fall: AckState | null = rhs.normal;
          if (stmt.type === "ForOfStatement" && !stmt.await && s.isNonEmptyIterable(stmt.right)) {
            fall = joinOptState(body.brk, joinOptState(body.fall, body.cont));
            for (const lbl of ownLabels) fall = joinOptState(fall, body.contLabels.get(lbl) ?? null);
          }
          return {
            ...body,
            fall,
            thr,
            brk: null,
            cont: null,
            contLabels: dropMapLabels(body.contLabels, ownLabels),
          };
        }
        if (stmt.type === "SwitchStatement") {
          const disc = exprMustAck(vfn, stmt.discriminant, false, 0);
          if (disc.normal === null) return { ...DEAD_ACK, thr: disc.thr };
          const sr = s.switchReachability(stmt);
          const cases = stmt.cases as N[];
          const entries: (AckState | null)[] = [];
          let tests = disc;
          for (const [i, c] of cases.entries()) {
            if (i >= sr.tested || tests.normal === null) break;
            if (!c.test) continue;
            tests = seqExpr(tests, exprMustAck(vfn, c.test, false));
            entries[i] = tests.normal;
          }
          if (sr.alwaysThrows) return { ...DEAD_ACK, thr: tests.thr ?? tests.normal };
          let exits: StmtAck = { ...DEAD_ACK, thr: tests.thr };
          for (const [i, c] of cases.entries()) {
            const entry = sr.canEnter[i] ? (c.test ? entries[i] ?? null : tests.normal) : null;
            const from = joinOptState(entry, exits.fall);
            if (from !== null) exits = joinAck({ ...exits, fall: null }, runSeq(c.consequent as N[], from));
          }
          const fall = joinOptState(exits.fall, sr.canSkipAll ? tests.normal : null);
          return { ...exits, fall: joinOptState(fall, exits.brk), brk: null };
        }
        return s.stmtMayThrow(stmt) ? { ...NO_ACK, thr: EMPTY_ACK } : NO_ACK;
      };
      const outAck = compute();
      memo.set(stmt, outAck);
      return outAck;
    };
    return { exprMustAck, stmtMustAck, summarizeFn };
  };
  const helperFns = [...visitedFns.values()].filter((v) => v.key !== null);
  for (const v of helperFns) fnState.set(v.key!, EMPTY_SUMMARY);
  const maxFixpointIters = Math.max(4, helperFns.length * 4 + 4);
  for (let iter = 0, changed = true; changed && iter < maxFixpointIters; iter++) {
    changed = false;
    const { summarizeFn } = createAckEvaluator();
    for (const vfn of helperFns) {
      const nextState = summarizeFn(vfn, vfn.fn, 0);
      const prevState = fnState.get(vfn.key!)!;
      if (!equalSummary(prevState, nextState)) {
        fnState.set(vfn.key!, nextState);
        changed = true;
      }
    }
  }
  const finalEval = createAckEvaluator();
  const isLoopAcked = (body: N, decl: Decl, settlesReturn: boolean, isForOf: boolean, fn?: N): boolean => {
    const rootVfn = visitedFns.get(null);
    if (!rootVfn) return false;
    const target = declKey(decl);
    if (settlesReturn) {
      if (!fn) return false;
      const summary = finalEval.summarizeFn(rootVfn, fn, 0);
      // A synchronous throw can abort the map before allSettled waits for any returned promises.
      if (
        !fn.async && summary.syncThr !== null && summary.normal !== null &&
        !summary.alwaysRejects && !summary.normal.handledSync.has(target)
      ) return false;
      const exits: AckState[] = [];
      if (summary.normal !== null && !summary.alwaysRejects) exits.push(summary.normal);
      if (summary.asyncRej !== null) exits.push(summary.asyncRej);
      if (!summary.exactRej && summary.normal !== null && summary.asyncRej === null) exits.push(summary.normal);
      return exits.length > 0 && exits.every((e) => e.handledAsync.has(target)) && exits.some((e) => e.someAsync.has(target));
    }
    if (isForOf || body.type === "BlockStatement") {
      const res = finalEval.stmtMustAck(rootVfn, body, false);
      const exits: AckState[] = [];
      for (const e of [res.fall, res.cont, res.brk, res.ret, ...res.brkLabels.values(), ...res.contLabels.values()]) {
        if (e !== null) exits.push(e);
      }
      return exits.length > 0 &&
        exits.every((e) => (isForOf ? e.handledAsync : e.handledSync).has(target)) &&
        exits.some((e) => (isForOf ? e.someAsync : e.someSync).has(target));
    }
    const exprRes = finalEval.exprMustAck(rootVfn, body, false, 0);
    return exprRes.normal !== null && exprRes.normal.handledSync.has(target) && exprRes.normal.someSync.has(target);
  };
  const returns = new Map<N, N | null>();
  for (const n of ctx.nodes) {
    if (n.type !== "ReturnStatement") continue;
    const fn = ctx.fnOf.get(n)?.node;
    if (!fn) continue;
    returns.set(fn, !returns.has(fn) && ctx.parent.get(n) === fn.body ? n : null);
  }
  /**
   * Follow each result path only through operations whose value for a duplicate we know. A callee's return
   * may reach a test at one of its direct call sites, and a local is followed only while it keeps the result.
   */
  const decisions = (start: N, paths: ResultPath[], method: string | null): Decision[] => {
    const found: Decision[] = [];
    const seen = new Map<N, Set<string>>();
    const inConsumer = (n: N) => {
      if (!within(n, root)) return false;
      for (let fn = ctx.fnOf.get(n); fn?.node && fn.node !== root; fn = fn.parent ?? undefined) {
        if (lexicalParts.has(fn.node)) return false;
      }
      return true;
    };
    const flow = (v: N, path: ResultPath, initial: ValueOnDuplicate, depth: number): void => {
      if (depth > CHAIN_MAX) return;
      const state = JSON.stringify([path, typeof initial, initial]);
      const visited = seen.get(v) ?? seen.set(v, new Set()).get(v)!;
      if (visited.has(state)) return;
      visited.add(state);
      let duplicate = initial;
      let cur = v;
      for (let p = ctx.parent.get(cur); p; cur = p, p = ctx.parent.get(p)) {
        if (p.type === "AwaitExpression" || unwrap(p) !== p) continue;
        if (p.type === "MemberExpression" && p.object === cur) {
          if (path.length > 0) {
            const member = memberName(p);
            if (member === null || !path[0]!.includes(member)) return;
            if (member === "0") duplicate = undefined;
            path = path.slice(1);
          } else if (p.optional && (duplicate === null || duplicate === undefined)) duplicate = undefined;
          else return;
          continue;
        }
        const isTest = (p.type === "IfStatement" || p.type === "ConditionalExpression") && p.test === cur ||
          p.type === "LogicalExpression" && p.left === cur && p.operator !== "??";
        if (isTest && path.length === 0) {
          found.push({ node: cur, duplicate: Boolean(duplicate), consumer: inConsumer(cur) });
          return;
        }
        if (p.type === "UnaryExpression" && p.operator === "!" && path.length === 0) {
          duplicate = !duplicate;
          continue;
        }
        if (p.type === "BinaryExpression" && path.length === 0) {
          const next = comparedOnDuplicate(p, cur, duplicate);
          if (next === undefined) return;
          duplicate = next;
          continue;
        }
        if (p.type === "VariableDeclarator" && p.init === cur) {
          for (const { id, rest, duplicate: bound } of boundThrough(p.id, path, duplicate)) {
            const decl = declarationOf(id, ctx);
            if (!decl || rewriteOf(id)) continue;
            for (const n of idents.get(id.name) ?? []) {
              if (n.start >= p.end && !namesOnly(ctx, n) && declarationOf(n, ctx) === decl) flow(n, rest, bound, depth + 1);
            }
          }
          return;
        }
        if (p.type === "ReturnStatement" || (p.type === "ArrowFunctionExpression" && p.body === cur)) {
          const fn = p.type === "ReturnStatement" ? ctx.fnOf.get(p)!.node : p;
          // A return inside a branch may not run for the duplicate. Only a single, unconditional return
          // (or an expression-bodied arrow) establishes the value observed at the call site.
          if (p.type === "ReturnStatement" && (!fn || returns.get(fn) !== p)) return;
          for (const c of (fn && callsTo.get(fn)) ?? []) flow(c, path, duplicate, depth + 1);
        }
        return;
      }
    };
    for (const path of paths) flow(start, path, method === "first" ? null : 0, 0);
    return found;
  };
  return {
    scope: out, unseen, isLoopAcked, decisions,
    roleOf: (ref, visit) => roleAt.get(visit)?.(ref),
  };
}

type MessageLoop = {
  variable: string | null;
  body: N;
  decl?: Decl;
  ackable: boolean;
  settlesReturn: boolean;
  isForOf: boolean;
  fn?: N;
};

/** Loops over the batch's messages: `for (const m of batch.messages)`, `batch.messages.forEach((m) => …)`. */
function messageLoops(
  ctx: Ctx,
  consumer: N,
  roleOf: (ref: N, visit: string | null) => Role | undefined,
): MessageLoop[] {
  const param = consumer.params[0]?.type === "AssignmentPattern" ? consumer.params[0].left : consumer.params[0];
  const batch = param?.type === "Identifier" ? param.name : null;
  const messagesProp = param?.type === "ObjectPattern" ? param.properties.find((p: N) => p.type === "Property" && keyName(p.key, p.computed) === "messages") : null;
  const messagesLocal = messagesProp?.value.type === "Identifier" ? messagesProp.value.name : null;
  const isMessages = (e: N) => {
    const x = unwrap(e);
    if (roleOf(x, null) === "messages") return true;
    if (x.type === "Identifier") return x.name === messagesLocal;
    const base = x.type === "MemberExpression" ? unwrap(x.object) : null;
    return memberName(x) === "messages" && base?.type === "Identifier" && base.name === batch;
  };
  const out: MessageLoop[] = [];
  for (const n of nodesWithin(ctx, consumer)) {
    if (n.type === "ForOfStatement" && isMessages(n.right)) {
      const v = n.left.type === "VariableDeclaration" ? n.left.declarations[0]?.id : n.left;
      if (v?.type === "Identifier") out.push({ variable: v.name, body: n.body, decl: declarationOf(v, ctx) ?? undefined, ackable: true, settlesReturn: false, isForOf: true });
      else out.push({ variable: null, body: n.body, ackable: false, settlesReturn: false, isForOf: true });
    } else if (n.type === "CallExpression") {
      const callee = unwrap(n.callee);
      const cb = n.arguments[0] ? unwrap(n.arguments[0]) : null;
      const method = callee.type === "MemberExpression" ? memberName(callee) : null;
      if (!method || !LOOP_METHODS.has(method) || !isMessages(callee.object) || !cb || !isFunction(cb)) continue;
      const settled = method !== "forEach" && isSettledPromiseArray(n, ctx, consumer);
      const ackable = !(cb.async && !settled) && cb.params[0]?.type === "Identifier";
      const firstParam = cb.params[0]?.type === "Identifier" ? cb.params[0] : null;
      out.push({
        variable: firstParam?.name ?? null,
        body: cb.body,
        ...(ackable && firstParam ? { decl: declarationOf(firstParam, ctx) ?? undefined } : {}),
        ackable,
        settlesReturn: settled,
        isForOf: false,
        fn: cb,
      });
    }
  }
  return out;
}

const isIdent = (e: N, name: string) => unwrap(e).type === "Identifier" && unwrap(e).name === name;

/** Every request must carry a key derived from its message, and any unseen calls must be its header plumbing. */
function sendsMessageKeys(
  ctx: Ctx,
  requests: Placed[],
  unseen: Placed[],
  roleOf: (ref: N, visit: string | null) => Role | undefined,
): boolean {
  const writes = writesOf(ctx);
  const same = (a: N, b: N) => declarationOf(a, ctx) === declarationOf(b, ctx);
  const initOf = (expr: N): N => {
    let n = unwrap(expr);
    const seen = new Set<N>();
    while (n.type === "Identifier" && !seen.has(n)) {
      seen.add(n);
      const site = declarationOf(n, ctx)?.site;
      if (site?.type !== "VariableDeclarator" || !site.init || site.id.type !== "Identifier" || site.end > n.start) break;
      if (ctx.parent.get(site)?.kind !== "const" || (writes.names.get(n.name) ?? []).some((w) => same(w.ref, n))) break;
      if (writes.members.some((w) => w.ref.name === n.name && same(w.ref, n))) break;
      n = unwrap(site.init);
    }
    return n;
  };
  const globalWrites = new Set(writes.members.flatMap(({ ref, member }) =>
    GLOBAL_OBJECTS.has(ref.name) && declarationOf(ref, ctx) === undefined ? [member] : []));
  const isNew = (e: N, name: string) => e.type === "NewExpression" && isIdent(e.callee, name) &&
    declarationOf(unwrap(e.callee), ctx) === undefined && !writes.names.has(name) && !globalWrites.has(name) && !globalWrites.has(null);
  const instance = (expr: N): N | null => {
    const v = initOf(expr);
    if (isNew(v, "Headers")) return v;
    if (memberName(v) !== "headers") return null;
    const req = initOf(v.object);
    return isNew(req, "Request") ? req : null;
  };
  const mutations = new Map<N, N[]>();
  for (const n of ctx.nodes) {
    if (n.type !== "CallExpression") continue;
    const callee = unwrap(n.callee);
    if (callee.type !== "MemberExpression") continue;
    const origin = instance(callee.object);
    if (origin) (mutations.get(origin) ?? mutations.set(origin, []).get(origin)!).push(n);
  }
  // Undefined means a known absent property, null means an object whose own properties cannot be established
  // or whose case-variant keys would both be appended to Headers.
  const prop = (expr: N | undefined, match: (name: string) => boolean): N | null | undefined => {
    if (!expr) return undefined;
    const obj = initOf(expr);
    if (obj.type !== "ObjectExpression") return null;
    const own = new Map<string, N | null>();
    for (const p of obj.properties as N[]) {
      const name = p.type === "Property" ? keyName(p.key, p.computed) : null;
      if (name === null) return null;
      own.set(name, p.kind === "init" && !p.method ? p.value : null);
    }
    let hit: N | null | undefined = undefined;
    let count = 0;
    for (const [name, value] of own) {
      if (!match(name)) continue;
      count++;
      if (count > 1) return null;
      hit = value;
    }
    return hit;
  };
  const isKey = (name: string) => /^idempotency-key$/i.test(name);
  const messageAt = (expr: N, visit: string | null): string | null => {
    const n = initOf(expr);
    if (roleOf(n, visit) !== "message") return null;
    const parts: string[] = [];
    let base = n;
    while (base.type === "MemberExpression") {
      const name = memberName(base);
      if (name === null || base.optional) return null;
      parts.unshift(name);
      if (parts.length > CHAIN_MAX) return null;
      base = initOf(base.object);
    }
    const decl = base.type === "Identifier" ? declarationOf(base, ctx) : undefined;
    return decl ? JSON.stringify([decl.site.start, base.name, ...parts]) : null;
  };
  const currentMessage = (request: N, visit: string | null) => {
    for (let n = ctx.parent.get(request); n; n = ctx.parent.get(n)) {
      if (n.type === "ForOfStatement" && within(request, n.body) && n.left.type === "VariableDeclaration") {
        const id = n.left.declarations[0]?.id;
        const message = id?.type === "Identifier" && messageAt(id, visit);
        if (message) return message;
      } else if (isFunction(n)) {
        const messages = (n.params as N[]).flatMap((p) => p.type === "Identifier" ? messageAt(p, visit) ?? [] : []);
        if (messages.length > 0) return messages.length === 1 ? messages[0]! : null;
      }
    }
    return null;
  };
  const originsOf = (expr: N, visit: string | null): Set<string> | null => {
    const seen = new Set<N>();
    const origins = new Set<string>();
    const pending = [expr];
    for (const value of pending) {
      if (pending.length > CHAIN_MAX) return null;
      const n = initOf(value);
      if (seen.has(n)) continue;
      seen.add(n);
      for (const part of nodesWithin(ctx, n)) {
        if (part.type !== "MemberExpression" && (part.type !== "Identifier" || namesOnly(ctx, part))) continue;
        const origin = messageAt(part, visit);
        if (origin) {
          origins.add(origin);
          continue;
        }
        if (roleOf(initOf(part), visit) === "message") return null;
        if (part.type === "MemberExpression" && part.computed && (roleOf(part.object, visit) === "messages" || roleOf(part.object, visit) === "batch")) return null;
        const role = roleOf(part, visit);
        if (role === "messages" || role === "batch") {
          const { cur, parent } = outerOf(part, ctx);
          const asMember = parent?.type === "MemberExpression" && parent.object === cur;
          if (!asMember) return null;
          if (role === "messages") {
            if (!messageAt(parent, visit)) return null;
            continue;
          }
          if (memberName(parent) === "queue" && !parent.optional) continue;
          const outer = outerOf(parent, ctx);
          if (roleOf(parent, visit) !== "messages" || outer.parent?.type !== "MemberExpression" || outer.parent.object !== outer.cur || !messageAt(outer.parent, visit)) return null;
          continue;
        }
        if (part.type === "Identifier" && initOf(part) !== part) pending.push(initOf(part));
      }
    }
    return origins;
  };
  const fixedBody = (n: N) => n.type === "Literal" && typeof n.value === "string" || n.type === "TemplateLiteral" && n.expressions.length === 0;
  const replacesBody = (n: N) => n.type === "Literal" && n.value !== null || n.type === "TemplateLiteral" ||
    n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||") && fixedBody(initOf(n.right));
  const plumbing = new Map<string | null, Set<N>>();
  const forRequest = ({ node, visit }: Placed) => {
    const used = new Set<N>();
    const sent = (call: N, depth: number, readBody = true): { url: N; bodies: N[] } | null => {
      if (!call.arguments[0] || depth > CHAIN_MAX) return null;
      const body = readBody ? prop(call.arguments[1], (name) => name === "body") : undefined;
      if (body === null) return null;
      const value = body && initOf(body);
      const inherits = !value || (value.type === "Literal" && value.value === null) ||
        (isIdent(value, "undefined") && declarationOf(value, ctx) === undefined) ||
        (value.type === "UnaryExpression" && value.operator === "void");
      const input = initOf(call.arguments[0]);
      const request = isNew(input, "Request");
      if (request) used.add(input);
      const payload = request ? sent(input, depth + 1, readBody && (inherits || !replacesBody(value!))) : { url: input, bodies: [] };
      if (payload && value && !inherits) payload.bodies.push(value);
      return payload;
    };
    const keyAt = (origin: N, boundary: N, key: N | null | undefined): N | null | undefined => {
      if (ctx.fnOf.get(origin) !== ctx.fnOf.get(boundary) || (origin.end > boundary.start && !within(origin, boundary))) return null;
      used.add(origin);
      for (const call of mutations.get(origin) ?? []) {
        if (call.start >= boundary.start) break;
        if (call.start < origin.end || ctx.fnOf.get(call) !== ctx.fnOf.get(boundary)) return null;
        const callee = unwrap(call.callee);
        const method = memberName(callee);
        const header = literalString(call.arguments[0]);
        if (method === "get" || method === "has") continue;
        if (method !== "set" && method !== "append" && method !== "delete" || header === null) return null;
        if (!isKey(header)) continue;
        const statement = outerOf(call, ctx).parent;
        if (statement?.type !== "ExpressionStatement" || !afterStatement(statement, boundary, ctx)) return null;
        used.add(call);
        if (method === "set") key = call.arguments[1] ?? null;
        else if (method === "delete") key = undefined;
        else key = key === undefined ? (call.arguments[1] ?? null) : null;
      }
      return key;
    };
    const fromHeaders = (expr: N | undefined, boundary: N, depth: number): N | null | undefined => {
      if (depth > CHAIN_MAX) return null;
      if (!expr) return undefined;
      const origin = instance(expr);
      if (!origin) return prop(expr, isKey);
      return isNew(origin, "Request")
        ? fromRequest(origin, boundary, depth + 1)
        : keyAt(origin, boundary, fromHeaders(origin.arguments[0], origin, depth + 1));
    };
    const fromRequest = (req: N, boundary: N, depth: number): N | null | undefined => {
      const headers = prop(req.arguments[1], (name) => name === "headers");
      if (headers === null || depth > CHAIN_MAX) return null;
      const input = req.arguments[0] ? initOf(req.arguments[0]) : null;
      const key = headers ? fromHeaders(headers, req, depth + 1)
        : input && isNew(input, "Request") ? fromRequest(input, req, depth + 1) : undefined;
      return keyAt(req, boundary, key);
    };
    const headers = prop(node.arguments[1], (name) => name === "headers");
    if (headers === null) return false;
    const payload = sent(node, 0);
    if (!payload) return false;
    const input = node.arguments[0] ? initOf(node.arguments[0]) : null;
    const requestKey = input && isNew(input, "Request") ? fromRequest(input, node, 0) : undefined;
    const key = headers ? fromHeaders(headers, node, 0) : requestKey;
    if (!key || ctx.fnOf.get(key) !== ctx.fnOf.get(node)) return false;
    const expr = initOf(key);
    if (expr.type !== "MemberExpression") return false;
    const member = memberName(expr);
    const base = initOf(expr.object);
    // The actual ID or a direct application key in the body is evidence. Accessing part of that value is not.
    const message = memberName(base) === "body" && (member === "id" || member === "key")
      ? messageAt(base.object, visit) : member === "id" ? messageAt(base, visit) : null;
    if (!message) return false;
    const origins = originsOf(payload.url, visit);
    if (!origins) return false;
    for (const body of payload.bodies) {
      const bodyOrigins = originsOf(body, visit);
      if (!bodyOrigins || (bodyOrigins.size === 0 && !fixedBody(body))) return false;
      for (const origin of bodyOrigins) origins.add(origin);
    }
    const matches = origins.size === 0 ? currentMessage(node, visit) === message : origins.size === 1 && origins.has(message);
    if (!matches) return false;
    const examined = plumbing.get(visit) ?? plumbing.set(visit, new Set()).get(visit)!;
    for (const n of used) examined.add(n);
    return true;
  };
  return requests.every(forRequest) && unseen.every(({ node, visit }) => plumbing.get(visit)?.has(node));
}

/** `queue.consumer`: what the queue handler does per batch (spec §8.1, §9.3). */
export function consumerDrafts(ctx: Ctx, kv: KvOp[], stmts: D1Stmt[], notes: NotExamined): Draft[] {
  const handler = ctx.handlers.get("queue");
  if (!handler) return [];
  // Null for `queue: importedHandler`, `queue: worker.queue` and the like: the consumer's body is not in this file.
  const consumer = handler.fn;
  const fn = consumer ? unitName(ctx.fnOf.get(consumer)!) : "queue";
  const effectOf = effectsByCall(ctx, kv, stmts);
  // Each call that runs one statement, with whether that run's result is checked; a batch runs several and is no claim.
  const runOf = new Map<N, { s: D1Stmt; checked: boolean }>();
  for (const s of stmts) {
    for (const r of s.runs) if (memberName(unwrap(r.node.callee)) !== "batch") runOf.set(r.node, { s, checked: r.checked });
  }
  const { scope, unseen, isLoopAcked, decisions, roleOf } = consumer
    ? reach(ctx, consumer, effectOf, new Set(stmts.filter((s) => s.executionUnseen).map((s) => s.call)))
    : { scope: [] as Placed[], unseen: [] as Placed[], isLoopAcked: () => false, decisions: () => [] as Decision[], roleOf: () => undefined };
  if (handler.wrapper) unseen.push({ node: handler.wrapper, at: -1, visit: null });
  const partial = !consumer || unseen.length > 0;
  // An empty effect list from a partial scan does not establish that the consumer has no effects.
  if (partial) notes.push({ item: `${ctx.path}#${fn}`.slice(0, 300), reason: "other" });
  for (const node of new Set(unseen.map(({ node }) => node))) notes.push({ item: spot(ctx, node), reason: "other" });
  const effects = scope.flatMap((place) => {
    const e = place.effect;
    return e ? [{ ...place, e }] : [];
  });
  const loops = consumer ? messageLoops(ctx, consumer, roleOf) : [];
  const own = consumer ? nodesWithin(ctx, consumer) : [];
  const inLoop = (l: { variable: string; body: N }, pred: (n: N, variable: string) => boolean) => own.some((n) => within(n, l.body) && pred(n, l.variable));

  // A dedup key claimed first: an insert run with its result checked, so a duplicate can skip what follows. An
  // unchecked insert does not stop the effects after it, and one that overwrites on conflict claims nothing.
  const isClaim = (r: { s: D1Stmt; checked: boolean } | undefined) => !!r && r.checked && r.s.shape.op === "insert" && (!r.s.shape.onConflict || r.s.shape.ignoresDuplicate);
  const claims = effects.filter((x) => isClaim(runOf.get(x.node)));
  const other = effects.filter((x) => !isClaim(runOf.get(x.node)));
  const firstOther = other.reduce((at, x) => Math.min(at, x.at), Infinity);
  const anchors = new Map(scope.flatMap(({ node, visit }) => visit === null && CALLS.has(node.type) ? [[node.start, node] as const] : []));
  const decided = new Map<N, Decision[]>();
  const guarded = (x: Placed): boolean => {
    if (x.at > firstOther) return false;
    let all = decided.get(x.node);
    if (!all) {
      const method = memberName(unwrap(x.node.callee));
      const paths = resultPaths(method, runOf.get(x.node)!.s.shape.returning);
      decided.set(x.node, (all = decisions(x.node, paths, method)));
    }
    const fn = ctx.fnOf.get(x.node);
    return all.some(({ node, duplicate, consumer }) => {
      if (consumer ? node.end < x.at : !x.visit || ctx.fnOf.get(node) !== fn || node.end <= x.node.start) return false;
      const protects = (p: Placed) => {
        if (!consumer && (p.at !== x.at || p.visit !== x.visit || ctx.fnOf.get(p.node) !== fn)) return false;
        const effect = consumer && p.visit !== null ? anchors.get(p.at) : p.node;
        return !!effect && skipsEffect(node, duplicate, effect, ctx);
      };
      return other.every(protects) && unseen.every(protects);
    });
  };
  const signals = new Set<DedupSignal>();
  if (firstOther < Infinity && claims.some(guarded)) signals.add("dedup_key_before_effect");
  // ON CONFLICT DO NOTHING or INSERT OR IGNORE skips a duplicate. It guards other effects only as a claim made before
  // one that was seen; unchecked, it counts only when such inserts are all the consumer does, which a consumer not
  // followed to the end cannot show. An upsert skips nothing.
  const ignoring = effects.filter((x) => runOf.get(x.node)?.s.shape.ignoresDuplicate);
  const onlyIgnoring = !partial && ignoring.length > 0 && ignoring.length === effects.length;
  if (onlyIgnoring || (firstOther < Infinity && ignoring.some((x) => claims.includes(x) && guarded(x)))) signals.add("on_conflict");
  const covered = signals.has("dedup_key_before_effect") ? other : effects;
  if (covered.length > 0 && covered.every((p) => p.e === "external_fetch") && sendsMessageKeys(ctx, covered, unseen, roleOf)) signals.add("idempotency_header");
  // Weak: message IDs change when a producer sends the same notice twice (spec §8.1).
  if (loops.some((l) => l.ackable && l.variable !== null && inLoop({ variable: l.variable, body: l.body }, (n, v) => n.type === "MemberExpression" && memberName(n) === "id" && isIdent(n.object, v)))) {
    signals.add("message_id_check");
  }
  // An ack counts only when every loop that reaches an effect (by where the effect runs, so helpers count) or a call
  // that was not followed (its effects are unknown but run in that loop) acks its message (spec §9.3).
  const inBody = (l: { body: N }, at: number) => at >= l.body.start && at < l.body.end;
  const loopAck = (l: MessageLoop) =>
    l.ackable && l.decl !== undefined && isLoopAcked(l.body, l.decl, l.settlesReturn, l.isForOf, l.fn);
  const effectLoops = loops.filter((l) => effects.some((x) => inBody(l, x.at)) || unseen.some((u) => inBody(l, u.at)));
  const acks = effectLoops.length > 0 && effectLoops.every(loopAck);
  return [
    {
      symbol: fn,
      at: handler.at.start,
      fact: {
        kind: "queue.consumer",
        fn,
        side_effects: SIDE_EFFECTS.filter((k) => effects.some((x) => x.e === k)),
        per_message_ack: acks,
        dedup_signals: SIGNALS.filter((s) => signals.has(s)),
        complete: !partial,
        loc: locAt(ctx, handler.at.start),
      },
    },
  ];
}
