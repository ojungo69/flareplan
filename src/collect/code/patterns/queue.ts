import type { DedupSignal, SideEffect } from "../../../core/schema/code.ts";
import {
  bindingCall,
  bindingOf,
  boundNames,
  type Ctx,
  declarationOf,
  declaredIn,
  type Draft,
  isFunction,
  keyName,
  locAt,
  memberName,
  type N,
  type NotExamined,
  nodesWithin,
  outerOf,
  spot,
  unitName,
  unwrap,
  within,
} from "../ast.ts";
import type { D1Stmt } from "./d1.ts";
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
type Write = { at: N; ref: N };
type MemberWrite = Write & { member: string | null };
const GLOBAL_OBJECTS = new Set(["globalThis", "self"]);
// Object.assign(o, …), Object.defineProperty(o, …), Reflect.set(o, …): members of `o` set to values not followed.
const DEFINES = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "set"]);

/**
 * What the file writes after declarations: `x = v`, `x ??= v`, `[x] = list`, `for (x of list)` and a default `x = v`
 * in a pattern under `x`; `o.k = v`, `o.k.j = v` and Object.assign(o, …) under `o` (`this` too).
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
  for (const n of ctx.nodes) {
    if (n.type === "AssignmentExpression" || n.type === "AssignmentPattern") to(n.left, n);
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

type Role = "env" | "batch" | "messages" | "message";
type Target = { fn: N; given: Map<string, Role>; part: boolean };
type Bound = { scope: N; from: N | null; role?: Role; fixed: boolean; simple: boolean; loop?: boolean; key?: string };

/** A declaration or a const whose value is exactly this arrow. */
function directFunction(fn: N, ctx: Ctx): boolean {
  if (fn.type === "FunctionDeclaration") return !fn.generator;
  const { cur, parent } = outerOf(fn, ctx);
  return fn.type === "ArrowFunctionExpression" && parent?.type === "VariableDeclarator" && parent.init === cur && ctx.parent.get(parent)?.kind === "const";
}

type Placed = { node: N; at: number; visit: string | null };
type Decision = { node: N; consumer: boolean };

/** Follow calls for effect evidence and record each place completeness cannot be established. */
function reach(ctx: Ctx, root: N, effectOf: Map<N, SideEffect>): {
  scope: Placed[];
  unseen: Placed[];
  acks: Set<N>;
  decisions: (start: N, keep: (member: string | null) => boolean) => Decision[];
} {
  const out: Placed[] = [];
  const writes = writesOf(ctx);
  const writesAt = new Set([...writes.members.map((w) => w.at), ...[...writes.names.values()].flatMap((list) => list.map((w) => w.at))]);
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
  const unseen: Placed[] = [];
  const keyOf = (t: Target) => `${ctx.index.get(t.fn)}\0${[...t.given].sort().map(([name, role]) => `${name}:${role}`).join("\0")}`;
  const topValues = new Map<string, N>();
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
    for (const name of boundNames(n.id)) {
      if (scope === program) topValues.set(name, unwrap(n.init));
      if (source === null) continue;
      for (const decl of fn.names.get(name) ?? []) if (decl.scope === scope) {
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
      if (parent && ctx.parent.get(parent) === holder) return true;
      if (fn.node.type !== "ArrowFunctionExpression") return false;
    }
    return false;
  };

  const scopeOf = (f: N, given: Map<string, Role>) => {
    const nodes = nodesWithin(ctx, f);
    const bound = new Map<string, Bound[]>();
    const bind = (name: string, b: Bound) => bound.set(name, [...(bound.get(name) ?? []), b]);
    for (const n of nodes) {
      if (n.type === "VariableDeclarator") {
        const decl = ctx.parent.get(n)!;
        const loop = ctx.parent.get(decl)!;
        const iterated = loop.type === "ForOfStatement";
        const from = n.init ?? (iterated ? loop.right : null);
        const scope = declaredIn(decl, ctx);
        const fixed = decl.kind === "const";
        for (const name of boundNames(n.id)) {
          const prop = n.id.type === "ObjectPattern" ? n.id.properties.find((p: N) => p.type === "Property" && p.value.type === "Identifier" && p.value.name === name) : null;
          const key = prop ? keyName(prop.key, prop.computed) ?? undefined : undefined;
          bind(name, { scope, from, fixed, simple: n.id.type === "Identifier", loop: iterated, key });
        }
      } else if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id && n !== f) {
        bind(n.id.name, { scope: declaredIn(n, ctx), from: n, fixed: n.type === "FunctionDeclaration", simple: true });
      } else if (n.type === "CatchClause") {
        for (const name of boundNames(n.param)) bind(name, { scope: n, from: null, fixed: false, simple: false });
      } else if (isFunction(n)) {
        if (n.type === "FunctionExpression" && n.id) bind(n.id.name, { scope: n, from: n, fixed: true, simple: true });
        for (const param of n.params) for (const name of boundNames(param)) {
          const role = n === f ? given.get(name) : undefined;
          bind(name, { scope: n, from: null, role, fixed: param.type === "Identifier" || param.type === "ObjectPattern", simple: param.type === "Identifier" });
        }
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
      const b = matches.length === 1 ? matches[0]! : null;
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
    const bindingMemo = [new Map<N, boolean>(), new Map<N, boolean>()];
    /** Validate the actual source of a binding that ast.ts recognised by name. */
    const hasBinding = (expr: N, fixed: boolean, depth = 0): boolean => {
      const e = unwrap(expr);
      const memo = bindingMemo[Number(fixed)]!;
      if (memo.has(e)) return memo.get(e)!;
      if (depth > CHAIN_MAX || changed(e)) return false;
      memo.set(e, false);
      let ok = false;
      if (e.type === "Identifier" && !rewriteOf(e)) {
        const b = resolve(e);
        if (b?.from && !b.loop && (!fixed || b.fixed)) ok = b.simple ? hasBinding(b.from, fixed, depth + 1) : !!b.key && roleOf(b.from) === "env";
        else ok = b?.role === "env" && bindingOf(e, ctx.fnOf.get(e)!) !== null;
      } else if (e.type === "MemberExpression") {
        ok = memberName(e) !== null && roleOf(e.object) === "env";
      } else if (e.type === "CallExpression" && bindingCall(e, ctx)?.kind === "d1" && memberName(unwrap(e.callee)) === "withSession") {
        ok = hasBinding(unwrap(e.callee).object, fixed, depth + 1);
      }
      memo.set(e, ok);
      return ok;
    };
    const callOn = (n: N, fixed = true) => {
      const b = bindingCall(n, ctx);
      return b && hasBinding(unwrap(n.callee).object, fixed) ? b : null;
    };
    const withArgs = (fn: N, args: N[], message = false): Target => {
      const given = new Map<string, Role>();
      for (const [i, p] of fn.params.entries()) {
        const arg = args[i];
        if (arg?.type === "SpreadElement") break;
        const role = arg ? roleOf(arg) : i === args.length && message ? "message" : undefined;
        if (!role) continue;
        if (p.type === "Identifier") given.set(p.name, role);
        if (p.type === "ObjectPattern" && role === "env") for (const name of boundNames(p)) given.set(name, "env");
        if (p.type === "ObjectPattern" && role === "batch") for (const prop of p.properties) {
          if (prop.type === "Property" && keyName(prop.key, prop.computed) === "messages" && prop.value.type === "Identifier") given.set(prop.value.name, "messages");
        }
      }
      return { fn, given, part: parts.has(fn) };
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
    /** A literal object's statically selected method. Unknown writes or escapes invalidate the selection. */
    const fnRef = (expr: N): N | null => {
      const e = unwrap(expr);
      if (e.type === "Identifier") {
        if (rewriteOf(e)) return null;
        const init = valueOf(e);
        return isFunction(init) && (parts.has(init) || functions.get(e.name) === init || init === f) ? init : null;
      }
      const method = memberName(e);
      if (method === null) return null;
      const obj = unwrap(e.object);
      if (changed(obj) || rewriteOf(obj)) return null;
      if (obj.type === "ThisExpression") {
        // A nested non-arrow function has its own this.
        for (let fn = ctx.fnOf.get(e)?.node; fn; fn = ctx.fnOf.get(fn)?.parent?.node) {
          if ([...methods.values()].includes(fn)) return methods.get(method) ?? null;
          if (fn.type !== "ArrowFunctionExpression") break;
        }
        return null;
      }
      if (obj.type !== "Identifier") return null;
      const init = valueOf(obj);
      if (init?.type !== "ObjectExpression" || init.properties.some((p: N) => p.type !== "Property" || keyName(p.key, p.computed) === null)) return null;
      const prop = (init.properties as N[]).findLast((p) => keyName(p.key, p.computed) === method);
      if (prop?.kind !== "init") return null;
      const val = unwrap(prop.value);
      return val.type === "Identifier" ? functions.get(val.name) ?? null : isFunction(val) ? val : null;
    };
    const targetOf = (n: N): Target | null => {
      if (n.type !== "CallExpression") return null;
      const callee = unwrap(n.callee);
      const fn = fnRef(callee);
      if (fn) return withArgs(fn, n.arguments);
      const method = memberName(callee);
      if (method !== "call" && method !== "apply") return null;
      const via = fnRef(callee.object);
      if (!via) return null;
      const list = n.arguments[1] ? unwrap(n.arguments[1]) : null;
      return withArgs(via, method === "call" ? n.arguments.slice(1) : list?.type === "ArrayExpression" && list.elements.every(Boolean) ? list.elements : []);
    };
    const callbackOf = (leaf: N, messages: boolean): Target[] => {
      const bind = leaf.type === "CallExpression" && memberName(unwrap(leaf.callee)) === "bind";
      const refs = bind ? leavesOf(unwrap(leaf.callee).object) : [leaf];
      const args: N[] = bind ? leaf.arguments.slice(1) : [];
      return refs.flatMap((e) => {
        const fn = isFunction(e) ? e : fnRef(e);
        return fn && (parts.has(fn) || !within(fn, f)) ? [withArgs(fn, args, messages)] : [];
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
      if (t && unwrap(n.callee).type === "Identifier" && directFunction(t.fn, ctx)) return n.arguments.every((a: N) => plainArgument(a));
      if (!messageIterator(n) || n.arguments.length !== 1) return false;
      const cb = unwrap(n.arguments[0]);
      return isFunction(cb) && !cb.generator || cb.type === "Identifier" && !!fnRef(cb) && directFunction(fnRef(cb)!, ctx);
    };
    const effectValid = (n: N): boolean => {
      const callee = unwrap(n.callee);
      if (isGlobalFetch(n, ctx)) return platformFetch(n);
      if (bindingCall(n, ctx)) return callOn(n, false) !== null;
      return STATEMENT_METHODS.has(memberName(callee) ?? "") && isStatement(callee.object);
    };
    const isAck = (n: N) => {
      const callee = unwrap(n.callee);
      return memberName(callee) === "ack" && roleOf(callee.object) === "message";
    };
    const knownIteration = (n: N) => {
      const list = unwrap(n.right);
      return !n.await && (list.type === "ArrayExpression" || roleOf(list) === "messages");
    };
    return { nodes, parts, targetOf, leavesOf, callbackOf, messageIterator, allowed, effectValid, unseenValue, isAck, knownIteration };
  };
  /**
   * Each same-file function followed, by function and the names its call gives known values (keyOf): visited once, it
   * keeps its own nodes and whether it runs code not seen; `callers` keeps where it is called from, a position in the
   * consumer or the key of a function that calls it. A call that gives other names known values is followed again.
   */
  type Visit = { nodes: N[]; unseen: N[] };
  const followed = new Map<string, Visit>();
  const callers = new Map<string, (number | string)[]>();
  // The calls that run each same-file function, or one written in place, directly: what it returns comes back there.
  const callsTo = new Map<N, Set<N>>();
  const acks = new Set<N>();
  // Functions written in place in the consumer that run where they are called (see runsInPlace).
  let rootParts = new Set<N>();
  // Where each function written in place is written: the position, or the key of the function it is written in.
  const writtenAt = new Map<string, number | string>();
  const follow = (t: Target, from: number | string) => {
    if (t.fn === root) return;
    const key = keyOf(t);
    callers.set(key, [...(callers.get(key) ?? []), from]);
    if (followed.has(key)) return;
    const own: Visit = { nodes: [], unseen: [] };
    followed.set(key, own);
    visit(t.fn, key, own, t.given);
  };
  /**
   * `key` and `own` are null for the consumer itself, whose nodes run where they stand. A function written in place in
   * `f` that runs where it is called (see runsInPlace) keeps its nodes apart, like a followed one, under a key that
   * names this visit too (a function followed under two `given` sets is visited twice): its callers place them.
   */
  const visit = (f: N, key: string | null, own: Visit | null, names: Map<string, Role>) => {
    const s = scopeOf(f, names);
    if (f === root) rootParts = s.parts;
    const partKey = new Map<N, string>();
    for (const g of s.parts) {
      const k = `${key ?? "~"}>${ctx.index.get(g)}`;
      partKey.set(g, k);
      followed.set(k, { nodes: [], unseen: [] });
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
      const notSeen = () => bucket ? bucket.unseen.push(n) : unseen.push({ node: n, at: n.start, visit: null });
      const run = (t: Target) => (t.part ? callers.get(partKey.get(t.fn)!)!.push(here ?? n.start) : follow(t, here ?? n.start));
      // A syntactically recognised write on a replaced binding or fetch is no evidence of that effect.
      const effectValid = !effectOf.has(n) || s.effectValid(n);
      if (effectValid) {
        if (bucket) bucket.nodes.push(n);
        else out.push({ node: n, at: n.start, visit: null });
      }
      const read = n.type === "Identifier" && !namesOnly(ctx, n) && !(ctx.parent.get(n)?.type === "VariableDeclarator" && ctx.parent.get(n)!.id === n);
      const unsupported = UNSUPPORTED.has(n.type) ||
        (n.type === "ForOfStatement" && !s.knownIteration(n)) ||
        (n.type === "Property" && (n.kind !== "init" || keyName(n.key, n.computed) === "then"));
      if (!effectValid || writesAt.has(n) || (read && s.unseenValue(n)) || unsupported) notSeen();
      if (!CALLS.has(n.type)) continue;
      const target = s.targetOf(n);
      if (!s.allowed(n, target)) notSeen();
      if (target) {
        (callsTo.get(target.fn) ?? callsTo.set(target.fn, new Set()).get(target.fn)!).add(n);
        run(target);
      }
      // Still collect effects from callbacks we can name when the caller itself is outside the allowlist.
      if (n.type !== "CallExpression" && n.type !== "NewExpression") continue;
      if (n.type === "CallExpression" && s.isAck(n)) acks.add(n);
      const messages = s.messageIterator(n);
      const takesData = s.allowed(n, null) && !messages;
      for (const [i, arg] of n.arguments.entries()) {
        if (takesData) continue;
        for (const leaf of s.leavesOf(arg)) for (const cb of s.callbackOf(leaf, messages && i === 0)) run(cb);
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
  visit(root, null, null, roles);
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
      for (const node of own.nodes) out.push({ node, at, visit: key });
      for (const node of own.unseen) unseen.push({ node, at, visit: key });
    }
  }
  /**
   * Where a value first decides what runs next, as positions in the consumer: the end of the test of an `if`, a loop
   * or a `switch`, or of the test of `?:` or the left side of `&&`, `||` or `??` whose value is thrown away. The value
   * is followed through the members `keep` allows, operators, those choices when their value is kept, awaits, the
   * locals it is kept in (each reference resolved to its declaration, after the write) and the direct calls of a
   * function that returns it. Tests inside a followed function can only guard effects in that function.
   * shortcut: a test counts whatever it skips, so `if (r.meta.changes === 0) console.log("dup")` before the effect still
   * gives the signal; check that a branch skips the effects if consumers only log duplicates.
   */
  const decisions = (start: N, keep: (member: string | null) => boolean): Decision[] => {
    const out: Decision[] = [];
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
          out.push({ node: cur, consumer: own(cur) });
          return;
        }
        if (p.type === "LogicalExpression" || p.type === "ConditionalExpression") continue;
        if ((TESTS.has(p.type) && p.test === cur) || (p.type === "SwitchStatement" && p.discriminant === cur)) {
          out.push({ node: cur, consumer: own(cur) });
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
  return { scope: out, unseen, acks, decisions };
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
  const { scope, unseen, acks: ackCalls, decisions } = consumer
    ? reach(ctx, consumer, effectOf)
    : { scope: [], unseen: [], acks: new Set<N>(), decisions: () => [] };
  if (handler.wrapper) unseen.push({ node: handler.wrapper, at: -1, visit: null });
  const partial = !consumer || unseen.length > 0;
  // An empty effect list from a partial scan does not establish that the consumer has no effects.
  if (partial) notes.push({ item: `${ctx.path}#${fn}`.slice(0, 300), reason: "other" });
  for (const node of new Set(unseen.map(({ node }) => node))) notes.push({ item: spot(ctx, node), reason: "other" });
  const effects = scope.flatMap((place) => {
    const e = effectOf.get(place.node);
    return e ? [{ ...place, e }] : [];
  });
  const loops = consumer ? messageLoops(ctx, consumer) : [];
  const own = consumer ? nodesWithin(ctx, consumer) : [];
  const inLoop = (l: { variable: string; body: N }, pred: (n: N, variable: string) => boolean) => own.some((n) => within(n, l.body) && pred(n, l.variable));

  // A dedup key claimed first: an insert run with its result checked, so a duplicate can skip what follows. An
  // unchecked insert does not stop the effects after it, and one that overwrites on conflict claims nothing.
  const isClaim = (r: { s: D1Stmt; checked: boolean } | undefined) => !!r && r.checked && r.s.shape.op === "insert" && (!r.s.shape.onConflict || r.s.shape.ignoresDuplicate);
  const claims = effects.filter((x) => isClaim(runOf.get(x.node)));
  const other = effects.filter((x) => !isClaim(runOf.get(x.node)));
  const firstOther = other.reduce((at, x) => Math.min(at, x.at), Infinity);
  const firstUnseen = unseen.reduce((at, x) => Math.min(at, x.at), Infinity);
  const decided = new Map<N, Decision[]>();
  const guarded = (x: Placed): boolean => {
    let all = decided.get(x.node);
    if (!all) {
      const keep = memberName(unwrap(x.node.callee)) === "first" ? () => true : (k: string | null) => k === "meta" || k === "changes";
      decided.set(x.node, (all = decisions(x.node, keep)));
    }
    const fn = ctx.fnOf.get(x.node);
    return all.some(({ node, consumer }) => {
      if (consumer) return node.end >= x.at && node.end < firstOther && node.end < firstUnseen;
      if (!x.visit || ctx.fnOf.get(node) !== fn || node.end <= x.node.start) return false;
      const laterInFunction = (p: Placed) => p.visit === x.visit && ctx.fnOf.get(p.node) === fn && p.node.start >= node.end;
      return other.every(laterInFunction) && unseen.every(laterInFunction);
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
  const isAck = (n: N, v: string) => ackCalls.has(n) && isIdent(unwrap(n.callee).object, v);
  const inBody = (l: { body: N }, at: number) => at >= l.body.start && at < l.body.end;
  const acks = loops.some((l) => (effects.some((x) => inBody(l, x.at)) || unseen.some((u) => inBody(l, u.at))) && inLoop(l, isAck));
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
