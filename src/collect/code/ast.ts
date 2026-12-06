// AST index shared by the Worker patterns (spec §8.1). Runs inside the parser child only.
import { visitorKeys } from "oxc-parser";
import type { CodeFact } from "../../core/schema/code.ts";
import type { Loc, Scope } from "../../core/schema/common.ts";
import type { Binding } from "../../core/schema/config.ts";

/** An oxc ESTree node, loosely typed: callers check `type` before they read other fields. */
export type N = { type: string; start: number; end: number; [field: string]: any };

export type NotExamined = Scope["not_examined"];

/**
 * A name declared in a function: the node it is visible in, and whether it holds the Worker env (a handler's second
 * parameter, `const e = env`) or a binding (`const kv = env.KV`, `const { KV } = env`).
 */
type Name = { scope: N; env: boolean; binding: string | null };

/** A function scope. `name` is null for an anonymous callback, which does not start a unit of its own. */
export interface Fn {
  node: N | null;
  name: string | null;
  parent: Fn | null;
  /** Names declared here: parameters, locals, caught errors, functions and classes, and the module's imports. */
  names: Map<string, Name[]>;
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
  /** Local names bound by value imports: calls into them are not followed. */
  imported: Set<string>;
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

export const within = (n: N, outer: N): boolean => n.start >= outer.start && n.end <= outer.end;

// Nodes whose `let`, `const`, class and function declarations are visible only inside them (with functions).
const BLOCKS = new Set(["BlockStatement", "StaticBlock", "SwitchStatement", "Program"]);
// Loops whose head may declare a `let` or `const` visible only in the loop.
const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement"]);

/**
 * The node a declaration (a VariableDeclaration, a function or a class) is visible in: a `var`'s function (or the
 * module), the loop whose head declares a `let` or `const`, else the block around it. A function declared directly in
 * a function's body shares that function's scope with its parameters and `var`s, so a `var` of its name sets it again.
 */
export function declaredIn(decl: N, ctx: Ctx): N {
  const program = ctx.nodes[0]!;
  if (decl.type === "VariableDeclaration" && decl.kind === "var") return ctx.fnOf.get(decl)?.node ?? program;
  let p = ctx.parent.get(decl);
  if (decl.type === "VariableDeclaration" && p && LOOPS.has(p.type)) return p;
  while (p && !BLOCKS.has(p.type) && !isFunction(p)) p = ctx.parent.get(p);
  const owner = p ? ctx.parent.get(p) : undefined;
  return decl.type === "FunctionDeclaration" && isFunction(owner) && owner.body === p ? owner : (p ?? program);
}

/** A static property or member key: `a`, `["a"]`, `1`, `#a`; null when computed. */
export function keyName(key: N, computed: boolean): string | null {
  if (!computed && key.type === "Identifier") return key.name;
  if (key.type === "PrivateIdentifier") return `#${key.name}`;
  if (key.type === "Literal" && (typeof key.value === "string" || typeof key.value === "number")) return String(key.value);
  return null;
}

export const memberName = (m: N): string | null => (m.type === "MemberExpression" ? keyName(m.property, m.computed) : null);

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

/**
 * The declaration `ref` means among those `fn` makes: the innermost one around `ref`. Two in one scope that hold
 * different things (two `var`s) leave it not known: null. Undefined when none of them is around `ref`.
 */
function nameAt(fn: Fn, ref: N): Name | null | undefined {
  let best: Name | undefined;
  let clash = false;
  for (const d of fn.names.get(ref.name) ?? []) {
    if (!within(ref, d.scope)) continue;
    if (best && d.scope === best.scope) clash ||= d.env !== best.env || d.binding !== best.binding;
    else if (!best || within(d.scope, best.scope)) [best, clash] = [d, false];
  }
  return best && (clash ? null : best);
}

/** The declaration an identifier means: the innermost around it in `fn` or a function around `fn`; undefined for a global. */
const declOf = (ref: N, fn: Fn): Name | null | undefined => lookup(fn, (f) => nameAt(f, ref));

/** Whether a declaration in the file binds the name `ref` reads, so it is not a global there. */
export const declared = (ref: N, fn: Fn): boolean => declOf(ref, fn) !== undefined;

/**
 * The declaration `ref` means, and where it is visible: two references read the same variable only when this is the
 * same object. Undefined for a global; null when two declarations in one scope leave it not known (see nameAt).
 */
export const declarationOf = (ref: N, ctx: Ctx): { scope: N } | null | undefined => declOf(ref, ctx.fnOf.get(ref)!);

/** Whether `expr` is the Worker env: `env`, a handler's env parameter, `this.env`, `c.env`. */
export function isEnvRoot(expr: N, fn: Fn): boolean {
  const e = unwrap(expr);
  if (e.type === "Identifier") return e.name === "env" || declOf(e, fn)?.env === true;
  if (e.type === "MemberExpression" && memberName(e) === "env") {
    const base = unwrap(e.object);
    // process.env and import.meta.env hold build-time variables, not the Worker env.
    return !(base.type === "MetaProperty" || (base.type === "Identifier" && base.name === "process"));
  }
  return false;
}

/** The binding `expr` reads: `env.X`, `this.env.X`, a D1 session of one, or a local alias of one. */
export function bindingOf(expr: N, fn: Fn): { name: string; at: N } | null {
  const e = unwrap(expr);
  // `env.DB.withSession(…)` runs SQL on the same database, so its handle counts as the binding.
  if (e.type === "CallExpression" && memberName(unwrap(e.callee)) === "withSession") return bindingOf(unwrap(e.callee).object, fn);
  if (e.type === "Identifier") {
    const name = declOf(e, fn)?.binding;
    return typeof name === "string" ? { name, at: e } : null;
  }
  const name = memberName(e);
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

function importedNames(program: N): Set<string> {
  const out = new Set<string>();
  for (const s of program.body) {
    if (s.type !== "ImportDeclaration" || s.importKind === "type") continue;
    for (const sp of s.specifiers) if (sp.importKind !== "type") out.add(sp.local.name);
  }
  return out;
}

export const isDurableObjectBase = (s: N | null): boolean => {
  if (!s) return false;
  const x = unwrap(s);
  return (x.type === "Identifier" && x.name === "DurableObject") || memberName(x) === "DurableObject";
};

/** `constructor(ctx, env)` of a Durable Object class: its second parameter is the env. */
function isDoConstructor(node: N, ctx: Ctx): boolean {
  const m = ctx.parent.get(node);
  if (m?.type !== "MethodDefinition" || m.kind !== "constructor") return false;
  return isDurableObjectBase(ctx.parent.get(ctx.parent.get(m)!)?.superClass ?? null);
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

const declare = (fn: Fn, name: string, scope: N, held: { env?: boolean; binding?: string } = {}) =>
  (fn.names.get(name) ?? fn.names.set(name, []).get(name)!).push({ scope, env: held.env ?? false, binding: held.binding ?? null });

/** A parameter that holds the env: its name, or the bindings the pattern takes from it. */
function bindEnvParam(param: N, fn: Fn, ctx: Ctx): void {
  const p = param.type === "AssignmentPattern" ? param.left : param;
  if (p.type === "Identifier") declare(fn, p.name, fn.node!, { env: true });
  else if (p.type === "ObjectPattern") destructureEnv(p, fn, fn.node!, ctx);
  else for (const name of boundNames(p)) declare(fn, name, fn.node!);
}

/**
 * A parameter typed `Env`, `BookingEnv`, …: it holds the Worker env whatever its name (`claim(bindings: Env)`).
 * shortcut: an untyped parameter under another name (`claim(e, slot)` called as `claim(env, slot)`) is not seen as
 * the env, so its binding calls give no facts; a same-file call that passes the env is reported as not examined
 * (analyze.ts envHandedOff), and so is a configured binding read off such a name, whoever calls it (analyze.ts
 * bindingsOffOther). Bind the parameters of called functions if JavaScript Workers lose facts this way.
 */
function envTyped(param: N): boolean {
  const p = param.type === "AssignmentPattern" ? param.left : param;
  const t = p.typeAnnotation?.typeAnnotation;
  const name: unknown = t?.type === "TSTypeReference" && t.typeName?.type === "Identifier" ? t.typeName.name : null;
  return typeof name === "string" && name.endsWith("Env") && name !== "ProcessEnv";
}

/** `scope`: where the names the pattern declares are visible. A nested pattern or a rest element is no binding. */
function destructureEnv(pattern: N, fn: Fn, scope: N, ctx: Ctx): void {
  ctx.envPatterns.add(pattern);
  for (const prop of pattern.properties) {
    const key = prop.type === "Property" ? keyName(prop.key, prop.computed) : null;
    const local = prop.type === "Property" ? (prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value) : null;
    if (key !== null && local?.type === "Identifier") declare(fn, local.name, scope, { binding: key });
    else for (const name of boundNames(prop.type === "RestElement" ? prop.argument : prop.value)) declare(fn, name, scope);
  }
}

/** A `const`, `let` or `var`: an alias of the env (`const e = env`) or of a binding (`const kv = env.KV`), or another value. */
function declareVariable(decl: N, fn: Fn, ctx: Ctx): void {
  const init = decl.init ? unwrap(decl.init) : null;
  const scope = declaredIn(ctx.parent.get(decl)!, ctx);
  const env = !!init && isEnvRoot(init, fn);
  if (env && decl.id.type === "ObjectPattern") return destructureEnv(decl.id, fn, scope, ctx);
  const b = init && !env && decl.id.type === "Identifier" ? bindingOf(init, fn) : null;
  if (env && decl.id.type === "Identifier") declare(fn, decl.id.name, scope, { env: true });
  else if (b) declare(fn, decl.id.name, scope, { binding: b.name });
  else for (const name of boundNames(decl.id)) declare(fn, name, scope);
}

export function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

/** Walks the program once, iteratively, so a long `a + a + …` chain cannot overflow the stack. */
export function indexProgram(program: N, file: { path: string; text: string }, kinds: ReadonlyMap<string, Binding["type"]>): Ctx {
  const module: Fn = { node: null, name: "<module>", parent: null, names: new Map() };
  const { handlers, opaqueDefault } = handlersOf(program);
  const ctx: Ctx = {
    path: file.path,
    text: file.text,
    kinds,
    nodes: [],
    index: new Map(),
    subtreeEnd: [],
    parent: new Map(),
    fnOf: new Map(),
    handlers,
    opaqueDefault,
    functions: topFunctions(program),
    imported: importedNames(program),
    envPatterns: new Set(),
    lineStarts: lineStartsOf(file.text),
  };
  const handlerFns = new Set([...ctx.handlers.values()].flatMap((h) => (h.fn ? [h.fn] : [])));
  const stack: [N, N | null, Fn][] = [[program, null, module]];
  while (stack.length > 0) {
    const [node, parent, outer] = stack.pop()!;
    if (parent) ctx.parent.set(node, parent);
    ctx.index.set(node, ctx.nodes.length);
    ctx.nodes.push(node);
    let fn = outer;
    if (isFunction(node)) {
      fn = { node, name: functionName(node, ctx), parent: outer, names: new Map() };
      const envAt = handlerFns.has(node) || isDoConstructor(node, ctx) ? 1 : -1;
      for (const [i, p] of node.params.entries()) {
        if (i === envAt || envTyped(p)) bindEnvParam(p, fn, ctx);
        else for (const name of boundNames(p)) declare(fn, name, node);
      }
      // A function declaration's name is declared around it; a named function expression's only inside it.
      if (node.type === "FunctionDeclaration" && node.id) declare(outer, node.id.name, declaredIn(node, ctx));
      if (node.type === "FunctionExpression" && node.id) declare(fn, node.id.name, node);
    }
    ctx.fnOf.set(node, fn);
    // `declare const x` and the like only describe types: no value is bound.
    if (node.type === "VariableDeclarator" && !parent?.declare) declareVariable(node, fn, ctx);
    else if (node.type === "CatchClause") for (const name of boundNames(node.param)) declare(fn, name, node);
    else if (node.type === "ClassDeclaration" && node.id && !node.declare) declare(fn, node.id.name, declaredIn(node, ctx));
    else if (node.type === "ClassExpression" && node.id) declare(fn, node.id.name, node);
    else if (node.type === "ImportDeclaration" && node.importKind !== "type") {
      for (const sp of node.specifiers) if (sp.importKind !== "type") declare(fn, sp.local.name, program);
    } else if (node.type === "TSImportEqualsDeclaration") declare(fn, node.id.name, program);
    const keys = visitorKeys[node.type] ?? [];
    for (let k = keys.length - 1; k >= 0; k--) {
      const child = node[keys[k]!];
      if (Array.isArray(child)) {
        for (let i = child.length - 1; i >= 0; i--) if (child[i]) stack.push([child[i], node, fn]);
      } else if (child && typeof child === "object" && typeof child.type === "string") stack.push([child, node, fn]);
    }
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
