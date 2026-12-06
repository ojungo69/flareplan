import type { DedupSignal, SideEffect } from "../../../core/schema/code.ts";
import {
  bindingCall,
  bindingOf,
  boundNames,
  type Ctx,
  declarationOf,
  declaredIn,
  type Draft,
  isEnvRoot,
  isFunction,
  keyName,
  locAt,
  memberName,
  type N,
  type NotExamined,
  nodesWithin,
  outerOf,
  topLevel,
  unitName,
  unwrap,
  within,
} from "../ast.ts";
import type { D1Stmt } from "./d1.ts";
import { isGlobalFetch } from "./handlers.ts";
import type { KvOp } from "./kv.ts";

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
  // A statement writes where it runs; one whose runs are not seen (handed to other code) writes where it is prepared.
  for (const s of stmts) if (s.shape.op !== "select") for (const r of s.runs.length > 0 ? s.runs : [{ node: s.call }]) out.set(r.node, "d1_write");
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

/** Function-valued members by name: methods, class fields and object properties holding a function. */
function methodsOf(members: N[], functions: ReadonlyMap<string, N>): Map<string, N> {
  const out = new Map<string, N>();
  for (const m of members) {
    // A getter runs when the member is read: calling the member calls what the getter returns, not the getter.
    if (m.kind === "get" || m.kind === "set") continue;
    const name = m.type === "MethodDefinition" || m.type === "PropertyDefinition" || m.type === "Property" ? keyName(m.key, m.computed) : null;
    const value = m.value ? unwrap(m.value) : null;
    // `{ handle }` and `{ handle: handleFn }` name a top-level function.
    const fn = value?.type === "Identifier" ? functions.get(value.name) : value;
    if (name !== null && isFunction(fn)) out.set(name, fn);
  }
  return out;
}

/** Methods of the class or object literal holding `fn`, so `this.process(m)` can be followed. */
function siblingMethods(ctx: Ctx, fn: N, functions: ReadonlyMap<string, N>): Map<string, N> {
  const body = ctx.parent.get(ctx.parent.get(fn) ?? fn);
  return methodsOf(body?.type === "ClassBody" ? body.body : body?.type === "ObjectExpression" ? body.properties : [], functions);
}

/** A value written to a name or a member after its declaration; `value` is null when what is written is not seen. */
type Write = { at: N; value: N | null };
const SETS = new Set(["=", "||=", "&&=", "??="]);
// Object.assign(o, …), Object.defineProperty(o, …), Reflect.set(o, …): members of `o` set to values not followed.
const DEFINES = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

/**
 * What the file writes after declarations: `x = v`, `x ??= v`, `[x] = list`, `for (x of list)` and a default `x = v`
 * in a pattern under `x`; `o.k = v`, `o.k.j = v` and Object.assign(o, …) under `o` (`this` too), with `k` the member
 * of `o` that changes. Arithmetic (`x += 1`, `x++`) leaves a number or a string, so it is not listed.
 */
function writesOf(ctx: Ctx): { names: Map<string, Write[]>; members: Map<string, (Write & { key: string | null })[]> } {
  const names = new Map<string, Write[]>();
  const members = new Map<string, (Write & { key: string | null })[]>();
  const add = <T>(map: Map<string, T[]>, k: string, w: T) => {
    const list = map.get(k);
    if (list) list.push(w);
    else map.set(k, [w]);
  };
  const toMember = (target: N, at: N, value: N | null) => {
    let e = unwrap(target);
    let key: string | null = null;
    while (e.type === "MemberExpression") {
      key = memberName(e);
      e = unwrap(e.object);
    }
    const root = e.type === "Identifier" ? e.name : e.type === "ThisExpression" ? "this" : null;
    if (root !== null) add(members, root, { at, value, key });
  };
  const to = (target: N, at: N, value: N | null) => {
    const t = unwrap(target);
    if (t.type === "MemberExpression") toMember(t, at, value);
    else for (const name of boundNames(t)) add(names, name, { at, value });
  };
  for (const n of ctx.nodes) {
    if (n.type === "AssignmentExpression" && SETS.has(n.operator)) to(n.left, n, n.right);
    else if (n.type === "AssignmentPattern") to(n.left, n, n.right);
    else if (n.type === "ForOfStatement" && n.left.type !== "VariableDeclaration") to(n.left, n, n.right);
    else if (n.type === "CallExpression" && n.arguments[0]) {
      const callee = unwrap(n.callee);
      const base = callee.type === "MemberExpression" ? unwrap(callee.object) : null;
      if (base?.type === "Identifier" && (base.name === "Object" || base.name === "Reflect") && DEFINES.has(memberName(callee) ?? "")) toMember(n.arguments[0], n, null);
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

/** Plain data written in place, which holds no code: a literal, a string or number however made, or a literal of these. */
function isData(a: N): boolean {
  const x = unwrap(a);
  if (x.type === "ObjectExpression") return x.properties.every((p: N) => p.type === "Property" && p.kind === "init" && !p.method && isData(p.value));
  if (x.type === "ArrayExpression") return x.elements.every((e: N | null) => !e || (e.type !== "SpreadElement" && isData(e)));
  return ["Literal", "TemplateLiteral", "BinaryExpression", "UnaryExpression", "UpdateExpression"].includes(x.type);
}

/** Whether a part of a top-level object literal (`CONFIG.retries`) is written there as a primitive, which no call changes. */
function primitivePart(program: N, part: N): boolean {
  const keys: (string | null)[] = [];
  let x = unwrap(part);
  for (; x.type === "MemberExpression"; x = unwrap(x.object)) keys.unshift(memberName(x));
  let v: N | null = x.type === "Identifier" ? topLevel(program, x.name) : null;
  for (const k of keys) {
    const props: N[] = v?.type === "ObjectExpression" ? v.properties : [];
    // The last property of that name wins, unless a spread after it may set the name again.
    const i = props.findLastIndex((p) => p.type === "Property" && keyName(p.key, p.computed) === k);
    v = k !== null && i !== -1 && !props.slice(i + 1).some((p) => p.type === "SpreadElement") ? unwrap(props[i]!.value) : null;
  }
  return keys.length > 0 && !!v && ["Literal", "TemplateLiteral", "BinaryExpression", "UnaryExpression", "UpdateExpression"].includes(v.type);
}

/** Whether an identifier only names something (a key, a member, a label, a type, what a declaration or pattern binds) rather than reads a value. */
function namesOnly(ctx: Ctx, id: N): boolean {
  const p = ctx.parent.get(id);
  if (!p) return true;
  if (p.type === "MemberExpression" || p.type === "MetaProperty") return p.property === id && !p.computed;
  if (p.key === id && p.value !== id) return !p.computed;
  // A type, or a TS declaration's name; not the value a TS wrapper, `export =` or an enum member's initialiser reads.
  if (p.type.startsWith("TS") && unwrap(p) === p) return p.expression !== id && p.initializer !== id;
  if (p.type === "AssignmentPattern") return p.left === id;
  if (p.type === "Property") return ctx.parent.get(p)?.type === "ObjectPattern";
  if (p.type === "ExportSpecifier") return p.local !== id;
  if (p.type === "ClassDeclaration" || p.type === "ClassExpression") return p.id === id;
  if (p.type === "ForOfStatement" || p.type === "ForInStatement") return p.left === id;
  if (["ArrayPattern", "RestElement", "CatchClause", "LabeledStatement", "BreakStatement", "ContinueStatement"].includes(p.type) || p.type.startsWith("Import")) return true;
  // A function's name or parameter, not its expression body.
  return isFunction(p) && p.body !== id;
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

/** The names a pattern binds through the members `keep` allows: `r`, `{ meta }`, `{ meta: { changes: c } }`. */
function boundThrough(p: N, keep: (member: string | null) => boolean): N[] {
  if (p.type === "Identifier") return [p];
  if (p.type === "AssignmentPattern") return boundThrough(p.left, keep);
  if (p.type === "ArrayPattern") return p.elements.flatMap((e: N | null) => (e && e.type !== "RestElement" ? boundThrough(e, keep) : []));
  if (p.type !== "ObjectPattern") return [];
  return p.properties.flatMap((q: N) => (q.type === "Property" && keep(keyName(q.key, q.computed)) ? boundThrough(q.value, keep) : []));
}

// Statements whose test decides what runs next (`?:`, `&&`, `||` and `??` are told apart in decisions).
const TESTS = new Set(["IfStatement", "WhileStatement", "DoWhileStatement", "ForStatement", "SwitchCase"]);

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
    if (p.type === "ReturnStatement") return true;
    if (p.type === "ArrowFunctionExpression") return p.body === c;
    if (unwrap(p) === p && !["ObjectExpression", "ArrayExpression", "SpreadElement"].includes(p.type) && !(p.type === "Property" && p.value === c)) return false;
  }
  return false;
}

// Globals whose calls stay inside the Worker (`fetch` leaves it, and is counted as an effect where it is called).
// `globalThis` is left out: `globalThis.x(m)` would count as seen, though any code may have set `x`.
const GLOBALS = new Set([
  ...["Array", "ArrayBuffer", "AbortController", "Blob", "BigInt", "Boolean", "DataView", "Date", "Error", "FormData", "Headers", "Infinity", "Intl"],
  ...["JSON", "Map", "Math", "NaN", "Number", "Object", "Promise", "RangeError", "Reflect", "RegExp", "Request", "Response", "Set", "String"],
  ...["Symbol", "TextDecoder", "TextEncoder", "TypeError", "URL", "URLSearchParams", "Uint8Array", "WeakMap", "WeakSet", "atob", "btoa"],
  ...["clearTimeout", "console", "crypto", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "fetch", "isFinite"],
  ...["isNaN", "parseFloat", "parseInt", "queueMicrotask", "scheduler", "setTimeout", "structuredClone", "undefined"],
]);
// Global functions that only convert their arguments: a function handed to one is never run.
const CONVERSIONS = new Set([
  ...["String", "Number", "Boolean", "BigInt", "isNaN", "isFinite", "parseInt", "parseFloat"],
  ...["encodeURI", "encodeURIComponent", "decodeURI", "decodeURIComponent", "atob", "btoa"],
]);
// Global constructors that run what they are given (a Promise's executor) or keep it, so that a function handed to
// one may run later through what it builds: `new Map([["email", handle]])` then `map.forEach((f) => f(m))`.
const KEEPS = new Set(["Promise", "Map", "Set", "WeakMap", "WeakSet", "Array", "Object"]);
// Methods of a D1 prepared statement: each takes data.
const STATEMENT_METHODS = new Set(["bind", "run", "first", "all", "raw"]);
// Binding kinds whose calls are all modelled: an effect counted by effectsByCall, or a read.
const MODELLED = new Set(["kv", "d1", "r2", "queue_producer", "durable_object", "var"]);
const CALLS = new Set(["CallExpression", "NewExpression", "TaggedTemplateExpression"]);
// Methods of built-in values that neither keep nor run what they are given: a call to one changes nothing.
const READS = new Set(["get", "has", "includes", "indexOf", "lastIndexOf", "at", "slice", "join", "keys", "values", "entries", "toString"]);
// Values with no methods of the program's own making (a function declared or written in place is examined where it
// stands). Anything else not handled by name (`this`, `import(…)`, `import.meta`, a class, a sequence) is not known,
// so a call on it makes the consumer partial.
const PLAIN_VALUES = new Set(["Literal", "TemplateLiteral", "BinaryExpression", "UnaryExpression", "UpdateExpression", "FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"]);
// Links of a value followed (members, calls, initialisers) before it counts as unknown; also bounds the recursion.
const CHAIN_MAX = 100;

/** `part`: a function written in place in the scope that runs where it is called (see runsInPlace), read in that scope. */
type Target = { fn: N; given: Set<string>; part?: boolean };
/** A name bound in a scanned function: where it is visible, what it was set from, and whether it is known whatever that is. */
type Bound = { scope: N; from: N | null; known: boolean };

/** The values a function hands out: its expression body, or the argument of each `return` of its own, and of each `yield` of a generator. */
function returned(ctx: Ctx, fn: N): N[] {
  if (fn.body?.type !== "BlockStatement") return fn.body ? [fn.body] : [];
  const out = (n: N) => n.type === "ReturnStatement" || (n.type === "YieldExpression" && fn.generator);
  return nodesWithin(ctx, fn.body).flatMap((n) => (out(n) && n.argument && ctx.fnOf.get(n)?.node === fn ? [n.argument] : []));
}

/**
 * The consumer's nodes plus those of the same-file functions and methods it calls, each with the position in the
 * consumer where it runs. Any call whose target is not seen (imported code, an unknown `this.x()`, a method of an
 * object of unknown origin, a binding kind whose effects are not modelled) makes the consumer partial, so a part
 * never examined does not read as "no side effects"; `unseen` holds the positions where such code runs, and `hidden`
 * the calls counted as effects that run on something else here. `known` holds names whose values come from examined
 * code: the batch, the execution context, parameters given such values.
 */
function reach(
  ctx: Ctx,
  root: N,
  effectOf: Map<N, SideEffect>,
  known: Set<string>,
): { scope: { node: N; at: number }[]; unseen: number[]; hidden: Set<N>; decisions: (start: N, keep: (member: string | null) => boolean) => number[] } {
  const out: { node: N; at: number }[] = [];
  const hidden = new Set<N>();
  const writes = writesOf(ctx);
  // The member writes each node makes, so a visit checks them as it walks its nodes.
  const memberWrites = new Map<N, Write[]>();
  for (const list of writes.members.values()) for (const w of list) memberWrites.set(w.at, [...(memberWrites.get(w.at) ?? []), w]);
  // Top-level functions never set again: a call to one of them runs that function.
  const functions = new Map([...ctx.functions].filter(([name]) => !writes.names.has(name)));
  const methods = siblingMethods(ctx, root, functions);
  const program = ctx.nodes[0]!;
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
  // Whether a reference may change a top-level value (see changes): the same seen from any scope it is outside.
  const changing = new Map<N, boolean>();
  const unseen: number[] = [];
  // A same-file function the way a call runs it: the function, and which of its parameters get known values.
  const keyOf = (t: Target) => `${ctx.index.get(t.fn)}\0${[...t.given].sort().join("\0")}`;
  // Whether all a same-file function returns is known, by keyOf (returnsPlain).
  const returns = new Map<string, boolean>();
  /**
   * What function `f` holds and knows: its nodes, the names bound in it, and what can be told about the values in it.
   * `names` are the parameters of `f` given known values.
   */
  const scopeOf = (f: N, names: Set<string>) => {
    const nodes = nodesWithin(ctx, f);
    // Each name bound in here (a parameter, a local, a caught error), with where it is visible and what it was set from:
    // a reference means the innermost one around it, so it never reads as a same-named top-level function, value,
    // import or global, and a local of a callback or a block says nothing about the same name outside it.
    const bound = new Map<string, Bound[]>();
    const bind = (name: string, b: Bound) => bound.set(name, [...(bound.get(name) ?? []), b]);
    for (const n of nodes) {
      if (n.type === "VariableDeclarator") {
        const decl = ctx.parent.get(n)!;
        const loop = ctx.parent.get(decl)!;
        // A for-of variable is an element of what it iterates.
        const from = n.init ?? (loop.type === "ForOfStatement" || loop.type === "ForInStatement" ? loop.right : null);
        for (const name of boundNames(n.id)) bind(name, { scope: declaredIn(decl, ctx), from, known: false });
      } else if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id && n !== f) bind(n.id.name, { scope: declaredIn(n, ctx), from: n, known: false });
      // A caught error, and the parameters of a callback: values from code that is examined on its own.
      else if (n.type === "CatchClause") for (const name of boundNames(n.param)) bind(name, { scope: n, from: null, known: true });
      else if (isFunction(n)) {
        // A named function expression sees its own name.
        if (n.type === "FunctionExpression" && n.id) bind(n.id.name, { scope: n, from: n, known: false });
        const callback = n !== f && ["CallExpression", "NewExpression"].includes(ctx.parent.get(n)?.type ?? "");
        for (const name of n.params.flatMap(boundNames)) bind(name, { scope: n, from: null, known: callback || (n === f && names.has(name)) });
      }
    }
    // Functions written in place here that run where they are called, not where they stand (see runsInPlace).
    // shortcut: their parameters are never known (a same-file function's get what each call gives), so a call on one
    // (`m.ack()` in `const handle = (m) => …`) is not seen; give them what their calls pass if consumers keep handlers so.
    const parts = new Set(nodes.filter((n) => n !== f && isFunction(n) && !runsInPlace(ctx, n) && !handedBack(n)));
    /** The binding in here a reference sees, or null when its name is bound outside `f`. */
    const resolved = new Map<N, Bound | null>();
    const resolve = (ref: N): Bound | null => {
      const done = resolved.get(ref);
      if (done !== undefined) return done;
      let best: Bound | null = null;
      let twice = false;
      for (const b of bound.get(ref.name) ?? []) {
        if (!within(ref, b.scope)) continue;
        if (best && b.scope === best.scope) twice = true;
        else if (!best || within(b.scope, best.scope)) [best, twice] = [b, false];
      }
      // Bound twice in one scope (a parameter and a `var`, two `var`s): which value it holds is not known.
      const out = best && twice ? { ...best, from: null, known: false } : best;
      resolved.set(ref, out);
      return out;
    };
    /** A global that neither the file (in any shape, see topNames) nor this function binds again under its name. */
    const isGlobal = (ref: N) => GLOBALS.has(ref.name) && !resolve(ref) && !tops.has(ref.name);
    /**
     * ast.ts tells the env (`env`) and a binding alias (`const kv = env.KV`) by name. A name bound in here to anything
     * else (`const env = client` in a block), or set to anything else after its declaration (`env = client`,
     * `kv ??= client`, a default `{ KV = client } = env` or `(m, env = client)`), hides them: it may hold that value,
     * never read as the env or a binding.
     */
    const hides = (e: N): boolean => {
      let x = unwrap(e);
      while (x.type === "MemberExpression") x = unwrap(x.object);
      if (x.type !== "Identifier") return false;
      const other = (v: N | null) => !v || (!bindingOf(v, ctx.fnOf.get(v)!) && !isEnvRoot(v, ctx.fnOf.get(v)!));
      const from = resolve(x)?.from;
      return (!!from && other(from)) || rewrites(x, writes.names).some((w) => other(w.value));
    };
    /** A call on a binding (see bindingCall), unless a name bound in here hides the binding's alias. */
    const callOn = (n: N) => {
      const callee = n.type === "CallExpression" ? unwrap(n.callee) : null;
      return callee?.type === "MemberExpression" && hides(callee.object) ? null : bindingCall(n, ctx);
    };
    /**
     * Whether `fn` has a parameter ast.ts reads as the env by its name (`env`, one typed `…Env`) that the call gives
     * anything but the env: under that name the callee's calls would pass for the env's. `whole`: `args` are all the
     * call gives (not so for `apply` with a list other than an array literal). A parameter left out holds its default;
     * with `rest` (a callback) it holds what the call that runs it passes, which matters only if the function reads it.
     */
    const envMisfit = (fn: N, args: N[], skip: number, whole: boolean, rest = false): boolean => {
      const spread = args.findIndex((a) => a.type === "SpreadElement");
      return fn.params.some((p: N, i: number) => {
        const id = p.type === "AssignmentPattern" ? p.left : p;
        if (i < skip || id.type !== "Identifier" || !isEnvRoot(id, ctx.fnOf.get(id)!)) return false;
        if (!whole || (spread !== -1 && i - skip >= spread)) return true;
        const a = args[i - skip];
        if (a !== undefined) return hides(a) || !isEnvRoot(a, ctx.fnOf.get(a)!);
        if (rest) return nodesWithin(ctx, fn.body).some((n) => n.type === "Identifier" && n.name === id.name && !namesOnly(ctx, n));
        return p.type === "AssignmentPattern" && !isEnvRoot(p.right, ctx.fnOf.get(p.right)!);
      });
    };
    /**
     * The writes that may change what a name holds here: for a name bound in here (a local, a parameter), those made
     * where its binding is visible, since a same-named one elsewhere is another variable; for any other name, every
     * write in the file.
     */
    const rewrites = <W extends Write>(ref: N, map: Map<string, W[]>): W[] => {
      const all = map.get(ref.name) ?? [];
      const b = resolve(ref);
      return b ? all.filter((w) => within(w.at, b.scope)) : all;
    };
    /**
     * Whether what is written to a name, or to its members, after its declaration is known and holds no code a call
     * through it would run unseen. A write made in another scope cannot be read here, so it is not known. Memoised by
     * binding like isKnown by node, so a name written and read many times in a generated file stays linear.
     */
    const writtenMemo = new Map<Bound | string, boolean>();
    const writtenKnown = (ref: N, depth: number): boolean => {
      const key = resolve(ref) ?? ref.name;
      const done = writtenMemo.get(key);
      if (done !== undefined) return done;
      writtenMemo.set(key, false);
      const all = [...rewrites(ref, writes.names), ...rewrites(ref, writes.members)];
      const ok = all.every((w) => within(w.at, f) && w.value !== null && stored(w.value, depth + 1));
      writtenMemo.set(key, ok);
      return ok;
    };
    // Per node: a value met again while it is worked out (a cycle) counts as not known, which is safe; the memo also
    // keeps a chain of locals that each name the one before twice from taking exponential time (Review Focus 2).
    const memo = new Map<N, boolean>();
    /** Whether a value comes from examined code, so calling its methods hides nothing. */
    const isKnown = (expr: N, depth = 0): boolean => {
      const done = memo.get(expr);
      if (done !== undefined) return done;
      memo.set(expr, false);
      const ok = knownNow(expr, depth);
      memo.set(expr, ok);
      return ok;
    };
    const knownNow = (expr: N, depth: number): boolean => {
      let e = unwrap(expr);
      while (e.type === "AwaitExpression") e = unwrap(e.argument);
      if (depth > CHAIN_MAX) return false;
      const fn = ctx.fnOf.get(e)!;
      const hidden = hides(e);
      const b = hidden ? null : bindingOf(e, fn);
      if (b) return MODELLED.has(ctx.kinds.get(b.name) ?? "");
      if (!hidden && isEnvRoot(e, fn)) return true;
      if (e.type === "Identifier") {
        if (!writtenKnown(e, depth)) return false;
        const local = resolve(e);
        if (local) return local.known || (!!local.from && isKnown(local.from, depth + 1));
        if (functions.has(e.name)) return true;
        if (ctx.imported.has(e.name)) return false;
        // A top-level value is known as written only when no code outside this scope may change it (changedOutside); a
        // top-level name topLevel() does not resolve (a destructured one, a namespace) is not known, even a global's.
        const top = topLevel(program, e.name);
        if (top) return top.type !== "ClassDeclaration" && (PLAIN_VALUES.has(top.type) || !changedOutside(e.name)) && isKnown(top, depth + 1);
        return !tops.has(e.name) && GLOBALS.has(e.name);
      }
      if (e.type === "MemberExpression") return isKnown(e.object, depth + 1);
      if (CALLS.has(e.type)) {
        // A call outside this scope (`const client = createClient(url)` at module level) is never visited: neither the
        // function it runs nor what it is given. Its value is known only from a seen call that is given no code.
        const inside = within(e, f);
        const t = targetOf(e, depth + 1);
        if (t === null) return false;
        // A call gives what its function returns: a same-file function's result is read in that function, and one
        // written in place here in this scope.
        if (t !== "seen") return inside && (t.part ? returned(ctx, t.fn).every((v) => stored(v, depth + 1)) : returnsPlain(t, depth + 1));
        const args: N[] = e.type === "TaggedTemplateExpression" ? e.quasi.expressions : e.arguments;
        if (!inside && !args.every((a) => stored(a, depth + 1))) return false;
        // What a function given here returns may come back through the call (`map`, `then`, `reduce`, Array.from); a
        // call whose effect is counted, or one that takes only data (see takesData), runs nothing it is given.
        const runsNone = effectOf.has(e) || (e.type !== "TaggedTemplateExpression" && takesData(e));
        if (inside && !runsNone && !args.every((a) => returnsKnown(a, depth + 1))) return false;
        // A function declared or written in place here is among these nodes: its result is read in this scope.
        const callee = e.type === "CallExpression" ? unwrap(e.callee) : null;
        const local = callee?.type === "Identifier" ? resolve(callee)?.from : callee;
        const inner = local ? unwrap(local) : null;
        return !isFunction(inner) || returned(ctx, inner).every((v) => stored(v, depth + 1));
      }
      if (e.type === "LogicalExpression") return isKnown(e.left, depth + 1) && isKnown(e.right, depth + 1);
      if (e.type === "ConditionalExpression") return isKnown(e.consequent, depth + 1) && isKnown(e.alternate, depth + 1);
      // A call through a container runs what it holds: a getter or setter runs unseen, and so does a function kept in it.
      if (e.type === "ObjectExpression") {
        return e.properties.every((p: N) => (p.type === "SpreadElement" ? stored(p.argument, depth + 1) : p.kind === "init" && stored(p.value, depth + 1)));
      }
      if (e.type === "ArrayExpression") return e.elements.every((x: N | null) => !x || stored(x.type === "SpreadElement" ? x.argument : x, depth + 1));
      return PLAIN_VALUES.has(e.type);
    };
    /**
     * Known under any name. The env or a binding is not: renamed (a parameter, an object field) its calls are no
     * longer recognised as binding calls. A var is a string.
     */
    const plain = (e: N, depth = 0): boolean => {
      const fn = ctx.fnOf.get(e)!;
      if (hides(e)) return isKnown(e, depth);
      const b = bindingOf(e, fn);
      if (b) return ctx.kinds.get(b.name) === "var";
      return !isEnvRoot(e, fn) && isKnown(e, depth);
    };
    /**
     * Code a call through a container, a variable or a returned value would run without this scan following it there:
     * a same-file function named (`[handle]`, `return handle`), one written in place here that runs where it is
     * called (`[async (m) => …]`, see runsInPlace), or one written in place outside this scope (a top-level table of
     * arrows). One that runs in place here is among these nodes, examined where it stands.
     */
    const holdsCode = (x: N): boolean =>
      leavesOf(x).some((v) => {
        const cbs = callbacksOf(v);
        return cbs === null || cbs.length > 0 || (isFunction(v) && !within(v, f));
      });
    /**
     * Whether what a function handed over as `arg` returns is known, on any side of a conditional: one written in
     * place, or one callbacksOf finds (a same-file one, or one written in place here reached through a local, an
     * object kept in one, or a bind()). Any other value must not be opaque: an import, or a value that holds one or
     * holds a function written in place here, may be a function whose result is not seen.
     * shortcut: a function a call makes (`map(makeHandler(env))`) is not checked for what it returns; check what that
     * call returns too if consumers hand on code that way.
     */
    const returnsKnown = (arg: N, depth: number): boolean =>
      leavesOf(arg.type === "SpreadElement" ? arg.argument : arg).every((l) => {
        if (isFunction(l)) return returned(ctx, l).every((v) => stored(v, depth));
        const cbs = callbacksOf(l);
        if (cbs === null) return false;
        if (cbs.length === 0) return !opaque(l);
        return cbs.every((t) => (t.part ? returned(ctx, t.fn).every((v) => stored(v, depth)) : returnsPlain(t, depth)));
      });
    // Per node, what leavesOf found; a value met again while it is worked out stands for itself.
    const leafMemo = new Map<N, N[]>();
    /**
     * What a value may be once locals and top-level aliases never set again, and both sides of `?:`, `||` and `??`,
     * are seen through: after `const h = c ? handle : ack`, `h` may be `handle` or `ack`. A for-of variable stands
     * for what it iterates and a destructured one for the whole object, as in isKnown.
     */
    const leavesOf = (x: N, depth = 0): N[] => {
      const done = leafMemo.get(x);
      if (done) return done;
      const v = unwrap(x);
      leafMemo.set(x, [v]);
      if (depth > CHAIN_MAX) return [v];
      let out = [v];
      if (v.type === "ConditionalExpression") out = [...leavesOf(v.consequent, depth + 1), ...leavesOf(v.alternate, depth + 1)];
      else if (v.type === "LogicalExpression") out = [...leavesOf(v.left, depth + 1), ...leavesOf(v.right, depth + 1)];
      else if (v.type === "Identifier" && rewrites(v, writes.names).length === 0) {
        // A parameter or a caught error stands for itself, and so does a top-level value code outside this scope may change
        // (an alias of another name is followed to that name, which tells for itself).
        const local = resolve(v);
        const top = local || functions.has(v.name) || ctx.imported.has(v.name) ? null : topLevel(program, v.name);
        const fixed = top && top.type !== "ClassDeclaration" && (PLAIN_VALUES.has(top.type) || top.type === "Identifier" || !changedOutside(v.name));
        const from = local ? (local.known ? null : local.from) : fixed ? top : null;
        if (from) out = leavesOf(from, depth + 1);
      }
      // Distinct leaves only: `c ? a0 : a0` chains would otherwise double the list at every link.
      out = [...new Set(out)];
      leafMemo.set(x, out);
      return out;
    };
    /** A value kept in a container or a variable, or returned: known under any name, and running nothing unseen. */
    const stored = (e: N, depth = 0): boolean => plain(e, depth) && !holdsCode(e);
    /**
     * The same-file function an expression names: a top-level function, `this.method`, `object.method`. A member set
     * after its object is made (`svc.send = deliver`, Object.assign(svc, …)) may hold any function: not followed.
     */
    const fnRef = (expr: N): N | null => {
      const e = unwrap(expr);
      if (e.type === "Identifier") return resolve(e) ? null : (functions.get(e.name) ?? null);
      const method = memberName(e);
      const obj = method === null ? null : unwrap(e.object);
      const rewritten = (root: string) => writes.names.has(root) || (writes.members.get(root) ?? []).some((w) => w.key === null || w.key === method);
      if (obj?.type === "ThisExpression") return rewritten("this") ? null : (methods.get(method!) ?? null);
      if (obj?.type !== "Identifier" || resolve(obj) || rewritten(obj.name)) return null;
      const holder = topLevel(program, obj.name);
      // An object that code outside this scope may change (`register(svc)`), or whose own methods set this member
      // (`init() { this.send = deliver; }`), may hold another method by then.
      const reset = !!holder && (writes.members.get("this") ?? []).some((w) => within(w.at, holder) && (w.key === null || w.key === method));
      return (holder?.type === "ObjectExpression" && !reset && !changedOutside(obj.name) ? methodsOf(holder.properties, functions).get(method!) : undefined) ?? null;
    };
    /**
     * The function written in place here that runs where it is called (see runsInPlace) an expression names: itself, a
     * local holding it, or a method of an object literal kept in a local; null when it is none of these, or when the
     * name or that member is set again.
     */
    const localFn = (expr: N): N | null => {
      const e = unwrap(expr);
      const own = (v: N | null | undefined) => (v && parts.has(unwrap(v)) ? unwrap(v) : null);
      if (e.type === "Identifier") return rewrites(e, writes.names).length === 0 ? own(resolve(e)?.from) : null;
      const method = memberName(e);
      if (method === null) return own(e);
      const obj = unwrap(e.object);
      if (obj.type !== "Identifier" || rewrites(obj, writes.names).length > 0) return null;
      if (rewrites(obj, writes.members).some((w) => w.key === null || w.key === method)) return null;
      const holder = resolve(obj)?.from;
      const props: N[] = holder && unwrap(holder).type === "ObjectExpression" ? unwrap(holder).properties : [];
      // The last property of that name wins, unless a spread after it may set the name again.
      const i = props.findLastIndex((p) => p.type === "Property" && keyName(p.key, p.computed) === method);
      return i !== -1 && props[i]!.kind === "init" && !props.slice(i + 1).some((p) => p.type === "SpreadElement") ? own(props[i]!.value) : null;
    };
    /**
     * Parameters of `fn` that get known values: `args[i]` goes to parameter `i + skip`, the ones before are known
     * (a tag's strings). With `rest`, parameters past the arguments are known too: a callback gets them from the
     * call that runs it. A parameter given the env or a binding is not known: under another name the callee's
     * binding calls are not recognised, so calls on it count as not seen.
     */
    const givenFor = (fn: N, args: N[], skip: number, rest: boolean): Set<string> => {
      const spread = args.findIndex((a) => a.type === "SpreadElement");
      const passed = spread === -1 ? args : args.slice(0, spread);
      const out = new Set<string>();
      for (const [i, p] of fn.params.entries()) {
        const a = passed[i - skip];
        if (i < skip || (a ? plain(a) : rest && spread === -1)) for (const name of boundNames(p)) out.add(name);
      }
      return out;
    };
    /** A same-file function the call runs, "seen" when the call hides nothing, null when its target is not seen. */
    const targetOf = (n: N, depth = 0): Target | "seen" | null => {
      // An effect counted on a binding whose alias a name bound in here hides runs on that other value instead, and so
      // does a `fetch` the file or this function binds again (an import, a parameter).
      if (effectOf.has(n)) {
        const fetched = unwrap(n.callee);
        const rebound = fetched.type === "Identifier" && fetched.name === "fetch" && !isGlobal(fetched);
        return rebound || (callOn(n) === null && bindingCall(n, ctx) !== null) ? null : "seen";
      }
      const tagged = n.type === "TaggedTemplateExpression";
      const callee = unwrap(tagged ? n.tag : n.callee);
      const args: N[] = tagged ? n.quasi.expressions : n.arguments;
      // An IIFE (a function or arrow expression called in place): its body is among these nodes.
      if (callee.type.endsWith("FunctionExpression")) return "seen";
      if (n.type === "NewExpression") return callee.type === "Identifier" && isGlobal(callee) ? "seen" : null;
      const direct = fnRef(callee);
      if (direct) return envMisfit(direct, args, tagged ? 1 : 0, true) ? null : { fn: direct, given: givenFor(direct, args, tagged ? 1 : 0, false) };
      const part = localFn(callee);
      if (part) return envMisfit(part, args, tagged ? 1 : 0, true) ? null : { fn: part, given: new Set(), part: true };
      const method = memberName(callee);
      // `handle.call(this, m)` and `handle.apply(this, list)` run `handle`.
      const via = method === "call" || method === "apply" ? (fnRef(callee.object) ?? localFn(callee.object)) : null;
      if (via) {
        // `apply` passes the elements of an array literal; any other list gives the parameters nothing known.
        const list = method === "apply" && args[1] ? unwrap(args[1]) : null;
        const literal = list?.type === "ArrayExpression" && list.elements.every(Boolean);
        const passed = method === "call" ? args.slice(1) : literal ? list.elements : [];
        return envMisfit(via, passed, 0, method === "call" || literal) ? null : { fn: via, given: givenFor(via, passed, 0, false), part: parts.has(via) };
      }
      // Any other function `call` or `apply` may run (one an alias or a choice names) is not followed here.
      if ((method === "call" || method === "apply") && holdsCode(callee.object)) return null;
      if (callee.type === "Identifier") {
        // Set again after its declaration (a default parameter value included): which function runs is not known.
        if (rewrites(callee, writes.names).length > 0) return null;
        // A function declared in here is among these nodes; a local holding anything else is not followed.
        const local = resolve(callee);
        if (local) return local.known || (local.from && isFunction(unwrap(local.from))) ? "seen" : null;
        return isGlobal(callee) ? "seen" : null;
      }
      if (callee.type !== "MemberExpression" || method === null || unwrap(callee.object).type === "ThisExpression") return null;
      const b = callOn(n);
      if (b) return MODELLED.has(b.kind ?? "") ? "seen" : null;
      return isKnown(callee.object, depth) ? "seen" : null;
    };
    /**
     * The same-file functions a leaf (see leavesOf) hands over to run later: `handle`, `this.handle`, one written in
     * place here that runs where it is called (see localFn), or `x.bind(this, env)` when every leaf of `x` is one;
     * otherwise none, and opaque() tells whether the leaf hides code. Null when one reads a parameter ast.ts takes for
     * the env by its name that the call running it fills with something else (`forEach(handle)` into `handle(env)`):
     * followed, its calls would pass for the env's.
     */
    const callbacksOf = (leaf: N): Target[] | null => {
      const a = unwrap(leaf);
      const bind = a.type === "CallExpression" && memberName(unwrap(a.callee)) === "bind" ? a : null;
      const ref = (x: N) => fnRef(x) ?? localFn(x);
      const fns = bind ? leavesOf(unwrap(bind.callee).object).map(ref) : [ref(a)];
      if (!fns.every(isFunction)) return [];
      const bound: N[] = bind ? bind.arguments.slice(1) : [];
      if (fns.some((fn) => envMisfit(fn, bound, 0, true, true))) return null;
      return fns.map((fn) => ({ fn, given: givenFor(fn, bound, 0, true), part: parts.has(fn) }));
    };
    /**
     * A value from code not examined (an import, a member of one, an undeclared name, what a call returns that is
     * not known), alone or in an array or object literal: it may be a function the call it is given to runs. So may a
     * same-file function kept in such a literal, or a getter in it: only one handed over whole is followed. A whole
     * binding is an object, never such a function.
     */
    const opaque = (arg: N): boolean => {
      let a = unwrap(arg.type === "SpreadElement" ? arg.argument : arg);
      while (a.type === "AwaitExpression") a = unwrap(a.argument);
      const held = (x: N) => opaque(x) || holdsCode(x.type === "SpreadElement" ? x.argument : x);
      if (a.type === "ArrayExpression") return a.elements.some((e: N | null) => !!e && held(e));
      if (a.type === "ObjectExpression") return a.properties.some((p: N) => (p.type === "SpreadElement" ? held(p) : p.kind !== "init" || held(p.value)));
      if (CALLS.has(a.type)) return !isKnown(a);
      return (a.type === "Identifier" || a.type === "MemberExpression") && (hides(a) || !bindingOf(a, ctx.fnOf.get(a)!)) && !isKnown(a);
    };
    /** A D1 prepared statement: `prepare(…)` on a D1 binding, `.bind(…)` on a statement, or a local holding one. */
    const isStatement = (expr: N, depth = 0): boolean => {
      const e = unwrap(expr);
      if (depth > CHAIN_MAX) return false;
      if (e.type === "Identifier") {
        const from = resolve(e)?.from;
        return !!from && isStatement(from, depth + 1);
      }
      if (e.type !== "CallExpression") return false;
      const b = callOn(e);
      if (b) return b.kind === "d1" && b.method === "prepare";
      return memberName(unwrap(e.callee)) === "bind" && isStatement(unwrap(e.callee).object, depth + 1);
    };
    /**
     * A call that takes only data, so a value from code not examined handed to it runs nothing: a resource binding's
     * own method (not batch(), which runs statements that may come from such code; not a var's, a string whose
     * replace() runs a function), a D1 statement's, console's, a global conversion, and a global constructor that
     * neither runs nor keeps what it is given (see KEEPS).
     */
    const takesData = (n: N): boolean => {
      const callee = unwrap(n.callee);
      if (callee.type === "Identifier") return (n.type === "NewExpression" ? !KEEPS.has(callee.name) : CONVERSIONS.has(callee.name)) && isGlobal(callee);
      const method = memberName(callee);
      if (n.type !== "CallExpression" || method === null) return false;
      const obj = unwrap(callee.object);
      if (obj.type === "Identifier" && obj.name === "console") return isGlobal(obj);
      const b = callOn(n);
      if (b) return b.kind !== "var" && MODELLED.has(b.kind ?? "") && method !== "batch";
      return STATEMENT_METHODS.has(method) && isStatement(obj);
    };
    /**
     * Whether a reference to a top-level value outside this scope may change what it holds, by code this scan does not
     * follow from here: a call on it or on a part of it given anything but plain data (`handlers.set(k, v)`), save a
     * method its own object literal defines (same-file code, followed where it is called), a built-in one that only
     * reads (READS) and one of a built-in instance that keeps nothing; the value or a part of it handed to a call that
     * may keep or change it (`register(handlers)`); the value kept under another name or in another value, returned,
     * iterated, spread or exported. Reading a part (`CONFIG.retries`), testing or comparing the value, and writing to it
     * (see writesOf) change nothing here.
     * shortcut: a part or an element kept under another name (`const list = CONFIG.list; list.push(fn)`,
     * `handlers.get(k).run = fn`) is not followed; follow member chains and elements too if tables are built that way.
     * shortcut: a parameter or local elsewhere that shares the value's name counts as the value; tell those scopes apart
     * if that leaves consumers partial.
     */
    const changes = (r: N): boolean => {
      const p0 = ctx.parent.get(r)!;
      if (p0.type === "VariableDeclarator" && p0.id === r) return ctx.parent.get(ctx.parent.get(p0)!)?.type === "ExportNamedDeclaration";
      // The default export is the Worker's entry, which the runtime reads; a named export may be changed by its importers.
      if (p0.type === "ExportDefaultDeclaration" || (p0.type === "ExportSpecifier" && (p0.exported.name ?? p0.exported.value) === "default")) return false;
      if (namesOnly(ctx, r)) return false;
      let t = r;
      let p = p0;
      while (unwrap(p) !== p || (p.type === "MemberExpression" && p.object === t)) [t, p] = [p, ctx.parent.get(p)!];
      if (p.type === "AssignmentExpression" && p.left === t) return false;
      if (CALLS.has(p.type) && (p.callee === t || p.tag === t)) {
        if (t === r) return false;
        const receiver = unwrap(unwrap(t).object);
        const holder = topLevel(program, r.name);
        const method = memberName(unwrap(t)) ?? "";
        const own = holder?.type === "ObjectExpression" && receiver === r && methodsOf(holder.properties, functions).has(method);
        // An instance of a built-in class that keeps nothing it is given (KEEPS), such as a TextEncoder or a URL.
        const made = holder?.type === "NewExpression" ? unwrap(holder.callee) : null;
        const plainInstance = receiver === r && made?.type === "Identifier" && isGlobal(made) && !KEEPS.has(made.name);
        const given: N[] = p.type === "TaggedTemplateExpression" ? p.quasi.expressions : p.arguments;
        return !own && !plainInstance && !READS.has(method) && !primitivePart(program, receiver) && !given.every(isData);
      }
      const call = argumentOf(ctx, t);
      if (call) return !primitivePart(program, t) && !effectOf.has(call) && !(call.type !== "TaggedTemplateExpression" && takesData(call));
      if (t !== r) return false;
      const operand = ["BinaryExpression", "UnaryExpression", "UpdateExpression", "ExpressionStatement"].includes(p.type) || p.test === t || p.discriminant === t;
      return !(operand || (p.type === "MemberExpression" && p.property === t) || (p.type === "TemplateLiteral" && ctx.parent.get(p)?.type !== "TaggedTemplateExpression"));
    };
    const changedMemo = new Map<string, boolean>();
    /** Whether code outside this scope may change what top-level value `name` holds (see changes). */
    const changedOutside = (name: string): boolean => {
      let done = changedMemo.get(name);
      if (done !== undefined) return done;
      done = (idents.get(name) ?? []).some((r) => {
        if (within(r, f)) return false;
        let c = changing.get(r);
        if (c === undefined) changing.set(r, (c = changes(r)));
        return c;
      });
      changedMemo.set(name, done);
      return done;
    };
    return { nodes, parts, stored, targetOf, leavesOf, callbacksOf, opaque, takesData };
  };
  /**
   * Whether every value a same-file function returns can be used under any name, read in the function's own scope
   * (its locals, and the parameters given known values), so `pick(env)` returning an import is not known.
   */
  const returnsPlain = (t: Target, depth: number): boolean => {
    const key = keyOf(t);
    const done = returns.get(key);
    if (done !== undefined) return done;
    // A recursive call meets this entry while it is worked out: it counts as not known, which is safe.
    returns.set(key, false);
    const s = scopeOf(t.fn, new Set(t.given));
    const ok = returned(ctx, t.fn).every((v) => s.stored(v, depth));
    returns.set(key, ok);
    return ok;
  };
  /**
   * Each same-file function followed, by function and the names its call gives known values (keyOf): visited once, it
   * keeps its own nodes and whether it runs code not seen; `callers` keeps where it is called from, a position in the
   * consumer or the key of a function that calls it. A call that gives other names known values is followed again.
   */
  const followed = new Map<string, { nodes: N[]; unseen: boolean }>();
  const callers = new Map<string, (number | string)[]>();
  // The calls that run each same-file function, or one written in place, directly: what it returns comes back there.
  const callsTo = new Map<N, Set<N>>();
  // Functions written in place in the consumer that run where they are called (see runsInPlace).
  let rootParts = new Set<N>();
  // Where each function written in place is written: the position, or the key of the function it is written in.
  const writtenAt = new Map<string, number | string>();
  const follow = (t: Target, from: number | string) => {
    if (t.fn === root) return;
    const key = keyOf(t);
    callers.set(key, [...(callers.get(key) ?? []), from]);
    if (followed.has(key)) return;
    const own = { nodes: [], unseen: false };
    followed.set(key, own);
    visit(t.fn, key, own, t.given);
  };
  /**
   * `key` and `own` are null for the consumer itself, whose nodes run where they stand. A function written in place in
   * `f` that runs where it is called (see runsInPlace) keeps its nodes apart, like a followed one, under a key that
   * names this visit too (a function followed under two `given` sets is visited twice): its callers place them.
   */
  const visit = (f: N, key: string | null, own: { nodes: N[]; unseen: boolean } | null, names: Set<string>) => {
    const s = scopeOf(f, names);
    if (f === root) rootParts = s.parts;
    const partKey = new Map<N, string>();
    for (const g of s.parts) {
      const k = `${key ?? "~"}>${ctx.index.get(g)}`;
      partKey.set(g, k);
      followed.set(k, { nodes: [], unseen: false });
      callers.set(k, []);
    }
    // The functions written in place around the node at hand, innermost last (nodes come in pre-order).
    const open: N[] = [];
    for (const n of s.nodes) {
      while (open.length > 0 && !within(n, open.at(-1)!)) open.pop();
      if (s.parts.has(n)) {
        writtenAt.set(partKey.get(n)!, (open.length > 0 ? partKey.get(open.at(-1)!)! : key) ?? n.start);
        open.push(n);
      }
      const inPart = open.length > 0 ? partKey.get(open.at(-1)!)! : null;
      const here = inPart ?? key;
      const bucket = inPart ? followed.get(inPart)! : own;
      const notSeen = (x: N) => (bucket ? (bucket.unseen = true) : unseen.push(x.start));
      const run = (t: Target) => (t.part ? callers.get(partKey.get(t.fn)!)!.push(here ?? n.start) : follow(t, here ?? n.start));
      if (bucket) bucket.nodes.push(n);
      else out.push({ node: n, at: n.start });
      // Code written into an object (`o.onDone = deliver`, Object.defineProperty(o, …)) runs wherever the object goes,
      // perhaps as the caller's object under another name, which this scan does not tie to the write: partial here.
      for (const w of memberWrites.get(n) ?? []) if (w.value === null || !s.stored(w.value)) notSeen(n);
      // A thrown value may be caught and called anywhere, where a caught error counts as known: one that may hold code
      // is not seen.
      if (n.type === "ThrowStatement" && !s.stored(n.argument)) notSeen(n);
      if (!CALLS.has(n.type)) continue;
      const target = s.targetOf(n);
      // A same-file function first followed from this call shows itself what it does with what the call gives it.
      const shows = target !== null && target !== "seen" && !target.part && target.fn !== root && !followed.has(keyOf(target));
      if (target === null) notSeen(n);
      else if (target !== "seen") {
        (callsTo.get(target.fn) ?? callsTo.set(target.fn, new Set()).get(target.fn)!).add(n);
        run(target);
      }
      // An effect counted on a name that holds something else here (see targetOf) is that value's call, not the effect.
      if (target === null && effectOf.has(n)) hidden.add(n);
      // A same-file function handed over as a callback (`batch.messages.map(handle)`) runs too; so does each one an
      // argument may be (`c ? a : b`, `a ?? b`, a local or top-level alias of either).
      for (const leaf of n.type === "TaggedTemplateExpression" ? [] : n.arguments.flatMap((a: N) => s.leavesOf(a))) {
        const cbs = s.callbacksOf(leaf);
        for (const cb of cbs ?? []) run(cb);
        // Any other function from code not examined runs unseen: `map(deliver)`, `then(mail.send)`,
        // `setTimeout(deliver, 0, m)`, and so does a same-file one that would take what the call passes for the env.
        // Calls whose effect is counted (fetch, a binding's write) and calls that take only data (a statement's bind(),
        // console.log) run nothing they are given.
        const runsUnseen = cbs === null || (cbs.length === 0 && !shows && s.opaque(leaf));
        if (runsUnseen && !effectOf.has(n) && !s.takesData(n)) notSeen(n);
      }
    }
  };
  visit(root, null, null, known);
  // JavaScript runs some functions without a call written for them (a getter read, a thenable awaited): one no call
  // was seen for still counts, where it is written.
  for (const [k, at] of writtenAt) if (callers.get(k)!.length === 0) callers.get(k)!.push(at);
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
      for (const node of own.nodes) out.push({ node, at });
      if (own.unseen) unseen.push(at);
    }
  }
  /**
   * Where a value first decides what runs next, as positions in the consumer: the end of the test of an `if`, a loop
   * or a `switch`, or of the test of `?:` or the left side of `&&`, `||` or `??` whose value is thrown away. The value
   * is followed through the members `keep` allows, operators, those choices when their value is kept, awaits, the
   * locals it is kept in (each reference resolved to its declaration, after the write) and the direct calls of a
   * function that returns it. A test in a same-file function, or in one written in place
   * that runs where it is called, decides only what that function runs, so it is none of the consumer's.
   * shortcut: such a test, and a value handed to a call, count as no decision, so a claim a helper checks itself (and
   * then throws or returns early) gives no dedup signal, a handler written in place in the consumer and called per
   * message included; follow those if consumers check their claims that way.
   * shortcut: a test counts whatever it skips, so `if (r.meta.changes === 0) console.log("dup")` before the effect still
   * gives the signal; check that a branch skips the effects if consumers only log duplicates.
   */
  const decisions = (start: N, keep: (member: string | null) => boolean): number[] => {
    const out: number[] = [];
    const met = new Set<N>();
    const parts = [...rootParts];
    const own = (n: N) => within(n, root) && !parts.some((g) => within(n, g));
    const flow = (v: N, depth: number): void => {
      if (depth > CHAIN_MAX || met.has(v)) return;
      met.add(v);
      let cur = v;
      for (let p = ctx.parent.get(cur); p; cur = p, p = ctx.parent.get(p)) {
        if (p.type === "AwaitExpression" || unwrap(p) !== p || p.type === "UnaryExpression" || p.type === "BinaryExpression") continue;
        if (p.type === "MemberExpression" && p.object === cur) {
          if (keep(memberName(p))) continue;
          return;
        }
        if ((p.type === "LogicalExpression" && p.left === cur) || (p.type === "ConditionalExpression" && p.test === cur)) {
          // Thrown away (`fresh && send()`), the value only chose what ran; kept (`changes ?? 0`, `c ? "new" : "dup"`),
          // the choice goes on with it and decides where that is tested.
          if (outerOf(p, ctx).parent?.type !== "ExpressionStatement") continue;
          if (own(cur)) out.push(cur.end);
          return;
        }
        if (p.type === "LogicalExpression" || p.type === "ConditionalExpression") continue;
        if ((TESTS.has(p.type) && p.test === cur) || (p.type === "SwitchStatement" && p.discriminant === cur)) {
          if (own(cur)) out.push(cur.end);
          return;
        }
        const kept = p.type === "VariableDeclarator" && p.init === cur ? p.id : p.type === "AssignmentExpression" && p.operator === "=" && p.right === cur ? p.left : null;
        if (kept) {
          for (const id of boundThrough(kept, keep)) {
            const decl = declarationOf(id, ctx);
            if (!decl) continue;
            for (const n of idents.get(id.name) ?? []) {
              if (within(n, decl.scope) && n.start >= p.end && !namesOnly(ctx, n) && declarationOf(n, ctx) === decl) flow(n, depth + 1);
            }
          }
          return;
        }
        if (p.type === "ReturnStatement" || (p.type === "ArrowFunctionExpression" && p.body === cur)) {
          const fn = p.type === "ReturnStatement" ? ctx.fnOf.get(p)!.node : p;
          for (const c of (fn && callsTo.get(fn)) ?? []) flow(c, depth + 1);
        }
        return;
      }
    };
    flow(start, 0);
    return out;
  };
  return { scope: out, unseen, hidden, decisions };
}

/** Loops over the batch's messages: `for (const m of batch.messages)`, `batch.messages.forEach((m) => …)`. */
function messageLoops(ctx: Ctx, consumer: N): { variable: string; body: N }[] {
  const param = consumer.params[0]?.type === "AssignmentPattern" ? consumer.params[0].left : consumer.params[0];
  const batch = param?.type === "Identifier" ? param.name : null;
  const messagesProp = param?.type === "ObjectPattern" ? param.properties.find((p: N) => p.type === "Property" && keyName(p.key, p.computed) === "messages") : null;
  const messagesLocal = messagesProp?.value.type === "Identifier" ? messagesProp.value.name : null;
  const isMessages = (e: N) => {
    const x = unwrap(e);
    if (x.type === "Identifier") return x.name === messagesLocal;
    const base = x.type === "MemberExpression" ? unwrap(x.object) : null;
    return memberName(x) === "messages" && base?.type === "Identifier" && base.name === batch;
  };
  const out: { variable: string; body: N }[] = [];
  for (const n of nodesWithin(ctx, consumer)) {
    if (n.type === "ForOfStatement" && isMessages(n.right)) {
      const v = n.left.type === "VariableDeclaration" ? n.left.declarations[0]?.id : n.left;
      if (v?.type === "Identifier") out.push({ variable: v.name, body: n.body });
    } else if (n.type === "CallExpression") {
      const callee = unwrap(n.callee);
      const cb = n.arguments[0] ? unwrap(n.arguments[0]) : null;
      if (callee.type !== "MemberExpression" || !LOOP_METHODS.has(memberName(callee) ?? "") || !isMessages(callee.object) || !isFunction(cb)) continue;
      if (cb.params[0]?.type === "Identifier") out.push({ variable: cb.params[0].name, body: cb.body });
    }
  }
  return out;
}

const isIdent = (e: N, name: string) => unwrap(e).type === "Identifier" && unwrap(e).name === name;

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
    if (s.runs.length === 0) runOf.set(s.call, { s, checked: false });
    for (const r of s.runs) if (memberName(unwrap(r.node.callee)) !== "batch") runOf.set(r.node, { s, checked: r.checked });
  }
  // The batch and the execution context come from the runtime; the env parameter is recognised on its own.
  const known = consumer ? new Set([consumer.params[0], consumer.params[2]].flatMap(boundNames)) : new Set<string>();
  const { scope, unseen, hidden, decisions } = consumer
    ? reach(ctx, consumer, effectOf, known)
    : { scope: [], unseen: [handler.at.start], hidden: new Set<N>(), decisions: () => [] };
  const partial = unseen.length > 0;
  // Reported, and marked on the fact: what was not followed may hold effects, so an empty list is not "none".
  if (partial) notes.push({ item: `${ctx.path}#${fn}`.slice(0, 300), reason: "other" });
  const effects = scope.flatMap(({ node, at }) => {
    const e = hidden.has(node) ? undefined : effectOf.get(node);
    return e ? [{ e, at, node }] : [];
  });
  const loops = consumer ? messageLoops(ctx, consumer) : [];
  const own = consumer ? nodesWithin(ctx, consumer) : [];
  const inLoop = (l: { variable: string; body: N }, pred: (n: N, variable: string) => boolean) => own.some((n) => within(n, l.body) && pred(n, l.variable));

  // A dedup key claimed first: an insert run with its result checked, so a duplicate can skip what follows. An
  // unchecked insert does not stop the effects after it, and one that overwrites on conflict claims nothing.
  const isClaim = (r: { s: D1Stmt; checked: boolean } | undefined) => !!r && r.checked && r.s.shape.op === "insert" && (!r.s.shape.onConflict || r.s.shape.ignoresDuplicate);
  const claims = effects.filter((x) => isClaim(runOf.get(x.node)));
  const firstOther = Math.min(...effects.filter((x) => !claims.includes(x)).map((x) => x.at));
  // A duplicate can turn back only where the claim's result first decides what runs, after the claim (see decisions):
  // its row with RETURNING, else its `meta.changes`. Worked out once per run, however many places it runs at.
  const decided = new Map<N, number[]>();
  const decidedAt = (x: { node: N; at: number }): number => {
    let all = decided.get(x.node);
    if (!all) {
      const keep = memberName(unwrap(x.node.callee)) === "first" ? () => true : (k: string | null) => k === "meta" || k === "changes";
      decided.set(x.node, (all = decisions(x.node, keep)));
    }
    return all.reduce((first, d) => (d >= x.at && d < first ? d : first), Infinity);
  };
  // Code not examined that runs before that point may repeat its own effects on a duplicate: the claim guards less.
  const guarded = (x: { node: N; at: number }) => {
    const at = decidedAt(x);
    return at < firstOther && unseen.every((u) => at < u);
  };
  const signals = new Set<DedupSignal>();
  if (firstOther < Infinity && claims.some(guarded)) signals.add("dedup_key_before_effect");
  // ON CONFLICT DO NOTHING or INSERT OR IGNORE skips a duplicate. It guards other effects only as a claim made before
  // one that was seen; unchecked, it counts only when such inserts are all the consumer does, which a consumer not
  // followed to the end cannot show. An upsert skips nothing.
  const ignoring = effects.filter((x) => runOf.get(x.node)?.s.shape.ignoresDuplicate);
  const onlyIgnoring = !partial && ignoring.length > 0 && ignoring.length === effects.length;
  if (onlyIgnoring || (firstOther < Infinity && ignoring.some((x) => claims.includes(x) && guarded(x)))) signals.add("on_conflict");
  // The names that read the same variable as `id` (resolved by declaration), `id` among them; identifiers are indexed
  // by name once, when first needed.
  let byName: Map<string, N[]> | null = null;
  const sameVariable = (id: N): N[] => {
    if (!byName) {
      byName = new Map();
      for (const n of ctx.nodes) if (n.type === "Identifier") (byName.get(n.name) ?? byName.set(n.name, []).get(n.name)!).push(n);
    }
    const decl = declarationOf(id, ctx);
    return decl ? (byName.get(id.name) ?? []).filter((r) => within(r, decl.scope) && declarationOf(r, ctx) === decl) : [];
  };
  // The value a const holds, when `ref` names one (resolved by declaration).
  const initOf = (ref: N): N | null => {
    const id = sameVariable(ref).find((r) => ctx.parent.get(r)?.type === "VariableDeclarator" && ctx.parent.get(r)!.id === r);
    const init = id ? ctx.parent.get(id)!.init : null;
    return init ? unwrap(init) : null;
  };
  // Whether a value goes where `to` takes it, as written or through consts that hold it (resolved by declaration).
  const goes = (v: N, to: (cur: N, p: N | undefined) => boolean, depth = 0): boolean => {
    const { cur, parent } = outerOf(v, ctx);
    if (to(cur, parent)) return true;
    if (depth > 2 || parent?.type !== "VariableDeclarator" || parent.init !== cur || parent.id.type !== "Identifier") return false;
    return sameVariable(parent.id).some((r) => r !== parent.id && !namesOnly(ctx, r) && goes(r, to, depth + 1));
  };
  // The init of a request: the second argument of fetch(), of a binding's or a stub's fetch(), or of new Request().
  const asInit = (cur: N, p: N | undefined) =>
    (p?.type === "CallExpression" && p.arguments[1] === cur && (isIdent(p.callee, "fetch") || memberName(unwrap(p.callee)) === "fetch")) ||
    (p?.type === "NewExpression" && p.arguments[1] === cur && isIdent(p.callee, "Request"));
  // A request's headers: the `headers` of a request's init, or what new Headers() is given.
  const asHeaders = (cur: N, p: N | undefined): boolean =>
    (p?.type === "NewExpression" && p.arguments[0] === cur && isIdent(p.callee, "Headers")) ||
    (p?.type === "Property" && p.value === cur && keyName(p.key, p.computed) === "headers" && goes(ctx.parent.get(p)!, asInit));
  const isNew = (x: N | null, name: string) => x?.type === "NewExpression" && isIdent(x.callee, name);
  // A Headers instance: made at once, kept in a const made so, or the headers of a Request so made.
  const isHeaders = (e: N): boolean => {
    const x = unwrap(e);
    if (x.type === "MemberExpression" && memberName(x) === "headers") {
      const req = unwrap(x.object);
      return isNew(req.type === "Identifier" ? initOf(req) : req, "Request");
    }
    return isNew(x.type === "Identifier" ? initOf(x) : x, "Headers");
  };
  // The header's name where a request's header is set: a key of an object sent as its headers, or the name given to
  // set() or append() on a Headers instance. Read from a response or a message, logged, or kept where no request
  // sends it, it says nothing about a request.
  // shortcut: a header object handed to a helper that makes the request, and `headers[k] = v`, do not count; follow
  // them if consumers set the key that way.
  const setsHeader = (n: N) => {
    const p = ctx.parent.get(n);
    if (p?.type === "Property") return p.key === n && ctx.parent.get(p)?.type === "ObjectExpression" && goes(ctx.parent.get(p)!, asHeaders);
    return p?.type === "CallExpression" && p.arguments[0] === n && ["set", "append"].includes(memberName(unwrap(p.callee)) ?? "") && isHeaders(unwrap(p.callee).object);
  };
  // Each literal once, however many places it runs at.
  const keys = new Set(scope.flatMap(({ node }) => (node.type === "Literal" && typeof node.value === "string" && /^idempotency-key$/i.test(node.value) ? [node] : [])));
  if ([...keys].some(setsHeader)) signals.add("idempotency_header");
  // Weak: message IDs change when a producer sends the same notice twice (spec §8.1).
  if (loops.some((l) => inLoop(l, (n, v) => n.type === "MemberExpression" && memberName(n) === "id" && isIdent(n.object, v)))) signals.add("message_id_check");
  // An ack counts only in a loop that reaches an effect (by where the effect runs, so helpers count) or a call that was
  // not followed (its effects are unknown but run in that loop): acks in a loop of their own, after the effects, leave
  // one failure free to send the whole batch again (spec §9.3).
  const isAck = (n: N, v: string) => n.type === "CallExpression" && memberName(unwrap(n.callee)) === "ack" && isIdent(unwrap(n.callee).object, v);
  const inBody = (l: { body: N }, at: number) => at >= l.body.start && at < l.body.end;
  const acks = loops.some((l) => (effects.some((x) => inBody(l, x.at)) || unseen.some((u) => inBody(l, u))) && inLoop(l, isAck));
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
