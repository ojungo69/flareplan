// AST index shared by the Worker patterns (spec §8.1). Runs inside the parser child only.
import { visitorKeys } from "oxc-parser";
import { holdsHomePath } from "../../core/home-path.ts";
import type { CodeFact } from "../../core/schema/code.ts";
import type { Loc, Scope } from "../../core/schema/common.ts";
import type { Binding } from "../../core/schema/config.ts";

/** An oxc ESTree node, loosely typed: callers check `type` before they read other fields. */
export type N = { type: string; start: number; end: number; [field: string]: any };

export type NotExamined = Scope["not_examined"];

export type SuperClassKind = "do" | "non_do" | "unknown";

/**
 * A name declared in a function: the node it is visible in, and whether it holds the Worker env (a handler's second
 * parameter, `const e = env`) or a binding (`const kv = env.KV`, `const { KV } = env`).
 */
type Name = {
  scope: N; site: N; fn: Fn; env: boolean; binding: string | null;
  kind?: "var" | "param"; iterates?: boolean; iteratesNode?: N; written?: boolean;
  writes?: { node: N; fn: Fn }[]; resolve?: () => void; envProperty?: boolean;
  maybeEnv?: boolean; maybeBindings?: Set<string>;
};

/** A function scope. `name` is null for an anonymous callback, which does not start a unit of its own. */
export interface Fn {
  node: N | null;
  name: string | null;
  parent: Fn | null;
  /** Names declared here, indexed by name and then enclosing scope node. */
  names: Map<string, Map<N, Name[]>>;
  /** Self-name of a named FunctionExpression, visible inside the function at lower precedence than parameters/locals. */
  selfName?: { name: string; entry: Name };
  /** Shared AST parent links so lookup walks only enclosing scopes. */
  parentOf: Map<N, N>;
}

export interface Ctx {
  path: string;
  text: string;
  kinds: ReadonlyMap<string, Binding["type"]>;
  /**
   * Every node in pre-order: source order, except inside a template literal (its strings come before its
   * expressions). A node's subtree is the run `nodes[index(n)] … nodes[subtreeEnd[index(n)] - 1]`.
   */
  nodes: N[];
  index: Map<N, number>;
  subtreeEnd: number[];
  parent: Map<N, N>;
  fnOf: Map<N, Fn>;
  /** Worker handlers by name: the function when this file defines it, and the node that names it. */
  handlers: Map<HandlerName, Handler>;
  /** The default export may hold handlers this file does not show (a wrapper call, an import, a spread). */
  opaqueDefault: boolean;
  /** Top-level functions of this file by name, so calls into them can be followed. */
  functions: Map<string, N>;
  doBaseImports: ReadonlySet<string>;
  cfWorkersNamespaces: ReadonlySet<string>;
  superClassCache?: Map<N, SuperClassKind>;
  cfWorkersNsCache?: Map<N, boolean>;
  /** Object patterns that destructure the env: `const { KV } = env`, `fetch(req, { KV })`. */
  envPatterns: Set<N>;
  lineStarts: number[];
}

type WithoutKey<T> = T extends unknown ? Omit<T, "key"> : never;
/** A fact before its key: `symbol` names it, `at` orders repeats (spec §6.4). */
export type Draft = { symbol: string; at: number; fact: WithoutKey<CodeFact> };

const HANDLER_NAMES = ["fetch", "scheduled", "queue", "email", "tail"] as const;
export type HandlerName = (typeof HANDLER_NAMES)[number];
const isHandlerName = (s: unknown): s is HandlerName => HANDLER_NAMES.some((h) => h === s);

const WRAPPERS = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "ParenthesizedExpression",
  "ChainExpression",
]);
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

export function unwrap(n: N): N {
  let x = n;
  while (WRAPPERS.has(x.type)) x = x.expression;
  return x;
}

export const isFunction = (n: N | null | undefined): n is N => !!n && FUNCTIONS.has(n.type);

/** TypeScript erases a leading `this` parameter before callers supply arguments. */
export const runtimeParam = (fn: N, index: number): N | undefined => fn.params[fn.params[0]?.name === "this" ? index + 1 : index];

export const within = (n: N, outer: N): boolean => n.start >= outer.start && n.end <= outer.end;

/** The following statements in the same list can run after this statement falls through. */
export function afterStatement(statement: N, read: N, ctx: Ctx): boolean {
  const block = ctx.parent.get(statement);
  return read.start >= statement.end && !!block && (block.type === "BlockStatement" || block.type === "SwitchCase" || block.type === "Program") && within(read, block);
}

const EXIT_BREAK_CONTAINERS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement", "SwitchStatement"]);
const EXIT_CONTINUE_CONTAINERS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

/**
 * Whether an abrupt completion (`return`, uncaught `throw`, or escaping `break`/`continue`) inside an enclosing `finally`
 * block can override `retStmt` instead of letting its return value reach the caller.
 */
export function finallyMayOverrideReturn(retStmt: N, fn: N | null | undefined, ctx: Ctx): boolean {
  const retFn = ctx.fnOf.get(retStmt);
  const owner = fn ?? retFn?.node;
  const caughtIn = (node: N, stop: N): boolean => {
    for (let c: N | undefined = node, p = ctx.parent.get(c); c && c !== stop && p; c = p, p = ctx.parent.get(p)) {
      if (p.type === "TryStatement" && p.block === c && p.handler) return true;
    }
    return false;
  };
  const jumpContainedIn = (node: N, stop: N, isContinue: boolean): boolean => {
    const label = node.label?.name as string | undefined;
    for (let p = ctx.parent.get(node); p && p !== stop; p = ctx.parent.get(p)) {
      if (label !== undefined) {
        if (p.type === "LabeledStatement" && p.label?.name === label) return true;
      } else if ((isContinue ? EXIT_CONTINUE_CONTAINERS : EXIT_BREAK_CONTAINERS).has(p.type)) {
        return true;
      }
    }
    return false;
  };
  for (let cur: N | undefined = retStmt, p = ctx.parent.get(cur); cur && p && p !== owner; cur = p, p = ctx.parent.get(p)) {
    if (p.type !== "TryStatement" || !p.finalizer || cur === p.finalizer) continue;
    for (const n of nodesWithin(ctx, p.finalizer)) {
      if (owner ? ctx.fnOf.get(n)?.node !== owner : ctx.fnOf.get(n) !== retFn) continue;
      if (n.type === "ReturnStatement") return true;
      if (n.type === "ThrowStatement" && !caughtIn(n, p.finalizer)) return true;
      if ((n.type === "BreakStatement" || n.type === "ContinueStatement") && !jumpContainedIn(n, p.finalizer, n.type === "ContinueStatement")) {
        return true;
      }
    }
  }
  return false;
}

// Nodes whose `let`, `const`, class and function declarations are visible only inside them (with functions).
const BLOCKS = new Set(["BlockStatement", "StaticBlock", "SwitchStatement", "Program"]);
// Loops whose head may declare a `let` or `const` visible only in the loop.
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement"]);

function hasParameterExpression(p: N | null): boolean {
  if (!p) return false;
  if (p.type === "AssignmentPattern") return true;
  if (p.type === "RestElement") return hasParameterExpression(p.argument);
  if (p.type === "ArrayPattern") return p.elements.some(hasParameterExpression);
  return p.type === "ObjectPattern" && p.properties.some((q: N) => q.computed || hasParameterExpression(q.value ?? q.argument));
}

/**
 * The node a declaration (a VariableDeclaration, a function or a class) is visible in: a `var`'s function (or the
 * module), the loop whose head declares a `let` or `const`, else the block around it. A function declared directly in
 * a function's body shares that function's scope with its parameters and `var`s, so a `var` of its name sets it again.
 */
export function declaredIn(decl: N, ctx: Ctx): N {
  const program = ctx.nodes[0]!;
  if (decl.type === "VariableDeclaration" && decl.kind === "var") {
    const fn = ctx.fnOf.get(decl)?.node;
    return fn?.params.some(hasParameterExpression) ? fn.body : (fn ?? program);
  }
  let p = ctx.parent.get(decl);
  if (decl.type === "VariableDeclaration" && p && LOOPS.has(p.type)) return p;
  while (p && !BLOCKS.has(p.type) && !isFunction(p)) p = ctx.parent.get(p);
  const owner = p ? ctx.parent.get(p) : undefined;
  return decl.type === "FunctionDeclaration" && isFunction(owner) && owner.body === p && !owner.params.some(hasParameterExpression) ? owner : (p ?? program);
}

/** A static property or member key: `a`, `["a"]`, `1`, `#a`; null when computed. */
export function keyName(key: N, computed: boolean): string | null {
  if (!computed && key.type === "Identifier") return key.name;
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) return String(key.value);
  return null;
}

export const memberName = (m: N): string | null => (m.type === "MemberExpression" ? keyName(m.property, m.computed) : null);

/** A binding name read off the env. One that holds a home path is not read, as a computed `env[x]`'s is not (decision 21). */
export const envBindingName = (name: string | null): string | null => (name !== null && holdsHomePath(name) ? null : name);

/** The value of a string literal or of a template literal without substitutions. */
export function literalString(n: N | null | undefined): string | null {
  if (!n) return null;
  const x = unwrap(n);
  if (x.type === "Literal" && typeof x.value === "string") return x.value;
  if (x.type === "TemplateLiteral" && x.expressions.length === 0) return x.quasis[0]?.value.cooked ?? null;
  return null;
}

function lookup<T>(fn: Fn, get: (f: Fn) => T | undefined): T | undefined {
  for (let f: Fn | null = fn; f; f = f.parent) {
    const v = get(f);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** The innermost declarations around a reference in this function. */
function nameGroupAt(fn: Fn, name: string, anchor: N): Name[] | undefined {
  const byScope = fn.names.get(name);
  if (byScope) {
    for (let cur: N | undefined = anchor; cur; cur = fn.parentOf.get(cur)) {
      const hit = byScope.get(cur);
      if (hit) return hit;
      if (cur === fn.node) break;
    }
  }
  if (fn.selfName && fn.selfName.name === name && (!fn.node || within(anchor, fn.node))) return [fn.selfName.entry];
  return undefined;
}

// Loops whose body/clauses may re-execute a write before an earlier-position read in a later iteration.
const ALL_LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

function sharedLoop(ref: N, writeNode: N, scope: N, parentOf: Map<N, N>): boolean {
  for (let cur: N | undefined = ref; cur; cur = parentOf.get(cur)) {
    if (ALL_LOOPS.has(cur.type) && within(writeNode, cur)) return true;
    if (cur === scope) break;
  }
  return false;
}

function writeBlocksRef(w: { node: N; fn: Fn }, ref: N, refFn: Fn, scope: N): boolean {
  return w.fn !== refFn || ref.end > w.node.start || sharedLoop(ref, w.node, scope, refFn.parentOf);
}

/** A compatible declaration for this name. Null covers ambiguous redeclarations and undefined covers globals. */
function nameAt(fn: Fn, ref: N, bindingValue = false, refFn: Fn = fn): Name | null | undefined {
  const group = nameGroupAt(fn, ref.name, ref);
  if (!group) return undefined;
  if (group.length === 1) {
    const only = group[0]!;
    if (!bindingValue) return only;
    if (only.iterates && (!only.iteratesNode || only.fn !== refFn || writeBlocksRef({ node: only.iteratesNode, fn: only.fn }, ref, refFn, only.scope))) {
      return null;
    }
    if (only.writes && only.writes.some((w) => writeBlocksRef(w, ref, refFn, only.scope))) return null;
    return only;
  }
  if (!group.every((d) => d.kind === "var" || d.kind === "param")) return null;
  // A bare `var x;` shares the existing binding and performs no assignment.
  if (bindingValue) {
    if (group.some((d) => d.iterates && (!d.iteratesNode || d.fn !== refFn || writeBlocksRef({ node: d.iteratesNode, fn: d.fn }, ref, refFn, d.scope)))) {
      return null;
    }
    if (group.some((d) => d.writes && d.writes.some((w) => writeBlocksRef(w, ref, refFn, d.scope)))) return null;
  }
  const values = group.filter((d) => {
    if (d.kind === "var" && !d.site.init && !d.iterates) return false;
    if (bindingValue && d.kind === "var" && d.site.init && d.fn === refFn && ref.end <= d.site.start && !sharedLoop(ref, d.site, d.scope, refFn.parentOf)) {
      return false;
    }
    return true;
  });
  if (values.length <= 1) return values[0] ?? (bindingValue ? null : group[0]);
  if (!bindingValue) return null;
  const first = values[0]!;
  first.resolve?.();
  for (const d of values.slice(1)) {
    d.resolve?.();
    if ((!first.env && first.binding === null) || d.env !== first.env || d.binding !== first.binding) return null;
  }
  return first;
}

/** The declaration an identifier means: the innermost around it in `fn` or a function around `fn`; undefined for a global. */
const declOf = (ref: N, fn: Fn): Name | null | undefined => lookup(fn, (f) => nameAt(f, ref));

/** Whether a declaration in the file binds the name `ref` reads, so it is not a global there. */
export const declared = (ref: N, fn: Fn): boolean => declOf(ref, fn) !== undefined;

/** Whether a top-level declaration binding `id` is single-declared and never written or iterated. */
export function isUnwrittenModuleLocal(id: N, ctx: Ctx): boolean {
  const containing = ctx.fnOf.get(id);
  const parent = ctx.parent.get(id);
  // A function declaration's identifier is visited inside the function, but its binding belongs to the outer scope.
  const fn = parent?.type === "FunctionDeclaration" && parent.id === id ? containing?.parent : containing;
  if (!fn || fn.parent !== null) return false;
  const group = nameGroupAt(fn, id.name, id);
  return group?.length === 1 && !group[0]!.written && !group[0]!.iterates;
}

/**
 * The declaration `ref` means, and where it is visible: two references read the same variable only when this is the
 * same object. Undefined for a global; null when two declarations in one scope leave it not known (see nameAt).
 */
export const declarationOf = (ref: N, ctx: Ctx): Readonly<{ scope: N; site: N }> | null | undefined => declOf(ref, ctx.fnOf.get(ref)!);

function heldBy(ref: N, fn: Fn): Name | null | undefined {
  const d = lookup(fn, (f) => nameAt(f, ref, true, fn));
  // Within one function a variable's initializer cannot reach an earlier read.
  if (d?.site.type === "VariableDeclarator" && ref.start < d.site.end && within(d.site, fn.node ?? d.scope)) return null;
  d?.resolve?.();
  return d;
}

/** The direct local callee, null for a local of unknown value, undefined for an import, global or member call. */
export function localFunctionAt(callee: N, fn: Fn): N | null | undefined {
  if (callee.type !== "Identifier") return isFunction(callee) ? callee : undefined;
  const decl = heldBy(callee, fn);
  if (!decl) return decl;
  const site = decl.site;
  if (site.type.startsWith("Import") || site.type === "TSImportEqualsDeclaration") return undefined;
  const value = site.type === "VariableDeclarator" ? site.init && unwrap(site.init) : site;
  return isFunction(value) ? value : null;
}

export function isBuildEnv(expr: N, fn: Fn): boolean {
  const e = unwrap(expr);
  if (memberName(e) !== "env") return false;
  const base = unwrap(e.object);
  return (base.type === "MetaProperty" && base.meta.name === "import") ||
    (base.type === "Identifier" && base.name === "process" && !declared(base, fn));
}

/** Whether `expr` is the Worker env: `env`, a handler's env parameter, `this.env`, `c.env`. */
export function isEnvRoot(expr: N, fn: Fn): boolean {
  const e = unwrap(expr);
  if (e.type === "Identifier") {
    const d = heldBy(e, fn);
    return d === undefined ? e.name === "env" : d?.env === true;
  }
  if (e.type === "MemberExpression" && memberName(e) === "env") {
    const base = unwrap(e.object);
    if (base.type === "Identifier" && base.name === "process") return heldBy(base, fn)?.envProperty === true;
    return !isBuildEnv(e, fn);
  }
  return false;
}

/** Whether `expr` might hold the Worker env, but control flow / reassignment prevented static resolution. */
export function isUncertainEnv(expr: N, fn: Fn, seen = new Set<N>()): boolean {
  const e = unwrap(expr);
  if (seen.has(e)) return false;
  seen.add(e);
  if (e.type === "Identifier") {
    const d = heldBy(e, fn);
    if (d === undefined) return false;
    if (d !== null) return Boolean(!d.env && d.maybeEnv);
    const group = lookup(fn, (f) => nameGroupAt(f, e.name, e)) ?? [];
    for (const g of group) g.resolve?.();
    return group.some((g) => g.env || g.maybeEnv);
  }
  if (e.type === "MemberExpression" && memberName(e) === "env") {
    const base = unwrap(e.object);
    if (base.type === "Identifier" && base.name === "process" && declared(base, fn)) {
      const d = heldBy(base, fn);
      if (d === null) {
        const group = lookup(fn, (f) => nameGroupAt(f, base.name, base)) ?? [];
        for (const g of group) g.resolve?.();
        return group.some((g) => g.envProperty);
      }
    }
    return false;
  }
  if (e.type === "ConditionalExpression") return !isEnvRoot(e, fn) && (isEnvRoot(e.consequent, fn) || isEnvRoot(e.alternate, fn) || isUncertainEnv(e.consequent, fn, seen) || isUncertainEnv(e.alternate, fn, seen));
  if (e.type === "LogicalExpression") return !isEnvRoot(e, fn) && (isEnvRoot(e.left, fn) || isEnvRoot(e.right, fn) || isUncertainEnv(e.left, fn, seen) || isUncertainEnv(e.right, fn, seen));
  return false;
}

/** Binding names `expr` might hold when reassignment or branching prevents static resolution. */
export function uncertainBindingNames(expr: N, fn: Fn, seen = new Set<N>()): Set<string> {
  const out = new Set<string>();
  const addFrom = (n: N) => {
    const b = bindingOf(n, fn);
    if (b) out.add(b.name);
    for (const name of uncertainBindingNames(n, fn, seen)) out.add(name);
  };
  const e = unwrap(expr);
  if (seen.has(e)) return out;
  seen.add(e);
  if (e.type === "CallExpression" && memberName(unwrap(e.callee)) === "withSession") {
    return uncertainBindingNames(unwrap(e.callee).object, fn, seen);
  }
  if (e.type === "Identifier") {
    const d = heldBy(e, fn);
    if (d === undefined) return out;
    if (d !== null) {
      if (d.binding === null && d.maybeBindings) for (const b of d.maybeBindings) out.add(b);
      return out;
    }
    const group = lookup(fn, (f) => nameGroupAt(f, e.name, e)) ?? [];
    for (const g of group) {
      g.resolve?.();
      if (g.binding !== null) out.add(g.binding);
      if (g.maybeBindings) for (const b of g.maybeBindings) out.add(b);
    }
    return out;
  }
  if (e.type === "ConditionalExpression") {
    addFrom(e.consequent);
    addFrom(e.alternate);
  } else if (e.type === "LogicalExpression") {
    addFrom(e.left);
    addFrom(e.right);
  }
  return out;
}

/** Whether an identifier only names something (a key, a member, a label, a type, what a declaration or pattern binds) rather than reads a value. */
export function namesOnly(ctx: Ctx, id: N): boolean {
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

/** The binding `expr` reads: `env.X`, `this.env.X`, a D1 session of one, or a local alias of one. */
export function bindingOf(expr: N, fn: Fn): { name: string; at: N } | null {
  const e = unwrap(expr);
  // `env.DB.withSession(…)` runs SQL on the same database, so its handle counts as the binding.
  if (e.type === "CallExpression" && memberName(unwrap(e.callee)) === "withSession") return bindingOf(unwrap(e.callee).object, fn);
  if (e.type === "Identifier") {
    const name = heldBy(e, fn)?.binding;
    return typeof name === "string" ? { name, at: e } : null;
  }
  const name = envBindingName(memberName(e));
  return name !== null && isEnvRoot(e.object, fn) ? { name, at: e.property } : null;
}

export interface BindingCall {
  binding: string;
  method: string;
  kind: Binding["type"] | undefined;
  call: N;
  fn: Fn;
}

/** A call `<binding>.<method>(…)`, with the binding's kind from the loaded config. */
export function bindingCall(n: N, ctx: Ctx): BindingCall | null {
  if (n.type !== "CallExpression") return null;
  const callee = unwrap(n.callee);
  const method = memberName(callee);
  if (method === null) return null;
  const fn = ctx.fnOf.get(n)!;
  const b = bindingOf(callee.object, fn);
  return b ? { binding: b.name, method, kind: ctx.kinds.get(b.name), call: n, fn } : null;
}

/** The innermost named function: anonymous callbacks belong to the function around them. */
export function unitOf(fn: Fn): Fn {
  let f = fn;
  while (f.name === null && f.parent) f = f.parent;
  return f;
}

export const unitName = (fn: Fn): string => unitOf(fn).name ?? "<module>";

/** Climbs past awaits and TS wrappers: the outermost node that still holds `n`'s value, and its parent. */
export function outerOf(n: N, ctx: Ctx): { cur: N; parent: N | undefined } {
  let cur = n;
  let parent = ctx.parent.get(cur);
  while (parent && (parent.type === "AwaitExpression" || unwrap(parent) !== parent)) {
    cur = parent;
    parent = ctx.parent.get(parent);
  }
  return { cur, parent };
}

/** Nodes inside `n`, `n` included: a slice of the pre-order list, so a scan per function stays linear in total. */
export function nodesWithin(ctx: Ctx, n: N): N[] {
  const i = ctx.index.get(n)!;
  return ctx.nodes.slice(i, ctx.subtreeEnd[i]);
}

/** 0-based index of the line holding `offset` (oxc offsets are UTF-16 indexes, like JS strings). */
export function lineIndex(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

export function locAt(ctx: Ctx, offset: number): Loc {
  const i = lineIndex(ctx.lineStarts, offset);
  return { file: ctx.path, line: i + 1, column: offset - ctx.lineStarts[i]! };
}

/** `path:line`, the scope item for a spot the scanner could not follow. */
export const spot = (ctx: Ctx, n: N): string => `${ctx.path}:${locAt(ctx, n.start).line}`.slice(0, 300);

/** Source text with runs of whitespace collapsed outside strings, so formatting does not change a comparison but the text of a string does. */
export function sourceOf(ctx: Ctx, n: N): string {
  const strings = nodesWithin(ctx, n)
    .filter((x) => (x.type === "Literal" && typeof x.value === "string") || x.type === "TemplateElement")
    .sort((a, b) => a.start - b.start);
  let out = "";
  let at = n.start;
  for (const s of strings) {
    out += ctx.text.slice(at, s.start).replace(/\s+/g, " ") + ctx.text.slice(s.start, s.end);
    at = s.end;
  }
  return out + ctx.text.slice(at, n.end).replace(/\s+/g, " ");
}

function className(cls: N | undefined, ctx: Ctx): string | null {
  if (!cls) return null;
  if (cls.id?.name) return cls.id.name;
  const p = ctx.parent.get(cls);
  return p?.type === "VariableDeclarator" && p.id.type === "Identifier" ? p.id.name : null;
}

/** The name a function is known by: declared, assigned, a method (`Class.method` for classes), else null. */
function functionName(node: N, ctx: Ctx): string | null {
  if (node.type === "FunctionDeclaration") {
    return node.id?.name ?? (ctx.parent.get(node)?.type === "ExportDefaultDeclaration" ? "default" : null);
  }
  let child = node;
  let p = ctx.parent.get(node);
  while (p && WRAPPERS.has(p.type)) {
    child = p;
    p = ctx.parent.get(p);
  }
  if (p?.type === "VariableDeclarator" && p.init === child && p.id.type === "Identifier") return p.id.name;
  if (p?.type === "Property" && p.value === child) return keyName(p.key, p.computed);
  if ((p?.type === "MethodDefinition" || p?.type === "PropertyDefinition") && p.value === child) {
    const key = keyName(p.key, p.computed);
    const cls = className(ctx.parent.get(ctx.parent.get(p)!), ctx);
    return key === null ? null : cls ? `${cls}.${key}` : key;
  }
  if (p?.type === "AssignmentExpression" && p.right === child) return p.left.type === "Identifier" ? p.left.name : memberName(p.left);
  if (p?.type === "ExportDefaultDeclaration") return "default";
  return node.id?.name ?? null;
}

/** What a top-level name holds: its function or class declaration, or the initialiser of its `const`. */
export function topLevel(program: N, name: string): N | null {
  for (const s of program.body) {
    const d = s.type === "ExportNamedDeclaration" && s.declaration ? s.declaration : s;
    if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id?.name === name) return d;
    if (d.type === "VariableDeclaration") {
      for (const v of d.declarations) if (v.id.type === "Identifier" && v.id.name === name && v.init) return unwrap(v.init);
    }
  }
  return null;
}

const HOLDERS = new Set(["ObjectExpression", "ClassDeclaration", "ClassExpression"]);
// A member holding one of these is data, not a handler: the `fetch: { … }` of a tracing config.
const DATA = new Set(["ObjectExpression", "ArrayExpression", "Literal", "TemplateLiteral"]);
// Names and wrapper calls followed: `withSentry(options, instrument(handler, config))` is two calls deep.
const HOLDER_DEPTH = 4;
const isRelative = (spec: unknown) => typeof spec === "string" && /^\.\.?(?:\/|$)/.test(spec);

/** Whether `name` is the default import of a relative module, whose default export is examined in that file. */
const importsRelativeDefault = (program: N, name: string): boolean =>
  program.body.some(
    (s: N) => s.type === "ImportDeclaration" && isRelative(s.source.value) && s.specifiers.some((sp: N) => sp.type === "ImportDefaultSpecifier" && sp.local.name === name),
  );

type Handler = { fn: N | null; at: N; wrapper?: N };

/** The function a handler value is or names (a top-level function), else null: imported, or not a function. */
function fnOrRef(program: N, v: N): N | null {
  const x = unwrap(v);
  const target = x.type === "Identifier" ? topLevel(program, x.name) : x;
  return isFunction(target) ? target : null;
}

/** The handlers an object or class offers: methods, and members naming a function. A spread or computed key can add any. */
function membersOf(program: N, holder: N): { offered: [HandlerName, Handler][]; opaque: boolean } {
  const offered: [HandlerName, Handler][] = [];
  let opaque = false;
  for (const m of holder.type === "ObjectExpression" ? holder.properties : holder.body.body) {
    const name = m.type === "Property" || ((m.type === "MethodDefinition" || m.type === "PropertyDefinition") && !m.static) ? keyName(m.key, m.computed) : null;
    if (name === null && (m.type === "SpreadElement" || m.computed)) opaque = true;
    else if (!isHandlerName(name) || (m.type === "MethodDefinition" && m.kind !== "method") || !m.value || DATA.has(unwrap(m.value).type)) continue;
    else offered.push([name, { fn: m.type === "MethodDefinition" ? m.value : fnOrRef(program, m.value), at: m.key }]);
  }
  return { offered, opaque };
}

/**
 * The objects and classes a default export takes its handlers from: the value, a top-level name, or the arguments
 * of a wrapper call (`Sentry.withSentry(options, handler)`, `instrument(handler, config)`) that offer a handler;
 * function arguments and other objects are options. `opaque` when it can hide handlers: a call or `new` with no
 * such argument (`new Hono({ strict: false })`), a member, a name not declared here, and any argument beside a
 * handler that may hold one (an import, a spread, a call's result). A function or literal holds none.
 */
function defaultHolders(program: N, value: N, depth: number): { holders: N[]; opaque: boolean; wrapper?: N } {
  const x = unwrap(value);
  if (HOLDERS.has(x.type)) return { holders: [x], opaque: false };
  if (x.type === "Identifier") {
    const top = depth < HOLDER_DEPTH ? topLevel(program, x.name) : null;
    return top ? defaultHolders(program, top, depth + 1) : { holders: [], opaque: !importsRelativeDefault(program, x.name) };
  }
  if ((x.type === "CallExpression" || x.type === "NewExpression") && depth < HOLDER_DEPTH) {
    const args = x.arguments.flatMap((a: N) => (isFunction(unwrap(a)) ? [] : [defaultHolders(program, a, depth + 1)]));
    const all: N[] = args.flatMap((a: { holders: N[] }) => a.holders);
    const holders = all.filter((h) => membersOf(program, h).offered.length > 0);
    const hidden = args.some((a: { opaque: boolean }) => a.opaque) || all.some((h) => membersOf(program, h).opaque);
    return { holders, opaque: holders.length === 0 || hidden, wrapper: x };
  }
  return { holders: [], opaque: !(FUNCTIONS.has(x.type) || x.type === "Literal" || x.type === "TemplateLiteral") };
}

/**
 * Handlers of the default export (`export default`, `export { x as default }`; see defaultHolders) and exported
 * handler functions. A handler two holders both offer is kept without a body, and the default export is opaque.
 */
function handlersOf(program: N): { handlers: Ctx["handlers"]; opaqueDefault: boolean } {
  const out: Ctx["handlers"] = new Map();
  let opaque = false;
  const offered = new Map<HandlerName, Handler[]>();
  const take = ({ holders, opaque: hidden, wrapper }: ReturnType<typeof defaultHolders>) => {
    opaque ||= hidden;
    for (const h of holders) {
      const members = membersOf(program, h);
      opaque ||= members.opaque;
      for (const [name, handler] of members.offered) offered.set(name, [...(offered.get(name) ?? []), wrapper ? { ...handler, wrapper } : handler]);
    }
  };
  for (const s of program.body) {
    if (s.type === "ExportDefaultDeclaration") take(defaultHolders(program, s.declaration, 0));
    if (s.type !== "ExportNamedDeclaration") continue;
    for (const sp of s.specifiers ?? []) {
      if ((sp.exported.name ?? sp.exported.value) !== "default") continue;
      // `export { default } from "./worker"` passes on a default export that is examined in that module.
      if (s.source) opaque ||= !(isRelative(s.source.value) && (sp.local.name ?? sp.local.value) === "default");
      else take(defaultHolders(program, sp.local, 0));
    }
  }
  for (const [name, list] of offered) {
    // Which one runs is not known: the handler is kept, with no body to examine.
    out.set(name, list.length === 1 ? list[0]! : { fn: null, at: list[0]!.at });
    if (list.length > 1) opaque = true;
  }
  for (const s of program.body) {
    const d = s.type === "ExportNamedDeclaration" ? s.declaration : null;
    if (d?.type === "FunctionDeclaration" && isHandlerName(d.id?.name) && !out.has(d.id.name)) out.set(d.id.name, { fn: d, at: d.id });
    if (d?.type === "VariableDeclaration") {
      for (const v of d.declarations) {
        const fn = v.init ? fnOrRef(program, v.init) : null;
        if (v.id.type === "Identifier" && isHandlerName(v.id.name) && fn && !out.has(v.id.name)) out.set(v.id.name, { fn, at: v.id });
      }
    }
  }
  return { handlers: out, opaqueDefault: opaque };
}

function topFunctions(program: N): Map<string, N> {
  const out = new Map<string, N>();
  for (const s of program.body) {
    const d = (s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration") && s.declaration ? s.declaration : s;
    if (d.type === "FunctionDeclaration" && d.id) out.set(d.id.name, d);
    if (d.type === "VariableDeclaration") {
      for (const v of d.declarations) if (v.id.type === "Identifier" && v.init && isFunction(unwrap(v.init))) out.set(v.id.name, unwrap(v.init));
    }
  }
  return out;
}

function isCfWorkersNamespace(expr: N, ctx: Ctx): boolean {
  const cache = ctx.cfWorkersNsCache;
  const seen = new Set<N>();
  const path: N[] = [];
  let cur = expr;
  let result = false;
  while (true) {
    cur = unwrap(cur);
    const cached = cache?.get(cur);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    if (cur.type !== "Identifier" || seen.has(cur)) break;
    seen.add(cur);
    path.push(cur);
    const d = ctx.fnOf.has(cur) ? declarationOf(cur, ctx) : undefined;
    if (!d || d.scope !== ctx.nodes[0]) break;
    const { site } = d;
    if (site.type === "ImportNamespaceSpecifier") {
      result = ctx.cfWorkersNamespaces.has(cur.name);
      break;
    }
    if (site.type !== "VariableDeclarator" || site.id?.type !== "Identifier" ||
      !isUnwrittenModuleLocal(site.id, ctx) || !site.init || site.end > cur.start) break;
    const cachedSite = cache?.get(site);
    if (cachedSite !== undefined) {
      result = cachedSite;
      break;
    }
    if (seen.has(site)) break;
    seen.add(site);
    path.push(site);
    cur = site.init;
  }
  if (cache) for (const node of path) cache.set(node, result);
  return result;
}

export function classifySuperClass(superClass: N | null | undefined, ctx?: Ctx): SuperClassKind {
  const cache = ctx?.superClassCache;
  const seen = new Set<N>();
  const path: N[] = [];
  let base = superClass;
  let result: SuperClassKind = "non_do";
  while (base) {
    const x = unwrap(base);
    const cached = cache?.get(x);
    if (cached !== undefined) {
      result = cached;
      break;
    }
    if (seen.has(x)) {
      result = "unknown";
      break;
    }
    seen.add(x);
    path.push(x);
    if (x.type === "MemberExpression") {
      result = !x.optional && memberName(x) === "DurableObject" && ctx && isCfWorkersNamespace(x.object, ctx) ? "do" : "unknown";
      break;
    }
    if (x.type !== "Identifier") {
      result = "unknown";
      break;
    }
    const d = ctx?.fnOf.has(x) ? declarationOf(x, ctx) : undefined;
    if (d === undefined) {
      result = x.name === "DurableObject" || ctx?.doBaseImports.has(x.name) ? "do" : "unknown";
      break;
    }
    if (d === null || !ctx || d.scope !== ctx.nodes[0]) {
      result = "unknown";
      break;
    }
    const { site } = d;
    if (site.type === "ImportSpecifier") {
      result = ctx.doBaseImports.has(x.name) ? "do" : "unknown";
      break;
    }
    // A reference can reuse a declaration's result only after that declaration has initialized.
    if (site.id?.type !== "Identifier" || !isUnwrittenModuleLocal(site.id, ctx) || site.end > x.start) {
      result = "unknown";
      break;
    }
    const cachedSite = cache?.get(site);
    if (cachedSite !== undefined) {
      result = cachedSite;
      break;
    }
    if (seen.has(site)) {
      result = "unknown";
      break;
    }
    seen.add(site);
    path.push(site);
    if (site.type === "ClassDeclaration") base = site.superClass;
    else if (site.type === "VariableDeclarator" && site.init) {
      const init = unwrap(site.init);
      base = init.type === "ClassExpression" ? init.superClass : init;
    } else {
      result = "unknown";
      break;
    }
  }
  if (cache) for (const node of path) cache.set(node, result);
  return result;
}

export const isDurableObjectBase = (s: N | null | undefined, ctx?: Ctx): boolean => classifySuperClass(s, ctx) === "do";

/** `constructor(ctx, env)` of a Durable Object class: its second parameter is the env. */
function isDoConstructor(node: N, ctx: Ctx): boolean {
  const m = ctx.parent.get(node);
  if (m?.type !== "MethodDefinition" || m.kind !== "constructor") return false;
  return isDurableObjectBase(ctx.parent.get(ctx.parent.get(m)!)?.superClass, ctx);
}

/** Names a binding pattern declares: `x`, `{ a, b: c }`, `[d, ...e]`, `f = 1`. */
export function boundNames(p: N | null | undefined): string[] {
  if (!p) return [];
  if (p.type === "Identifier") return [p.name];
  if (p.type === "AssignmentPattern") return boundNames(p.left);
  if (p.type === "RestElement") return boundNames(p.argument);
  if (p.type === "ArrayPattern") return p.elements.flatMap(boundNames);
  if (p.type === "ObjectPattern") return p.properties.flatMap((q: N) => boundNames(q.type === "RestElement" ? q.argument : q.value));
  return [];
}

function declare(fn: Fn, name: string, scope: N, site: N, kind?: Name["kind"]): Name {
  const entry: Name = { scope, site, fn, env: false, binding: null, kind };
  const byScope = fn.names.get(name) ?? fn.names.set(name, new Map()).get(name)!;
  (byScope.get(scope) ?? byScope.set(scope, []).get(scope)!).push(entry);
  return entry;
}

function declareEnvParam(param: N, fn: Fn) {
  const pattern = param.type === "AssignmentPattern" ? param.left : param;
  const names = new Map(boundNames(pattern).map((name) => [name, declare(fn, name, fn.node!, pattern, "param")]));
  return { pattern, names };
}

/** A parameter that holds the env: its name, or the bindings the pattern takes from it. */
function bindEnvParam({ pattern, names }: ReturnType<typeof declareEnvParam>, ctx: Ctx): void {
  if (pattern.type === "Identifier") names.get(pattern.name)!.env = true;
  else if (pattern.type === "ObjectPattern") destructureEnv(pattern, names, ctx);
}

const BINDING_TYPES = new Map<string, Binding["type"]>([
  ["D1Database", "d1"], ["KVNamespace", "kv"], ["Queue", "queue_producer"], ["R2Bucket", "r2"], ["DurableObjectNamespace", "durable_object"],
]);

/** A named env type or an inline type with a platform binding matching the config describes the Worker env. */
function envTyped(param: N, ctx: Ctx): boolean {
  const p = param.type === "AssignmentPattern" ? param.left : param;
  const t = p.typeAnnotation?.typeAnnotation;
  const typeName = (type: N | undefined): string | null =>
    type?.type === "TSTypeReference" && type.typeName?.type === "Identifier" ? type.typeName.name : null;
  const name = typeName(t);
  if (name !== null) return name.endsWith("Env") && name !== "ProcessEnv";
  return t?.type === "TSTypeLiteral" && t.members.some((member: N) => {
    if (member.type !== "TSPropertySignature") return false;
    const key = keyName(member.key, member.computed);
    const kind = BINDING_TYPES.get(typeName(member.typeAnnotation?.typeAnnotation) ?? "");
    return key !== null && kind !== undefined && ctx.kinds.get(key) === kind;
  });
}

/** `scope`: where the names the pattern declares are visible. A nested pattern or a rest element is no binding. */
function destructureEnv(pattern: N, names: Map<string, Name>, ctx: Ctx): void {
  ctx.envPatterns.add(pattern);
  for (const prop of pattern.properties) {
    const key = prop.type === "Property" ? envBindingName(keyName(prop.key, prop.computed)) : null;
    const local = prop.type === "Property" ? (prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value) : null;
    if (key !== null && local?.type === "Identifier") names.get(local.name)!.binding = key;
  }
}

/** A `const`, `let` or `var`: an alias of the env (`const e = env`) or of a binding (`const kv = env.KV`), or another value. */
function declareVariable(decl: N, fn: Fn, ctx: Ctx, processEscapes: Set<Name>): () => void {
  const declaration = ctx.parent.get(decl)!;
  const scope = declaredIn(declaration, ctx);
  const kind = declaration.kind === "var" ? "var" : undefined;
  const names = new Map(boundNames(decl.id).map((name) => [name, declare(fn, name, scope, decl, kind)]));
  const statement = ctx.parent.get(declaration);
  if (kind === "var" && (statement?.type === "ForInStatement" || statement?.type === "ForOfStatement") && statement.left === declaration) {
    for (const entry of names.values()) {
      entry.iterates = true;
      entry.iteratesNode = statement;
    }
  }
  let pending = true;
  const resolve = () => {
    if (!pending) return;
    pending = false;
    const init = decl.init ? unwrap(decl.init) : null;
    if (!init) {
      // With parameter defaults, a body `var x` sits in fn.body and is initialized from an unwritten parameter `x`.
      if (kind === "var" && fn.node && scope === fn.node.body) {
        for (const [name, entry] of names) {
          const params = fn.names.get(name)?.get(fn.node)?.filter((d) => d.kind === "param") ?? [];
          if (params.length === 1 && !params[0]!.written) {
            entry.env = params[0]!.env;
            entry.binding = params[0]!.binding;
          }
        }
      }
      return;
    }
    const env = isEnvRoot(init, fn);
    if (env && decl.id.type === "ObjectPattern") destructureEnv(decl.id, names, ctx);
    if (decl.id.type === "Identifier") {
      const entry = names.get(decl.id.name)!;
      entry.env = env;
      entry.binding = env ? null : (bindingOf(init, fn)?.name ?? null);
      if (!env && isUncertainEnv(init, fn)) entry.maybeEnv = true;
      if (!env && entry.binding === null) {
        const mb = uncertainBindingNames(init, fn);
        if (mb.size > 0) entry.maybeBindings = mb;
      }
      if (decl.id.name === "process" && declaration.kind === "const" && init.type === "ObjectExpression" &&
        !processEscapes.has(entry) && !statement?.type.startsWith("Export")) {
        const property = (init.properties as N[]).findLast((p) => p.type !== "Property" || keyName(p.key, p.computed) === null || keyName(p.key, p.computed) === "env");
        entry.envProperty = property?.type === "Property" && property.kind === "init" && keyName(property.key, property.computed) === "env" &&
          isEnvRoot(property.value, fn);
      }
    }
  };
  for (const entry of names.values()) entry.resolve = resolve;
  return resolve;
}

export function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** Walks the program once, iteratively, so a long `a + a + …` chain cannot overflow the stack. */
export function indexProgram(program: N, file: { path: string; text: string }, kinds: ReadonlyMap<string, Binding["type"]>): Ctx {
  const doBaseImports = new Set<string>();
  const cfWorkersNamespaces = new Set<string>();
  for (const s of program.body as N[]) {
    if (s.type !== "ImportDeclaration" || s.importKind === "type" || s.source?.value !== "cloudflare:workers") continue;
    for (const sp of s.specifiers as N[]) {
      if (sp.importKind === "type") continue;
      if (sp.type === "ImportSpecifier" && keyName(sp.imported, false) === "DurableObject") doBaseImports.add(sp.local.name);
      else if (sp.type === "ImportNamespaceSpecifier") cfWorkersNamespaces.add(sp.local.name);
    }
  }
  const parentMap = new Map<N, N>();
  const module: Fn = { node: null, name: "<module>", parent: null, names: new Map(), parentOf: parentMap };
  const { handlers, opaqueDefault } = handlersOf(program);
  const ctx: Ctx = {
    path: file.path,
    text: file.text,
    kinds,
    nodes: [],
    index: new Map(),
    subtreeEnd: [],
    parent: parentMap,
    fnOf: new Map(),
    handlers,
    opaqueDefault,
    functions: topFunctions(program),
    doBaseImports,
    cfWorkersNamespaces,
    envPatterns: new Set(),
    lineStarts: lineStartsOf(file.text),
  };
  const handlerFns = new Set([...ctx.handlers.values()].flatMap((h) => (h.fn ? [h.fn] : [])));
  const initializers: { decl: N; fn: Fn; names: Name[]; resolve: () => void }[] = [];
  const processRefs: N[] = [];
  const processEscapes = new Set<Name>();
  const assignments: { node: N; target: N }[] = [];
  const constructorParams: { node: N; param: ReturnType<typeof declareEnvParam> }[] = [];
  const stack: [N, N | null, Fn][] = [[program, null, module]];
  while (stack.length > 0) {
    const [node, parent, outer] = stack.pop()!;
    if (parent) ctx.parent.set(node, parent);
    ctx.index.set(node, ctx.nodes.length);
    ctx.nodes.push(node);
    let fn = outer;
    if (isFunction(node)) {
      fn = { node, name: functionName(node, ctx), parent: outer, names: new Map(), parentOf: parentMap };
      const envParam = runtimeParam(node, 1);
      for (const p of node.params) {
        if ((p === envParam && handlerFns.has(node)) || envTyped(p, ctx)) bindEnvParam(declareEnvParam(p, fn), ctx);
        else if (p === envParam && parent?.type === "MethodDefinition" && parent.kind === "constructor") {
          constructorParams.push({ node, param: declareEnvParam(p, fn) });
        } else for (const name of boundNames(p)) declare(fn, name, node, p, "param");
      }
      // A function declaration's name is declared around it; a named function expression's only inside it,
      // in an outer lexical record shadowed by parameters and locals.
      if (node.type === "FunctionDeclaration" && node.id) declare(outer, node.id.name, declaredIn(node, ctx), node);
      if (node.type === "FunctionExpression" && node.id) {
        fn.selfName = { name: node.id.name, entry: { scope: node, site: node, fn, env: false, binding: null } };
      }
    }
    ctx.fnOf.set(node, fn);
    // `declare const x` and the like only describe types: no value is bound.
    if (node.type === "VariableDeclarator" && !parent?.declare) {
      const resolve = declareVariable(node, fn, ctx, processEscapes);
      const declScope = declaredIn(parent!, ctx);
      const declaredEntries = boundNames(node.id).flatMap((name) => fn.names.get(name)?.get(declScope)?.filter((e) => e.site === node) ?? []);
      initializers.push({ decl: node, fn, names: declaredEntries, resolve });
    } else if (node.type === "Identifier" && node.name === "process") processRefs.push(node);
    else if (node.type === "CatchClause") for (const name of boundNames(node.param)) declare(fn, name, node, node);
    else if (node.type === "ClassDeclaration" && node.id && !node.declare) declare(fn, node.id.name, declaredIn(node, ctx), node);
    else if (node.type === "ClassExpression" && node.id) declare(fn, node.id.name, node, node);
    else if (node.type === "ImportDeclaration" && node.importKind !== "type") {
      for (const sp of node.specifiers) {
        if (sp.importKind === "type") continue;
        const name = declare(fn, sp.local.name, program, sp);
        name.env = node.source.value === "cloudflare:workers" && sp.type === "ImportSpecifier" && keyName(sp.imported, false) === "env";
      }
    } else if (node.type === "TSImportEqualsDeclaration") declare(fn, node.id.name, program, node);
    else if (node.type === "AssignmentExpression" || ((node.type === "ForInStatement" || node.type === "ForOfStatement") && node.left.type !== "VariableDeclaration")) {
      assignments.push({ node, target: unwrap(node.left) });
    } else if (node.type === "UpdateExpression") assignments.push({ node, target: unwrap(node.argument) });
    const keys = visitorKeys[node.type] ?? [];
    for (let k = keys.length - 1; k >= 0; k--) {
      const child = node[keys[k]!];
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i--) if (child[i]) stack.push([child[i], node, fn]);
      } else if (child && typeof child === "object" && typeof child.type === "string") stack.push([child, node, fn]);
    }
  }
  for (const { node, target } of assignments) {
    const fn = ctx.fnOf.get(target)!;
    for (const name of boundNames(target)) {
      for (const entry of lookup(fn, (f) => nameGroupAt(f, name, target)) ?? []) {
        entry.written = true;
        (entry.writes ??= []).push({ node, fn });
      }
    }
  }
  ctx.superClassCache = new Map();
  ctx.cfWorkersNsCache = new Map();
  // A constructor can inherit through a hoisted import or an alias whose writes are known only after indexing.
  for (const { node, param } of constructorParams) {
    if (isDoConstructor(node, ctx)) bindEnvParam(param, ctx);
  }
  for (const ref of processRefs) {
    const d = declOf(ref, ctx.fnOf.get(ref)!);
    if (!d || ref === d.site.id || namesOnly(ctx, ref)) continue;
    const { cur, parent } = outerOf(ref, ctx);
    if (parent?.object === cur && memberName(parent) === "env") {
      const access = outerOf(parent, ctx);
      if (access.parent?.type === "MemberExpression" && access.parent.object === access.cur) continue;
    }
    processEscapes.add(d);
  }
  for (const { resolve } of initializers) resolve();
  // Propagate uncertain env/binding reachability across later assignments and derived initializers.
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const { node, target } of assignments) {
      if (node.type !== "AssignmentExpression" || node.operator !== "=" || target.type !== "Identifier") continue;
      const fn = ctx.fnOf.get(node)!;
      const rhs = unwrap(node.right);
      const rhsEnv = isEnvRoot(rhs, fn) || isUncertainEnv(rhs, fn);
      const rhsBind = bindingOf(rhs, fn)?.name ?? null;
      const rhsUncertainBind = uncertainBindingNames(rhs, fn);
      for (const entry of lookup(fn, (f) => nameGroupAt(f, target.name, target)) ?? []) {
        if (rhsEnv && !entry.env && !entry.maybeEnv) {
          entry.maybeEnv = true;
          changed = true;
        }
        if (rhsBind !== null && entry.binding !== rhsBind && !entry.maybeBindings?.has(rhsBind)) {
          (entry.maybeBindings ??= new Set()).add(rhsBind);
          changed = true;
        }
        for (const b of rhsUncertainBind) {
          if (entry.binding !== b && !entry.maybeBindings?.has(b)) {
            (entry.maybeBindings ??= new Set()).add(b);
            changed = true;
          }
        }
      }
    }
    for (const { decl, fn, names } of initializers) {
      if (decl.id.type !== "Identifier" || !decl.init) continue;
      const entry = names[0];
      if (!entry) continue;
      const init = unwrap(decl.init);
      if (!entry.env && !entry.maybeEnv && (isEnvRoot(init, fn) || isUncertainEnv(init, fn))) {
        entry.maybeEnv = true;
        changed = true;
      }
      if (!entry.env && entry.binding === null) {
        const rhsUncertainBind = uncertainBindingNames(init, fn);
        for (const b of rhsUncertainBind) {
          if (!entry.maybeBindings?.has(b)) {
            (entry.maybeBindings ??= new Set()).add(b);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }
  // Descendants follow their node in pre-order; walking back, each node's end is known before its parent's.
  const end = ctx.subtreeEnd;
  for (let i = ctx.nodes.length - 1; i >= 0; i--) {
    end[i] = Math.max(end[i] ?? 0, i + 1);
    const p = ctx.parent.get(ctx.nodes[i]!);
    if (p) {
      const j = ctx.index.get(p)!;
      end[j] = Math.max(end[j] ?? 0, end[i]!);
    }
  }
  return ctx;
}
