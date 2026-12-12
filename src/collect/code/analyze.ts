// Code mode of the parser child: one source file in, facts with stable keys out (spec §6.4, §8.1).
import { parseSync } from "oxc-parser";
import type { CodeFact } from "../../core/schema/code.ts";
import { bindingCall, bindingOf, boundNames, classifySuperClass, type Ctx, declarationOf, type Draft, envBindingName, type Fn, indexProgram, isBuildEnv, isDurableObjectBase, isEnvRoot, isFunction, isUncertainEnv, isUnwrittenModuleLocal, keyName, literalString, localFunctionAt, locAt, memberName, namesOnly, type N, type NotExamined, outerOf, runtimeParam, spot, uncertainBindingNames, unwrap } from "./ast.ts";
import { d1Drafts, d1Statements } from "./patterns/d1.ts";
import { envUseDrafts, envUses } from "./patterns/env-use.ts";
import { doClassDrafts, fetchDrafts, handlerDrafts } from "./patterns/handlers.ts";
import { KV_METHODS, kvDrafts, kvOps } from "./patterns/kv.ts";
import { consumerDrafts, produceDrafts } from "./patterns/queue.ts";
import type { BindingKinds, ParsedFile, SourceFile, TypeImportKind } from "./scan.ts";

// Methods whose meaning depends on the binding's kind; on an untyped binding they are not examined.
const TYPED_METHODS = new Set([...KV_METHODS, "prepare", "batch", "exec", "send", "sendBatch"]);
// Binding kinds whose calls become facts; handing one to other code hides those calls.
const WATCHED = new Set(["kv", "d1", "queue_producer", "r2", "durable_object"]);
// The shape of CodeKey in core/schema/common.ts, without its path class: the walker already keeps unsafe paths out (KEYABLE). The child stays free of zod to start fast.
const CODE_KEY = /^[a-z0-9.-]+:[^#\s]+#[A-Za-z0-9_$<>~.-]+$/;
const KEY_MAX = 300;
const SYMBOL_MAX = 60;

/** Keys allow ASCII only: other characters become `$uXXXX`, so a Japanese function name still gets a key. */
const symbolOf = (name: string) =>
  name.replace(/[^A-Za-z0-9_$<>.-]/g, (c) => `$u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).slice(0, SYMBOL_MAX);

/** `<kind>:<path>#<symbol>`, then `~2`, `~3` for repeats in source order, so lines added above never change a key. */
function withKeys(path: string, drafts: Draft[], notes: NotExamined): CodeFact[] {
  const seen = new Map<string, number>();
  const out: CodeFact[] = [];
  for (const d of [...drafts].sort((a, b) => a.at - b.at)) {
    const base = `${d.fact.kind}:${path}#${symbolOf(d.symbol)}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const key = n > 1 ? `${base}~${n}` : base;
    if (key.length > KEY_MAX || !CODE_KEY.test(key)) notes.push({ item: path.slice(0, 300), reason: "other" });
    else out.push({ ...d.fact, key } as CodeFact);
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function erasedChild(parent: N, node: N): boolean {
  if (parent.declare === true || parent.exportKind === "type") return true;
  switch (parent.type) {
    case "TSAsExpression":
    case "TSInstantiationExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
    case "TSTypeAssertion":
    case "TSExportAssignment":
      return parent.expression !== node;
    case "TSParameterProperty":
      return parent.parameter !== node;
    case "TSModuleDeclaration":
      return parent.body !== node;
    case "TSEnumMember":
      return parent.initializer !== node;
    case "TSImportEqualsDeclaration":
      return parent.importKind === "type" || parent.moduleReference !== node;
    case "TSQualifiedName":
      return parent.left !== node;
    case "TSModuleBlock":
    case "TSEnumDeclaration":
    case "TSEnumBody":
      return false;
    default:
      return parent.type.startsWith("TS");
  }
}

function typedImportUses(ctx: Ctx, lang: SourceFile["lang"]) {
  const typed = new Set<N>();
  const runtime = new Set<N>();
  const aliases = new Set<N>();
  let implicit = false;
  if (lang !== "ts" && lang !== "tsx") return { typed, runtime, aliases, implicit };
  const locals = new Map<string, N>();
  for (const declaration of ctx.nodes[0]?.body ?? []) {
    if (declaration.type !== "ImportDeclaration" || declaration.importKind === "type") continue;
    for (const spec of declaration.specifiers) {
      if (spec.importKind !== "type") locals.set(spec.local.name, spec);
    }
  }
  if (locals.size === 0) return { typed, runtime, aliases, implicit };

  const erased = new Set<N>();
  for (const node of ctx.nodes) {
    const parent = ctx.parent.get(node);
    if (!parent) continue;
    if (erased.has(parent) || erasedChild(parent, node)) erased.add(node);
    if (!erased.has(node)) {
      // TSX may insert a configured factory reference. Direct eval can also read lexical bindings.
      if (node.type === "JSXOpeningElement" || node.type === "JSXFragment") implicit = true;
      if (node.type === "CallExpression" && !node.optional) {
        const callee = unwrap(node.callee);
        if (callee.type === "Identifier" && callee.name === "eval" && declarationOf(callee, ctx) === undefined) implicit = true;
      }
    }
    if (node.type !== "Identifier" && node.type !== "JSXIdentifier") continue;
    const local = locals.get(node.name);
    if (!local) continue;
    const declaration = declarationOf(node, ctx);
    if (declaration !== null && declaration?.site !== local) continue;
    if (erased.has(node)) {
      typed.add(local);
    } else if (node.type === "JSXIdentifier") {
      if ((parent.type === "JSXMemberExpression" && parent.object === node) ||
          (parent.type === "JSXOpeningElement" && parent.name === node && !/^[a-z]/.test(node.name))) runtime.add(local);
    } else if (parent.type === "TSQualifiedName" || parent.type === "TSImportEqualsDeclaration") {
      let root = node;
      let alias: N | undefined = parent;
      while (alias?.type === "TSQualifiedName" && alias.left === root) {
        root = alias;
        alias = ctx.parent.get(root);
      }
      if (alias?.type === "TSImportEqualsDeclaration" && alias.moduleReference === root) {
        if (ctx.parent.get(alias)?.type === "ExportNamedDeclaration") runtime.add(local);
        else aliases.add(local);
      }
    } else if (!namesOnly(ctx, node) &&
        !(parent.type === "ExportSpecifier" && ctx.parent.get(parent)?.source)) {
      runtime.add(local);
    }
  }
  return { typed, runtime, aliases, implicit };
}

/** Find runtime dependencies and imports whose retention depends on TypeScript compilation. */
function importsOf(ctx: Ctx, notes: NotExamined, lang: SourceFile["lang"]) {
  const runtime = new Set<string>();
  const typeImports = new Map<string, TypeImportKind>();
  const uses = typedImportUses(ctx, lang);
  const addTypeImport = (spec: string, kind: TypeImportKind) => {
    const previous = typeImports.get(spec);
    if (!previous || previous === "inline" || kind === "implicit") typeImports.set(spec, kind);
  };
  for (const n of ctx.nodes) {
    if (n.type === "ImportDeclaration") {
      if (n.importKind === "type") continue;
      const specs = (n.specifiers ?? []) as N[];
      if (specs.length > 0 && specs.every((sp) => sp.importKind === "type")) addTypeImport(n.source.value, "inline");
      else if (specs.every((sp) => !uses.runtime.has(sp))) {
        const alias = specs.some((sp) => uses.aliases.has(sp));
        if (alias || specs.some((sp) => sp.importKind === "type" || uses.typed.has(sp))) {
          addTypeImport(n.source.value, uses.implicit || alias ? "implicit" : "inferred");
        } else runtime.add(n.source.value);
      } else runtime.add(n.source.value);
    } else if (n.type === "ExportAllDeclaration") {
      if (n.exportKind !== "type") runtime.add(n.source.value);
    } else if (n.type === "ExportNamedDeclaration" && n.source) {
      if (n.exportKind === "type") continue;
      const specs = (n.specifiers ?? []) as N[];
      if (specs.length > 0 && specs.every((sp) => sp.exportKind === "type")) addTypeImport(n.source.value, "inline");
      else runtime.add(n.source.value);
    } else if (n.type === "ImportExpression") {
      const s = literalString(n.source);
      if (s === null) notes.push({ item: spot(ctx, n), reason: "dynamic_import" });
      else runtime.add(s);
    }
  }
  return { runtime: [...runtime], typeImports };
}

const stringish = (t: N | null | undefined): boolean =>
  !t ||
  t.type === "TSStringKeyword" ||
  t.type === "TSAnyKeyword" ||
  t.type === "TSUnknownKeyword" ||
  (t.type === "TSLiteralType" && typeof t.literal?.value === "string") ||
  // `string | undefined`, and a branded string: `string & { __brand: "secret" }`.
  ((t.type === "TSUnionType" || t.type === "TSIntersectionType") && t.types.some(stringish));

/** Members of `interface Env` / `type Env = {…}` that can hold a string: the secret candidates of spec §8.1. */
function envMembers(ctx: Ctx): string[] {
  const out = new Set<string>();
  for (const n of ctx.nodes) {
    const members: N[] | null =
      n.type === "TSInterfaceDeclaration" && n.id.name === "Env" ? n.body.body
      : n.type === "TSTypeAliasDeclaration" && n.id.name === "Env" && n.typeAnnotation.type === "TSTypeLiteral" ? n.typeAnnotation.members
      : null;
    for (const m of members ?? []) {
      const name = m.type === "TSPropertySignature" ? keyName(m.key, m.computed) : null;
      if (name !== null && stringish(m.typeAnnotation?.typeAnnotation)) out.add(name);
    }
  }
  return [...out].sort();
}

/**
 * A binding (or D1 session) handed to other code (`drizzle(env.DB)`, `new Cache(env.KV)`, `claim(env.KV, slot)`),
 * returned, or stored in a field: the calls made on it elsewhere are not visible here. For D1 that is the ORM case
 * of spec §8.1.
 */
function handedOff(ctx: Ctx, notes: NotExamined): void {
  const watched = (name: string | null) => name !== null && WATCHED.has(ctx.kinds.get(name) ?? "");
  for (const n of ctx.nodes) {
    if (n.type !== "MemberExpression" && n.type !== "Identifier" && n.type !== "CallExpression") continue;
    const fn = ctx.fnOf.get(n)!;
    const b = bindingOf(n, fn);
    const kind = b ? ctx.kinds.get(b.name) : undefined;
    const uncertainKinds = kind !== undefined && WATCHED.has(kind)
      ? [kind]
      : [...uncertainBindingNames(n, fn)].map((name) => ctx.kinds.get(name)).filter((k): k is NonNullable<typeof k> => k !== undefined && WATCHED.has(k));
    if (uncertainKinds.length === 0) continue;
    let { cur, parent } = outerOf(n, ctx);
    // The value flows on through `c ? KV : KV2` (not its test), `KV ?? KV2`, `[KV]` and `...KV`.
    while (
      parent &&
      ((parent.type === "ConditionalExpression" && parent.test !== cur) ||
        parent.type === "LogicalExpression" ||
        parent.type === "ArrayExpression" ||
        parent.type === "SpreadElement")
    ) {
      ({ cur, parent } = outerOf(parent, ctx));
    }
    const leaves =
      ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent.arguments.includes(cur)) ||
      (parent?.type === "Property" && parent.value === cur && ctx.parent.get(parent)?.type === "ObjectExpression") ||
      parent?.type === "ReturnStatement" ||
      (parent?.type === "ArrowFunctionExpression" && parent.body === cur) ||
      (parent?.type === "AssignmentExpression" && parent.right === cur && parent.left.type === "MemberExpression");
    if (leaves) notes.push({ item: spot(ctx, n), reason: uncertainKinds.includes("d1") ? "orm_or_dynamic_sql" : "other" });
  }
}

/** A direct import to check, null for a package or opaque local method, undefined for a global or platform call. */
function importedCallee(callee: N, ctx: Ctx) {
  let base = callee;
  while (base.type === "MemberExpression") base = handoffValue(base.object);
  if (base.type === "ConditionalExpression" || base.type === "LogicalExpression" || base.type === "CallExpression" || base.type === "NewExpression") return null;
  if (base.type !== "Identifier" && base.type !== "ImportExpression") return;
  const site = base.type === "ImportExpression" ? base : declarationOf(base, ctx)?.site;
  if (!site) return;
  const spec = site.type === "ImportExpression" ? literalString(site.source) : ctx.parent.get(site)?.source?.value;
  if (typeof spec !== "string") return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return;
  if (!/^\.\.?(?:\/|$)/.test(spec)) return null;
  const imported = importedName(callee, base, site);
  return imported ? { spec, imported } : null;
}

function importedName(callee: N, base: N, site: N): string | null {
  if (base === callee && site.type === "ImportSpecifier") return keyName(site.imported, false);
  if (base === callee && site.type === "ImportDefaultSpecifier") return "default";
  if (site.type !== "ImportNamespaceSpecifier" && site.type !== "ImportExpression") return null;
  return callee.type === "MemberExpression" && handoffValue(callee.object) === base ? memberName(callee) : null;
}

function seesEnvParameter(local: N, index: number, ctx: Ctx): boolean {
  const param = runtimeParam(local, index);
  const p = param?.type === "AssignmentPattern" ? param.left : param;
  if (p?.type === "Identifier") return isEnvRoot(p, ctx.fnOf.get(local)!);
  return p?.type === "ObjectPattern" && ctx.envPatterns.has(p);
}

/** The value at either end of a handoff, including `(0, get)(env)` and TypeScript's `(get<T>)(env)`. */
function handoffValue(expr: N): N {
  let value = unwrap(expr);
  while (value.type === "SequenceExpression" || value.type === "TSInstantiationExpression" || value.type === "AwaitExpression") {
    if (value.type === "AwaitExpression") value = unwrap(value.argument);
    else value = unwrap(value.type === "SequenceExpression" ? value.expressions.at(-1) : value.expression);
  }
  return value;
}

/** An env inside a literal container is not the parameter itself, even when the parameter is typed as Env. */
function containsEnv(expr: N, fn: Fn): boolean {
  const value = handoffValue(expr);
  if (value.type === "SpreadElement") return containsEnv(value.argument, fn);
  if (value.type === "ConditionalExpression") return containsEnv(value.consequent, fn) || containsEnv(value.alternate, fn);
  if (value.type === "LogicalExpression") return containsEnv(value.left, fn) || containsEnv(value.right, fn);
  if (value.type === "ObjectExpression") return value.properties.some((p: N) => containsEnv(p.type === "Property" ? p.value : p, fn));
  if (value.type === "ArrayExpression") return value.elements.some((e: N | null) => e && containsEnv(e, fn));
  return isEnvRoot(value, fn) || isUncertainEnv(value, fn);
}

/**
 * The env handed where its bindings are used unseen: to a package (`book(env, req)`, `svc.book(env)`,
 * `new Booking(env)`, `book({ env })`), or to a same-file function whose parameter in that place is not seen as the
 * env (`claim(env, slot)` into `claim(e, slot)`, see ast.ts envTyped). Defer direct relative calls until both files
 * have been parsed, keeping every argument position even when two calls share a line.
 */
function envHandedOff(ctx: Ctx, notes: NotExamined): NonNullable<ParsedFile["envCalls"]> {
  const calls: NonNullable<ParsedFile["envCalls"]> = [];
  for (const n of ctx.nodes) {
    if (n.type !== "CallExpression" && n.type !== "NewExpression") continue;
    const fn = ctx.fnOf.get(n)!;
    const callee = handoffValue(n.callee);
    const local = localFunctionAt(callee, fn);
    const target = local === undefined ? importedCallee(callee, ctx) : undefined;
    if (local === undefined && target === undefined) continue;
    let shifted = false;
    n.arguments.forEach((arg: N, index: number) => {
      shifted ||= arg.type === "SpreadElement";
      const direct = !shifted && isEnvRoot(handoffValue(arg), fn);
      if (!direct && !containsEnv(arg, fn)) return;
      if (direct && local && seesEnvParameter(local, index, ctx)) return;
      const item = spot(ctx, n);
      if (direct && target?.imported) calls.push({ spec: target.spec, imported: target.imported, index, item });
      else notes.push({ item, reason: "unresolved_binding_read" });
    });
  }
  return calls;
}

function fromBuildEnv(expr: N, fn: Fn): boolean {
  let base = unwrap(expr);
  while (base.type === "MemberExpression" && !isBuildEnv(base, fn)) base = unwrap(base.object);
  return isBuildEnv(base, fn);
}

/**
 * A binding the config declares, read off anything not taken for the env (`e.DB` or `{ DB }` in `book(e)` called as
 * `book(env)` from another file, see ast.ts envTyped; `this.e.DB` in a class that keeps the env under another name):
 * its calls give no facts here, so where it is read is reported. `process.env` and `import.meta.env` hold no bindings.
 */
function bindingsOffOther(ctx: Ctx, notes: NotExamined): void {
  const watched = (name: string | null) => name !== null && WATCHED.has(ctx.kinds.get(name) ?? "");
  const isUncertainWatched = (expr: N, fn: Fn, method: string | null) => {
    for (const b of uncertainBindingNames(expr, fn)) {
      if (watched(b) || (method !== null && TYPED_METHODS.has(method) && (!ctx.kinds.get(b) || ctx.kinds.get(b) === "other"))) return true;
    }
    return false;
  };
  for (const n of ctx.nodes) {
    const parent = ctx.parent.get(n);
    const fn = ctx.fnOf.get(n)!;
    const written = parent?.type === "AssignmentExpression" && parent.left === n && parent.operator === "=";
    if (n.type === "MemberExpression" && !written) {
      const prop = memberName(n);
      if (watched(prop) && !isEnvRoot(n.object, fn)) {
        if (!fromBuildEnv(n.object, fn)) notes.push({ item: spot(ctx, n), reason: "other" });
      } else if (isUncertainWatched(n.object, fn, prop)) {
        notes.push({ item: spot(ctx, n), reason: "other" });
      }
    }
    if (n.type !== "ObjectPattern" || ctx.envPatterns.has(n)) continue;
    const source = parent?.type === "VariableDeclarator" && parent.id === n ? parent.init
      : parent?.type === "AssignmentExpression" && parent.left === n ? parent.right : null;
    if (source && fromBuildEnv(source, fn)) continue;
    for (const p of n.properties) if (p.type === "Property" && watched(keyName(p.key, p.computed))) notes.push({ item: spot(ctx, p), reason: "other" });
    if (source && isUncertainWatched(source, fn, null)) notes.push({ item: spot(ctx, n), reason: "other" });
  }
}

const NON_DO_INIT_TYPES = new Set([
  "Literal",
  "TemplateLiteral",
  "ObjectExpression",
  "ArrayExpression",
  "ArrowFunctionExpression",
  "FunctionExpression",
]);

/** Named and star exports of a module, resolving local re-exports of imported names to their source specifier. */
function moduleExports(program: N, ctx: Ctx): NonNullable<ParsedFile["exports"]> {
  const classBindings = moduleDoClassBindings(program, ctx);
  const classLocals = new Set(classBindings.map((b) => b.local));
  const imports = new Map<string, { imported: string; from: string; line: number }>();
  const nsImports = new Map<string, { from: string; line: number }>();
  const knownNonDo = new Set<string>();
  for (const s of program.body as N[]) {
    if (s.type !== "ImportDeclaration" || s.importKind === "type" || typeof s.source?.value !== "string") continue;
    const line = locAt(ctx, s.start).line;
    for (const sp of s.specifiers as N[]) {
      if (sp.importKind === "type") continue;
      if (sp.type === "ImportSpecifier") {
        const imported = keyName(sp.imported, false);
        if (imported) imports.set(sp.local.name, { imported, from: s.source.value, line });
      } else if (sp.type === "ImportDefaultSpecifier" && sp.local?.type === "Identifier") {
        imports.set(sp.local.name, { imported: "default", from: s.source.value, line });
      } else if (sp.type === "ImportNamespaceSpecifier" && sp.local?.type === "Identifier") {
        nsImports.set(sp.local.name, { from: s.source.value, line });
      }
    }
  }
  const importAliases = new Map<string, { imported: string; from: string; line: number }>();
  for (const s of program.body as N[]) {
    if (s.type === "FunctionDeclaration" && !s.declare && s.id?.type === "Identifier" && isUnwrittenModuleLocal(s.id, ctx)) knownNonDo.add(s.id.name);
  }
  for (const s of program.body as N[]) {
    const decl = (s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration") && s.exportKind !== "type" ? s.declaration : s;
    if (!decl || decl.declare) continue;
    if ((decl.type === "FunctionDeclaration" || decl.type === "TSEnumDeclaration" || decl.type === "ClassDeclaration") && decl.id?.type === "Identifier") {
      if (!classLocals.has(decl.id.name) && isUnwrittenModuleLocal(decl.id, ctx) &&
          (decl.type !== "ClassDeclaration" || classifySuperClass(decl.superClass, ctx) === "non_do")) {
        knownNonDo.add(decl.id.name);
      }
      continue;
    }
    if (decl.type !== "VariableDeclaration") continue;
    for (const v of decl.declarations as N[]) {
      if (v.id?.type !== "Identifier" || !v.init || !isUnwrittenModuleLocal(v.id, ctx)) continue;
      if (imports.has(v.id.name) || importAliases.has(v.id.name)) continue;
      const init = unwrap(v.init);
      if (init.type === "MemberExpression" && !init.computed && init.object?.type === "Identifier" && nsImports.has(init.object.name)) {
        const prop = keyName(init.property, false);
        const ns = nsImports.get(init.object.name)!;
        if (prop) importAliases.set(v.id.name, { imported: prop, from: ns.from, line: ns.line });
      } else if (init.type === "Identifier" && isUnwrittenModuleLocal(init, ctx)) {
        // Resolve aliases in source order: forward references to an uninitialized `var` evaluate to undefined.
        const target = imports.get(init.name) ?? importAliases.get(init.name);
        if (target) importAliases.set(v.id.name, target);
        else if (knownNonDo.has(init.name)) knownNonDo.add(v.id.name);
      } else if (NON_DO_INIT_TYPES.has(init.type) ||
          (init.type === "ClassExpression" && !classLocals.has(v.id.name) && classifySuperClass(init.superClass, ctx) === "non_do")) {
        knownNonDo.add(v.id.name);
      }
    }
  }
  const localExport = (exported: string, local: string): { exported: string; local: string | null; from: string | null; line?: number; binding?: string } => {
    const imp = imports.get(local);
    if (imp) return { exported, local: imp.imported, from: imp.from, line: imp.line };
    const aliasImp = importAliases.get(local);
    if (aliasImp) return { exported, local: aliasImp.imported, from: aliasImp.from, line: aliasImp.line, binding: local };
    if (classLocals.has(local) || knownNonDo.has(local)) return { exported, local, from: null };
    return { exported, local: null, from: null };
  };
  const named: NonNullable<ParsedFile["exports"]>["named"] = [];
  let defaultFn: N | undefined;
  const star: string[] = [];
  const starLines: number[] = [];
  const initialized = new Set<string>([...imports.keys(), ...nsImports.keys()]);
  for (const s of program.body as N[]) {
    const decl = s.type === "ExportNamedDeclaration" && s.exportKind !== "type" ? s.declaration : s;
    if (decl?.type === "FunctionDeclaration" && !decl.declare && decl.id?.type === "Identifier") initialized.add(decl.id.name);
  }
  for (const s of program.body as N[]) {
    const stmtLine = locAt(ctx, s.start).line;
    if (s.type === "ExportAllDeclaration" && s.exportKind !== "type" && typeof s.source?.value === "string") {
      if (s.exported) {
        // `export * as ns from "./mod"` creates one namespace export, not individual top-level re-exports.
        const exported = keyName(s.exported, false);
        if (exported) named.push({ exported, local: null, from: null });
      } else {
        star.push(s.source.value);
        starLines.push(stmtLine);
      }
    } else if (s.type === "ExportDefaultDeclaration" && s.exportKind !== "type") {
      const d = unwrap(s.declaration);
      if (isFunction(d) && (!d.id || d.type !== "FunctionDeclaration" || isUnwrittenModuleLocal(d.id, ctx))) defaultFn = d;
      if (d.type === "ClassDeclaration" || d.type === "ClassExpression") {
        const knownBase = classifySuperClass(d.superClass, ctx) !== "unknown";
        if (d.type === "ClassDeclaration" && d.id?.type === "Identifier") {
          initialized.add(d.id.name);
          named.push({ exported: "default", local: knownBase && isUnwrittenModuleLocal(d.id, ctx) ? d.id.name : null, from: null });
        } else {
          named.push({ exported: "default", local: knownBase ? "default" : null, from: null });
        }
      } else if (d.type === "Identifier") {
        named.push(initialized.has(d.name) ? { ...localExport("default", d.name), binding: "*default*" } : { exported: "default", local: null, from: null, binding: "*default*" });
      } else if (d.type === "MemberExpression" && !d.computed && d.object?.type === "Identifier" && nsImports.has(d.object.name)) {
        const prop = keyName(d.property, false);
        const ns = nsImports.get(d.object.name)!;
        named.push(prop ? { exported: "default", local: prop, from: ns.from, line: ns.line, binding: "*default*" } : { exported: "default", local: null, from: null, binding: "*default*" });
      } else {
        named.push({ exported: "default", local: null, from: null, binding: "*default*" });
      }
    } else if (s.type === "ExportNamedDeclaration" && s.exportKind !== "type") {
      if (s.declaration) {
        const d = s.declaration;
        if ((d.type === "ClassDeclaration" || d.type === "FunctionDeclaration") && d.id?.type === "Identifier") {
          const knownBase = d.type !== "ClassDeclaration" || classifySuperClass(d.superClass, ctx) !== "unknown";
          named.push({ exported: d.id.name, local: knownBase && isUnwrittenModuleLocal(d.id, ctx) ? d.id.name : null, from: null });
        } else if (d.type === "TSEnumDeclaration" && d.id?.type === "Identifier") {
          named.push({ exported: d.id.name, local: null, from: null });
        } else if (d.type === "VariableDeclaration") {
          for (const v of d.declarations as N[]) {
            if (v.id?.type === "Identifier") named.push(localExport(v.id.name, v.id.name));
            else for (const name of boundNames(v.id)) named.push({ exported: name, local: null, from: null });
          }
        }
      }
      const from = typeof s.source?.value === "string" ? s.source.value : null;
      for (const sp of (s.specifiers ?? []) as N[]) {
        if (sp.exportKind === "type") continue;
        const exported = keyName(sp.exported, false);
        const local = keyName(sp.local, false);
        if (!exported || !local) continue;
        if (from !== null) named.push({ exported, local, from, line: stmtLine });
        else named.push(localExport(exported, local));
      }
    }
    const decl = s.type === "ExportNamedDeclaration" && s.exportKind !== "type" ? s.declaration : s;
    if (!decl || decl.declare) continue;
    if ((decl.type === "ClassDeclaration" || decl.type === "TSEnumDeclaration") && decl.id?.type === "Identifier") {
      initialized.add(decl.id.name);
    } else if (decl.type === "VariableDeclaration") {
      for (const v of decl.declarations as N[]) {
        if (v.id?.type === "Identifier" && v.init) initialized.add(v.id.name);
      }
    }
  }
  for (const entry of named) {
    if (entry.from !== null) continue;
    const fn = entry.local ? ctx.functions.get(entry.local) : entry.exported === "default" && defaultFn;
    if (!fn) continue;
    const indices = (fn.params as N[]).flatMap((_, i) => seesEnvParameter(fn, i, ctx) ? [i] : []);
    if (indices.length > 0) entry.envParams = indices;
  }
  return { named, star, ...(starLines.length > 0 ? { starLines } : {}), classBindings };
}

/** Map top-level module bindings holding a Durable Object class (including class expressions and const aliases) to its fact loc. */
function moduleDoClassBindings(program: N, ctx: Ctx): { line: number; column: number; local: string }[] {
  const out: { line: number; column: number; local: string }[] = [];
  const byLocal = new Map<string, { line: number; column: number }>();
  const push = (local: string, loc: { line: number; column: number }) => {
    out.push({ line: loc.line, column: loc.column, local });
  };
  for (const s of program.body as N[]) {
    if (s.type === "ExportDefaultDeclaration" && s.exportKind !== "type") {
      const d = unwrap(s.declaration);
      if ((d.type === "ClassDeclaration" || d.type === "ClassExpression") && isDurableObjectBase(d.superClass, ctx)) {
        const loc = locAt(ctx, (d.id ?? d).start);
        if (d.type === "ClassDeclaration" && d.id?.type === "Identifier") {
          if (isUnwrittenModuleLocal(d.id, ctx)) {
            byLocal.set(d.id.name, loc);
            push(d.id.name, loc);
          }
        } else {
          push("default", loc);
        }
      }
      continue;
    }
    const decl = s.type === "ExportNamedDeclaration" && s.exportKind !== "type" ? s.declaration : s;
    if (!decl) continue;
    if (decl.type === "ClassDeclaration" && decl.id?.type === "Identifier" && !decl.declare && isDurableObjectBase(decl.superClass, ctx)) {
      if (isUnwrittenModuleLocal(decl.id, ctx)) {
        const loc = locAt(ctx, decl.id.start);
        byLocal.set(decl.id.name, loc);
        push(decl.id.name, loc);
      }
    } else if (decl.type === "VariableDeclaration" && !decl.declare) {
      for (const v of decl.declarations as N[]) {
        if (v.id?.type !== "Identifier" || !v.init || !isUnwrittenModuleLocal(v.id, ctx)) continue;
        const init = unwrap(v.init);
        if ((init.type === "ClassExpression" || init.type === "ClassDeclaration") && isDurableObjectBase(init.superClass, ctx)) {
          const loc = locAt(ctx, (init.id ?? init).start);
          byLocal.set(v.id.name, loc);
          push(v.id.name, loc);
        } else if (init.type === "Identifier") {
          // Only bind aliases initialized after their target declaration has been initialized.
          const target = byLocal.get(init.name);
          if (target) {
            byLocal.set(v.id.name, target);
            push(v.id.name, target);
          }
        }
      }
    }
  }
  return [...new Map(out.map((b) => [`${b.line}:${b.column}\0${b.local}`, b])).values()];
}

/** A binding the config does not type, called with a kind-specific method: its facts cannot be kept. */
function untypedBindings(ctx: Ctx, notes: NotExamined): void {
  const seen = new Set<string>();
  for (const n of ctx.nodes) {
    const c = bindingCall(n, ctx);
    if (!c || (c.kind !== undefined && c.kind !== "other") || !TYPED_METHODS.has(c.method) || seen.has(c.binding)) continue;
    seen.add(c.binding);
    notes.push({ item: `${ctx.path}#${c.binding}`.slice(0, 300), reason: "unknown_binding_kind" });
  }
}

export function analyzeFile(file: SourceFile, kinds: BindingKinds): ParsedFile {
  const failed = (reason?: ParsedFile["reason"]): ParsedFile => ({ path: file.path, ok: false, ...(reason ? { reason } : {}), imports: [], facts: [] });
  try {
    const parsed = parseSync(file.path, file.text, { lang: file.lang, sourceType: "module", preserveParens: false });
    // Parser messages quote the source, so only the fact that it failed leaves this process.
    if (parsed.errors.some((e) => String(e.severity) === "Error")) return failed();
    const ctx = indexProgram(parsed.program as unknown as N, file, new Map(Object.entries(kinds)));
    const notes: NotExamined = [];
    // Handlers hidden behind the default export (a wrapper, an import, a spread) may include a queue consumer.
    if (ctx.opaqueDefault) notes.push({ item: `${file.path}#default`.slice(0, 300), reason: "other" });
    const uses = envUses(ctx, notes);
    const ops = kvOps(ctx);
    const stmts = d1Statements(ctx, notes);
    handedOff(ctx, notes);
    const envCalls = envHandedOff(ctx, notes);
    bindingsOffOther(ctx, notes);
    untypedBindings(ctx, notes);
    const drafts = [
      ...envUseDrafts(ctx, uses),
      ...kvDrafts(ctx, ops, uses),
      ...d1Drafts(ctx, stmts),
      ...produceDrafts(ctx),
      ...consumerDrafts(ctx, ops, stmts, notes),
      ...handlerDrafts(ctx),
      ...fetchDrafts(ctx),
      ...doClassDrafts(ctx),
    ];
    const facts = withKeys(file.path, drafts, notes);
    const exportsOf = moduleExports(parsed.program as unknown as N, ctx);
    const importRefs = importsOf(ctx, notes, file.lang);
    const imports = [...new Set([...importRefs.runtime, ...exportsOf.named.flatMap((e) => (e.from ? [e.from] : [])), ...exportsOf.star])];
    const importSet = new Set(imports);
    const typeImports = [...importRefs.typeImports].flatMap(([spec, kind]) => importSet.has(spec) ? [] : [{ spec, kind }]);
    const notExamined = [...new Map(notes.map((x) => [`${x.reason}\0${x.item}`, x])).values()];
    return {
      path: file.path,
      ok: true,
      imports,
      ...(typeImports.length > 0 ? { typeImports } : {}),
      facts,
      // A member whose name holds a home path is not read (decision 21).
      envMembers: envMembers(ctx).filter((name) => envBindingName(name) !== null),
      exports: exportsOf,
      ...(envCalls.length > 0 ? { envCalls } : {}),
      notExamined,
    };
  } catch (e) {
    // A stack overflow means the tree was too deep to walk; anything else is a crash of this file's scan.
    return failed(e instanceof RangeError ? "too_deep" : "parser_crash");
  }
}
