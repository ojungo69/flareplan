import type { D1Mitigation } from "../../../core/schema/code.ts";
import {
  afterStatement,
  type BindingCall,
  bindingCall,
  type Ctx,
  declarationOf,
  declared,
  type Draft,
  finallyMayOverrideReturn,
  type Fn,
  isFunction,
  keyName,
  literalString,
  locAt,
  memberName,
  namesOnly,
  type N,
  type NotExamined,
  nodesWithin,
  outerOf,
  spot,
  unitName,
  unitOf,
  unwrap,
  within,
} from "../ast.ts";
import { classifySql, insertedValues, paramCount, pinnedValues, predicateColumns, ROWID_ALIASES, singleRowColumnlessInsertValues, singleRowInsertRawValues, singleRowInsertValues, SQL_FACT_MAX, sqlLower, type SqlShape, updateAssignments, updatedColumns, whereConjuncts } from "../sql.ts";
import { isGlobalFetch } from "./handlers.ts";

const EXEC = new Set(["run", "all", "first", "raw"]);
// D1 methods that run no SQL of their own here (batch runs prepared statements, seen where they are prepared).
// Any other, `exec` first, runs SQL this scanner does not classify or returns a handle it does not follow.
const NO_SQL = new Set(["prepare", "batch", "withSession", "getBookmark"]);

export type BindArg = { value: string | null; nonNull: boolean; isNull?: boolean };

export type D1Run = { node: N; unit: Fn; at: number; checked: boolean; checkedRows: boolean; args: BindArg[] | null };

export interface D1Stmt extends BindingCall {
  /** Null when the SQL is not a literal (reported as not examined): it still runs, and may write. */
  sql: string | null;
  shape: SqlShape;
  checksChanges: boolean;
  inBatch: boolean;
  executionUnseen: boolean;
  /**
   * The calls that run it, in the order they run: `.run()`, `.first()`, `.all()`, `.raw()`, and batch() calls holding
   * it. `at` orders them: the call's position, or for a batch the item's place in the list, since batch() runs its
   * statements in the order it lists them. `args` names the value of each `.bind()` argument of the run (see
   * Variables.valueOf), null where it is not known; `args` itself is null after a spread.
   */
  runs: D1Run[];
}

/**
 * The variables an assignment target or a declaration pattern names: `x`, the root of `x.y[z]` (none when `members` is
 * false: that sets a member, not the variable), each one in a pattern.
 */
function rootsOf(t: N | null | undefined, members = true): N[] {
  const e = t ? unwrap(t) : null;
  if (e?.type === "Identifier") return [e];
  if (e?.type === "MemberExpression") return members ? rootsOf(e.object) : [];
  if (e?.type === "AssignmentPattern") return rootsOf(e.left, members);
  if (e?.type === "RestElement") return rootsOf(e.argument, members);
  if (e?.type === "ArrayPattern") return e.elements.flatMap((x: N | null) => rootsOf(x, members));
  if (e?.type === "ObjectPattern") return e.properties.flatMap((q: N) => rootsOf(q.type === "RestElement" ? q.argument : q.value, members));
  return [];
}

interface Variables {
  /** The variable a name means where it stands, as `<scope node index>\0<name>`; null when the file does not declare it. */
  keyOf(id: N): string | null;
  /** Whether the variable keeps the value it is declared with: never assigned, declared again, or a `var` in a loop. */
  fixed(key: string): boolean;
  /** Whether any member of the variable's object is ever mutated (`x.y = ...`, `x.n++`, `delete x.y`). */
  membersChanged(key: string): boolean;
  references: Map<string, N[]>;
  /** What a `.bind()` argument holds, the same string wherever it holds the same value, and whether it is proven non-null. */
  valueOf(arg: N, runNode: N): BindArg;
}

function canonicalNumber(n: number, kind?: "int" | "real"): string | null {
  if (!Number.isFinite(n)) return null;
  const isReal = kind === "real" || (kind === undefined && !Number.isInteger(n));
  if (!isReal && !Number.isSafeInteger(n)) return null;
  return isReal ? `=R:${Object.is(n, -0) ? "-0" : n}` : `=I:${Object.is(n, -0) ? 0 : n}`;
}

function numericLiteral(node: N): number | null {
  const a = unwrap(node);
  if (a.type === "Literal" && typeof a.value === "number") return a.value;
  if (a.type === "UnaryExpression" && (a.operator === "-" || a.operator === "+")) {
    const inner = unwrap(a.argument);
    if (inner.type === "Literal" && typeof inner.value === "number") return a.operator === "-" ? -inner.value : inner.value;
  }
  return null;
}

function isPlainObjectLiteral(node: N): boolean {
  if (node.type !== "ObjectExpression") return false;
  return (node.properties as N[]).every((p) => p.type === "Property" && p.kind === "init" && keyName(p.key, p.computed) !== null);
}

function isJsonDataSource(node: N, ctx: Ctx): boolean {
  const e = unwrap(node);
  if (e.type === "CallExpression") {
    const callee = unwrap(e.callee);
    if (callee.type === "MemberExpression" && memberName(callee) === "parse") {
      const obj = unwrap(callee.object);
      if (obj.type === "Identifier" && obj.name === "JSON" && !declared(obj, ctx.fnOf.get(obj)!)) return true;
    }
  }
  if (e.type === "AwaitExpression") {
    const inner = unwrap(e.argument);
    if (inner.type === "CallExpression" && memberName(unwrap(inner.callee)) === "json") return true;
  }
  return false;
}

function isNonNullInit(node: N, ctx: Ctx): boolean {
  const e = unwrap(node);
  if (numericLiteral(e) !== null) return true;
  if (e.type === "Literal" && (typeof e.value === "string" || typeof e.value === "boolean")) return true;
  if (e.type === "TemplateLiteral") return true;
  if (e.type === "CallExpression") {
    const callee = unwrap(e.callee);
    if (callee.type === "Identifier" && (callee.name === "String" || callee.name === "Number" || callee.name === "Boolean") && !declared(callee, ctx.fnOf.get(callee)!)) {
      return true;
    }
    if (callee.type === "MemberExpression" && memberName(callee) === "randomUUID") {
      const obj = unwrap(callee.object);
      if (obj.type === "Identifier" && obj.name === "crypto" && !declared(obj, ctx.fnOf.get(obj)!)) return true;
    }
  }
  return false;
}

function alwaysExits(stmt: N | null | undefined): boolean {
  if (!stmt) return false;
  if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") return true;
  if (stmt.type === "BlockStatement") {
    const body = stmt.body as N[];
    return body.length > 0 && alwaysExits(body.at(-1));
  }
  return false;
}

function nullGuardedVar(test: N, keyOf: (id: N) => string | null, ctx: Ctx): string | null {
  const e = unwrap(test);
  if (e.type === "UnaryExpression" && e.operator === "!") {
    const arg = unwrap(e.argument);
    return arg.type === "Identifier" ? keyOf(arg) : null;
  }
  if (e.type === "BinaryExpression" && (e.operator === "==" || e.operator === "===")) {
    const left = unwrap(e.left);
    const right = unwrap(e.right);
    const isNullish = (n: N) =>
      (n.type === "Literal" && n.value === null) ||
      (e.operator === "==" && n.type === "Identifier" && n.name === "undefined" && !declared(n, ctx.fnOf.get(n)!));
    if (left.type === "Identifier" && isNullish(right)) return keyOf(left);
    if (right.type === "Identifier" && isNullish(left)) return keyOf(right);
  }
  if (e.type === "BinaryExpression" && e.operator === "!==") {
    const left = unwrap(e.left);
    const right = unwrap(e.right);
    const checkTypeof = (a: N, b: N) => {
      if (a.type !== "UnaryExpression" || a.operator !== "typeof" || b.type !== "Literal") return null;
      if (b.value !== "string" && b.value !== "number" && b.value !== "boolean") return null;
      const arg = unwrap(a.argument);
      return arg.type === "Identifier" ? keyOf(arg) : null;
    };
    return checkTypeof(left, right) ?? checkTypeof(right, left);
  }
  if (e.type === "LogicalExpression" && e.operator === "||") {
    const checkEq = (n: N, target: "null" | "undefined") => {
      const x = unwrap(n);
      if (x.type !== "BinaryExpression" || (x.operator !== "===" && x.operator !== "==")) return null;
      const match = (a: N, b: N) => {
        if (a.type !== "Identifier") return null;
        if (
          target === "null"
            ? b.type === "Literal" && b.value === null
            : b.type === "Identifier" && b.name === "undefined" && !declared(b, ctx.fnOf.get(b)!)
        ) {
          return keyOf(a);
        }
        return null;
      };
      return match(unwrap(x.left), unwrap(x.right)) ?? match(unwrap(x.right), unwrap(x.left));
    };
    const lNull = checkEq(e.left, "null");
    const rUndef = checkEq(e.right, "undefined");
    if (lNull && lNull === rUndef) return lNull;
    const lUndef = checkEq(e.left, "undefined");
    const rNull = checkEq(e.right, "null");
    if (lUndef && lUndef === rNull) return lUndef;
  }
  return null;
}

const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

/** Whether a declaration's initializer runs before `readNode` can observe it (avoids hoisted/TDZ folding). */
function initializedBefore(declarator: N, readNode: N, ctx: Ctx): boolean {
  if (within(readNode, declarator)) return false;
  const declStmt = ctx.parent.get(declarator);
  if (!declStmt || declStmt.type !== "VariableDeclaration") return false;
  const stmt = ctx.parent.get(declStmt)?.type === "ExportNamedDeclaration" ? ctx.parent.get(declStmt)! : declStmt;
  if (declStmt.kind === "var") {
    return ctx.fnOf.get(readNode) === ctx.fnOf.get(declStmt) && afterStatement(stmt, readNode, ctx);
  }
  return !(ctx.fnOf.get(readNode) === ctx.fnOf.get(declStmt) && readNode.start < declarator.end);
}

/** The file's variables, read once: where each name is declared, and which variables are ever set again. */
function variables(ctx: Ctx): Variables {
  const keys = new Map<N, string>();
  const references = new Map<string, N[]>();
  for (const n of ctx.nodes) {
    if (n.type !== "Identifier") continue;
    const d = declarationOf(n, ctx);
    if (!d) continue;
    const k = `${ctx.index.get(d.scope)}\0${n.name}`;
    keys.set(n, k);
    (references.get(k) ?? references.set(k, []).get(k)!).push(n);
  }
  const keyOf = (id: N) => keys.get(id) ?? null;
  const memberPath = (expr: N) => {
    let e = unwrap(expr);
    const path: (string | null)[] = [];
    while (e.type === "MemberExpression") {
      path.push(memberName(e));
      e = unwrap(e.object);
    }
    return { key: e.type === "Identifier" ? keyOf(e) : null, path: path.reverse() };
  };
  const targets: N[] = [];
  const looped = new Set<string>();
  const escaped: N[] = [];
  const privateStore = (member: N) => {
    const owner = unwrap(member.object);
    const d = owner.type === "Identifier" ? declarationOf(owner, ctx) : null;
    const key = keyOf(owner);
    return key !== null && d?.site.type === "VariableDeclarator" && ctx.fnOf.get(d.site)?.node && ctx.fnOf.get(d.site) === ctx.fnOf.get(member) &&
      d.site.init && unwrap(d.site.init).type === "ObjectExpression" &&
      references.get(key)?.every((n) => n === owner || n === d.site.id);
  };
  // A variable may also hold a member of another variable, such as `const key = row.key`.
  const aliases: [N, N][] = [];
  const patternAliases: [string, string, (string | null)[]][] = [];
  const inits = new Map<string, { declarator: N; init: N }>();
  const multiInit = new Set<string>();
  const nonNullGuards = new Map<string, N[]>();
  const linkPattern = (pat: N, rhsExpr: N, rhsKey: string, rhsPath: (string | null)[]): void => {
    const p = unwrap(pat);
    if (p.type === "Identifier") {
      const k = keyOf(p);
      if (k !== null) patternAliases.push([k, rhsKey, rhsPath]);
      return;
    }
    if (p.type === "AssignmentPattern") {
      linkPattern(p.left, rhsExpr, rhsKey, rhsPath);
      escaped.push(p.right);
      return;
    }
    if (p.type === "ObjectPattern") {
      for (const q of p.properties as N[]) {
        if (q.type === "RestElement") {
          escaped.push(rhsExpr);
          for (const id of rootsOf(q.argument)) {
            const k = keyOf(id);
            if (k !== null) patternAliases.push([k, rhsKey, rhsPath]);
          }
        } else if (q.type === "Property") {
          linkPattern(q.value, rhsExpr, rhsKey, [...rhsPath, keyName(q.key, q.computed)]);
        }
      }
      return;
    }
    if (p.type === "ArrayPattern") {
      for (let i = 0; i < (p.elements as (N | null)[]).length; i++) {
        const el = p.elements[i] as N | null;
        if (!el) continue;
        if (el.type === "RestElement") {
          escaped.push(rhsExpr);
          for (const id of rootsOf(el.argument)) {
            const k = keyOf(id);
            if (k !== null) patternAliases.push([k, rhsKey, rhsPath]);
          }
        } else {
          linkPattern(el, rhsExpr, rhsKey, [...rhsPath, String(i)]);
        }
      }
      return;
    }
    escaped.push(rhsExpr);
  };
  for (const n of ctx.nodes) {
    if (n.type === "IfStatement" && alwaysExits(n.consequent)) {
      const guarded = nullGuardedVar(n.test, keyOf, ctx);
      if (guarded) (nonNullGuards.get(guarded) ?? nonNullGuards.set(guarded, []).get(guarded)!).push(n);
    }
    if (n.type === "VariableDeclarator") {
      const decl = ctx.parent.get(n)!;
      // Declared once, a `var` in a loop is set on every pass.
      for (let p = ctx.parent.get(decl); decl.kind === "var" && p && p !== ctx.fnOf.get(decl)?.node; p = ctx.parent.get(p)) {
        if (!LOOPS.has(p.type)) continue;
        for (const id of rootsOf(n.id)) if (keyOf(id) !== null) looped.add(keyOf(id)!);
        break;
      }
      if (n.init) {
        if (n.id.type === "Identifier") {
          aliases.push([n.id, n.init]);
          const k = keyOf(n.id);
          if (k !== null) {
            if (inits.has(k) || multiInit.has(k)) {
              inits.delete(k);
              multiInit.add(k);
              looped.add(k);
            } else {
              inits.set(k, { declarator: n, init: n.init });
            }
          }
        } else {
          const rhs = memberPath(n.init);
          if (rhs.key !== null) linkPattern(n.id, n.init, rhs.key, rhs.path);
          else escaped.push(n.init);
        }
      }
    } else if (n.type === "AssignmentExpression") {
      targets.push(n.left);
      const lhs = unwrap(n.left);
      if (lhs.type === "Identifier") aliases.push([lhs, n.right]);
      else if (lhs.type === "ObjectPattern" || lhs.type === "ArrayPattern") {
        const rhs = memberPath(n.right);
        if (rhs.key !== null) linkPattern(lhs, n.right, rhs.key, rhs.path);
        else escaped.push(n.right);
      } else if (lhs.type === "MemberExpression" && !privateStore(lhs)) escaped.push(n.right);
    } else if (n.type === "UpdateExpression") targets.push(n.argument);
    else if (n.type === "UnaryExpression" && n.operator === "delete") targets.push(n.argument);
    else if (n.type === "ForInStatement" || n.type === "ForOfStatement") {
      if (n.left.type !== "VariableDeclaration") targets.push(n.left);
      if (n.type === "ForOfStatement") escaped.push(n.right);
    } else if (n.type === "CallExpression" || n.type === "NewExpression") {
      escaped.push(...n.arguments);
      const callee = unwrap(n.callee);
      if (callee.type === "MemberExpression") escaped.push(callee.object);
    } else if (n.type === "ReturnStatement" && n.argument) escaped.push(n.argument);
    else if (n.type === "Property" && ctx.parent.get(n)?.type === "ObjectExpression") escaped.push(n.value);
    else if (n.type === "SpreadElement" && ctx.parent.get(n)?.type === "ObjectExpression") escaped.push(n.argument);
    else if (n.type === "ArrayExpression") escaped.push(...n.elements.filter(Boolean));
  }
  const keysOf = (ids: N[]) => ids.flatMap((id) => keyOf(id) ?? []);
  const bound = new Set(targets.flatMap((t) => rootsOf(t, false)));
  const rebound = new Set([...keysOf([...bound]), ...looped]);
  // A member set (`x.y = …`, `x.n++`), through the variable or through another name for its object.
  const membersSet = new Set(keysOf(targets.flatMap((t) => rootsOf(t)).filter((id) => !bound.has(id))));
  const near = new Map<string, string[]>();
  const projections = new Map<string, { key: string; path: (string | null)[]; intoMember: boolean }[]>();
  const project = (from: string, key: string, path: (string | null)[], intoMember: boolean) =>
    (projections.get(from) ?? projections.set(from, []).get(from)!).push({ key, path, intoMember });
  for (const [a, b] of aliases) {
    const x = keyOf(a);
    const { key: y, path } = memberPath(b);
    if (x === null || y === null) continue;
    (near.get(x) ?? near.set(x, []).get(x)!).push(y);
    (near.get(y) ?? near.set(y, []).get(y)!).push(x);
    project(x, y, path, true);
    project(y, x, path, false);
  }
  for (const [x, y, path] of patternAliases) {
    (near.get(x) ?? near.set(x, []).get(x)!).push(y);
    (near.get(y) ?? near.set(y, []).get(y)!).push(x);
    project(x, y, path, true);
    project(y, x, path, false);
  }
  const queue = [...membersSet];
  for (const k of queue) {
    for (const m of near.get(k) ?? []) {
      if (membersSet.has(m)) continue;
      membersSet.add(m);
      queue.push(m);
    }
  }
  // A member of a variable is set anywhere in the file when the variable is (`x = …`, `x++`, `for (x of …)`) or the
  // member is: it may hold another value at each read.
  const changing = new Set([...rebound, ...membersSet]);
  const escapes = new Map<string, (string | null)[][]>();
  for (const expr of escaped) {
    const n = unwrap(expr);
    if (n.type === "ConditionalExpression") escaped.push(n.consequent, n.alternate);
    if (n.type === "LogicalExpression") escaped.push(n.left, n.right);
    if (n.type === "SequenceExpression" && n.expressions.length) escaped.push(n.expressions.at(-1));
    const { key, path } = memberPath(n.type === "SpreadElement" || n.type === "AwaitExpression" ? n.argument : n);
    if (key !== null) (escapes.get(key) ?? escapes.set(key, []).get(key)!).push(path);
  }
  const prefixOf = (prefix: (string | null)[], path: (string | null)[]) =>
    prefix.every((part, i) => part === null || path[i] === null || part === path[i]);
  const escapeMemo = new Map<string, boolean>();
  const mayEscape = (key: string, path: (string | null)[]) => {
    const signature = JSON.stringify([key, ...path]);
    if (escapeMemo.has(signature)) return escapeMemo.get(signature)!;
    const pending = [{ key, path }];
    const seen = new Set<string>();
    let uncertain = false;
    for (const state of pending) {
      const id = JSON.stringify([state.key, ...state.path]);
      if (seen.has(id)) continue;
      seen.add(id);
      // Aliases such as `a = a.next` can keep adding path components.
      if (pending.length > 256 || escapes.get(state.key)?.some((p) => p.length < state.path.length && prefixOf(p, state.path))) {
        uncertain = true;
        break;
      }
      for (const p of projections.get(state.key) ?? []) {
        if (p.intoMember) pending.push({ key: p.key, path: [...p.path, ...state.path] });
        else if (p.path.length < state.path.length && prefixOf(p.path, state.path)) pending.push({ key: p.key, path: state.path.slice(p.path.length) });
      }
    }
    escapeMemo.set(signature, uncertain);
    return uncertain;
  };
  // Establish whether a member path reads only plain data properties (JSON.parse, await *.json(), or plain object literals).
  const isPlainData = (key: string, path: string[], seen = new Set<string>()): boolean => {
    if ((path.length === 0 ? rebound : changing).has(key) || seen.has(key)) return false;
    seen.add(key);
    const init = inits.get(key)?.init;
    if (!init) return false;
    const e = unwrap(init);
    if (isJsonDataSource(e, ctx)) return true;
    if (isPlainObjectLiteral(e)) {
      let cur: N = e;
      for (let i = 0; i < path.length; i++) {
        if (!isPlainObjectLiteral(cur)) return false;
        const prop = (cur.properties as N[]).findLast((p) => p.type === "Property" && keyName(p.key, p.computed) === path[i]);
        if (!prop) return true;
        if (i + 1 < path.length) {
          const val = unwrap(prop.value);
          if (isJsonDataSource(val, ctx)) return true;
          if (isPlainObjectLiteral(val)) {
            cur = val;
            continue;
          }
          const mp = memberPath(val);
          if (mp.key !== null && !mp.path.includes(null)) return isPlainData(mp.key, [...(mp.path as string[]), ...path.slice(i + 1)], seen);
          return false;
        }
      }
      return true;
    }
    const mp = memberPath(e);
    if (mp.key !== null && !mp.path.includes(null)) return isPlainData(mp.key, [...(mp.path as string[]), ...path], seen);
    return false;
  };
  const varIsNonNull = (key: string, runNode: N, seen = new Set<string>()): boolean => {
    if (rebound.has(key) || seen.has(key)) return false;
    seen.add(key);
    if ((nonNullGuards.get(key) ?? []).some((stmt) => afterStatement(stmt, runNode, ctx))) return true;
    const entry = inits.get(key);
    if (!entry || !initializedBefore(entry.declarator, runNode, ctx)) return false;
    const e = unwrap(entry.init);
    if (isNonNullInit(e, ctx)) return true;
    if (e.type === "Identifier") {
      const k = keyOf(e);
      if (k !== null) return varIsNonNull(k, runNode, seen);
    }
    return false;
  };
  const literalArg = (node: N): BindArg | null => {
    const num = numericLiteral(node);
    if (num !== null) {
      const canonical = canonicalNumber(num);
      return canonical !== null ? { value: canonical, nonNull: true } : null;
    }
    if (node.type === "Literal" && (typeof node.value === "string" || typeof node.value === "boolean")) {
      return { value: `=${JSON.stringify(node.value)}`, nonNull: true };
    }
    if (node.type === "Literal" && node.value === null) return { value: null, nonNull: false, isNull: true };
    return null;
  };
  const constLiteralOf = (key: string, path: string[], readNode: N, seen = new Set<string>()): BindArg | null => {
    if ((path.length === 0 ? rebound : changing).has(key)) return null;
    if (path.length > 0 && mayEscape(key, path)) return null;
    const sig = JSON.stringify([key, ...path]);
    if (seen.has(sig)) return null;
    seen.add(sig);
    const entry = inits.get(key);
    if (!entry || !initializedBefore(entry.declarator, readNode, ctx)) return null;
    const e = unwrap(entry.init);
    if (path.length === 0) {
      const lit = literalArg(e);
      if (lit) return lit;
      const mp = memberPath(e);
      if (mp.key !== null && !mp.path.includes(null)) return constLiteralOf(mp.key, mp.path as string[], e, seen);
      return null;
    }
    if (isPlainObjectLiteral(e)) {
      let cur: N = e;
      for (let i = 0; i < path.length; i++) {
        if (!isPlainObjectLiteral(cur)) return null;
        const prop = (cur.properties as N[]).findLast((p) => p.type === "Property" && p.kind === "init" && keyName(p.key, p.computed) === path[i]);
        if (!prop) return null;
        const val = unwrap(prop.value);
        if (i + 1 === path.length) {
          const lit = literalArg(val);
          if (lit) return lit;
          const mp = memberPath(val);
          if (mp.key !== null && !mp.path.includes(null)) return constLiteralOf(mp.key, mp.path as string[], prop.value, seen);
          return null;
        }
        if (isPlainObjectLiteral(val)) {
          cur = val;
          continue;
        }
        const mp = memberPath(val);
        if (mp.key !== null && !mp.path.includes(null)) return constLiteralOf(mp.key, [...(mp.path as string[]), ...path.slice(i + 1)], prop.value, seen);
        return null;
      }
      return null;
    }
    const mp = memberPath(e);
    if (mp.key !== null && !mp.path.includes(null)) return constLiteralOf(mp.key, [...(mp.path as string[]), ...path], e, seen);
    return null;
  };
  return {
    keyOf,
    references,
    fixed: (key) => !rebound.has(key),
    membersChanged: (key) => membersSet.has(key),
    valueOf(arg, runNode) {
      const a = unwrap(arg);
      const lit = literalArg(a);
      if (lit) return lit;
      const { key, path } = memberPath(a);
      if (key === null || path.includes(null) || (path.length === 0 ? rebound : changing).has(key)) return { value: null, nonNull: false };
      if (path.length > 0 && (mayEscape(key, path) || !isPlainData(key, path as string[]))) return { value: null, nonNull: false };
      const folded = constLiteralOf(key, path as string[], runNode);
      if (folded) return folded;
      const nonNull = path.length === 0 && varIsNonNull(key, runNode);
      return { value: JSON.stringify([key, ...path]), nonNull };
    },
  };
}

const COMPARISONS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">="]);
const TESTS = new Set(["IfStatement", "ConditionalExpression", "WhileStatement", "DoWhileStatement", "ForStatement"]);
const LITERALS = new Set(["ObjectExpression", "ArrayExpression", "TemplateLiteral"]);

/** What reading a run's result needs: the file, the nodes of the function unit the statement is in, and its variables. */
interface Reads {
  ctx: Ctx;
  vars: Variables;
  calls: Map<N, N[]>;
  escapes: Set<N>;
  firstEffect: Map<Fn, N>;
  handlers: Set<N>;
}

function returned(from: N, r: Reads, hops: number, direct = true): boolean {
  const unit = r.ctx.fnOf.get(from)!;
  const fn = unit.node;
  if (!fn) return false;
  // The caller receives an outcome only after evaluating the whole return expression.
  if ((r.firstEffect.get(unit)?.start ?? Infinity) < from.end) return false;
  const calls = r.calls.get(fn);
  if (calls) return !r.escapes.has(fn) && direct && hops > 0 && calls.every((call) => decides(call, r, hops - 1));
  if (r.handlers.has(fn)) return true;
  // A public function can report the winner as its result, including through an aggregation it returns.
  for (let n: N | undefined = fn; n; n = r.ctx.parent.get(n)) {
    if (n.type === "ExportNamedDeclaration" || n.type === "ExportDefaultDeclaration") return true;
    if (n.type === "ReturnStatement") return hops > 0 && returned(n, r, hops - 1);
    if (n !== fn && (n.type === "BlockStatement" || isFunction(n))) return false;
  }
  return false;
}

/**
 * Whether the value at `n` decides something: it reaches the test of an if, a ternary or a loop, a switch, a return or
 * an arrow's body, or the left side of `&&` or `||` run as a statement. It passes on through awaits, `!`, comparisons,
 * logical operators, a ternary whose value is used, and member reads (`row.id`), and through a variable (see kept).
 * Put in an object, an array, a template or a call's arguments, it counts only where that is returned to the caller
 * (`return Response.json({ ok })`).
 * shortcut: so `assert(n === 1)` is no check, nor a copy made by assignment (`ok = n === 1`) or an object kept in a
 * variable before it is returned; follow them if real code checks that way.
 */
function decides(n: N, r: Reads, hops: number): boolean {
  let cur = n;
  let held = false;
  for (let p = r.ctx.parent.get(cur); p; cur = p, p = r.ctx.parent.get(p)) {
    const passes =
      p.type === "AwaitExpression" ||
      unwrap(p) !== p ||
      (p.type === "UnaryExpression" && p.operator === "!") ||
      (p.type === "BinaryExpression" && COMPARISONS.has(p.operator)) ||
      (p.type === "MemberExpression" && p.object === cur) ||
      (p.type === "ConditionalExpression" && (p.test !== cur || outerOf(p, r.ctx).parent?.type !== "ExpressionStatement"));
    if (passes) continue;
    if (LITERALS.has(p.type) || (p.type === "Property" && p.value === cur) || ((p.type === "CallExpression" || p.type === "NewExpression") && p.arguments.includes(cur))) {
      held = true;
      continue;
    }
    // Not an arrow's body: a callback's value (`setTimeout(() => log({ ok }))`) need not reach the caller.
    if (held) return p.type === "ReturnStatement" && returned(p, r, hops, false);
    if (p.type === "LogicalExpression") {
      // Run as a statement, its left side decides whether the right one runs; elsewhere the value passes on.
      if (p.left === cur && p.operator !== "??" && r.ctx.parent.get(p)?.type === "ExpressionStatement") return true;
      continue;
    }
    if (p.type === "VariableDeclarator" && p.init === cur) return kept(p.id, [], r, hops);
    if (TESTS.has(p.type)) return p.test === cur;
    if (p.type === "ReturnStatement" || (p.type === "ArrowFunctionExpression" && p.body === cur)) return returned(p, r, hops);
    return p.type === "SwitchStatement" && p.discriminant === cur;
  }
  return false;
}

/**
 * Whether reading `path` off the value at `n` decides something (see decides). Each step lists the member names it may
 * take; the value may be kept in a variable or a pattern on the way (see kept).
 */
function reaches(n: N, path: ResultPath, r: Reads, hops: number): boolean {
  if (path.length === 0) return decides(n, r, hops);
  const { cur, parent } = outerOf(n, r.ctx);
  if (parent?.type === "MemberExpression" && parent.object === cur) return path[0]!.includes(memberName(parent) ?? "") && reaches(parent, path.slice(1), r, hops);
  return parent?.type === "VariableDeclarator" && parent.init === cur && kept(parent.id, path, r, hops);
}

/**
 * The same for a value a declaration keeps: in a pattern that takes the path's members (`const { meta: { changes } }`),
 * or in a variable never set again, read where the rest of the path decides something. `hops` bounds the variables
 * followed to two, as in `const r = await stmt.run(); const n = r.meta.changes; if (n === 0) …`.
 * shortcut: a variable set again counts no read, even one made before it is set again; read it by flow if real code
 * checks that way.
 */
function kept(target: N, path: ResultPath, r: Reads, hops: number): boolean {
  if (target.type === "AssignmentPattern") return kept(target.left, path, r, hops);
  if (target.type === "ObjectPattern") {
    return path.length > 0 && target.properties.some((p: N) => p.type === "Property" && path[0]!.includes(keyName(p.key, p.computed) ?? "") && kept(p.value, path.slice(1), r, hops));
  }
  if (target.type === "ArrayPattern") {
    return target.elements.some((e: N | null, i: number) => e && path[0]?.includes(String(i)) && kept(e, path.slice(1), r, hops));
  }
  const key = target.type === "Identifier" && hops > 0 ? r.vars.keyOf(target) : null;
  if (key === null || !r.vars.fixed(key)) return false;
  return r.vars.references.get(key)?.some((n) => n !== target && n.start >= target.end && reaches(n, path, r, hops - 1)) ?? false;
}

/** The `.bind()` arguments nearest `from` on its chain, down to the prepare call; null when the chain has none. */
function bindOf(from: N): N[] | null {
  for (let e = unwrap(from); e.type === "CallExpression"; ) {
    const callee = unwrap(e.callee);
    if (callee.type !== "MemberExpression" || memberName(callee) === "prepare") return null;
    if (memberName(callee) === "bind") return e.arguments;
    e = unwrap(callee.object);
  }
  return null;
}

/** The start of a call chain: `env.DB.prepare(…).bind(…).run()` → the prepare call; `stmt.bind(…)` → `stmt`. */
function chainRoot(expr: N): N {
  let e = unwrap(expr);
  while (e.type === "CallExpression" && unwrap(e.callee).type === "MemberExpression" && memberName(unwrap(e.callee)) !== "prepare") {
    e = unwrap(unwrap(e.callee).object);
  }
  return e;
}

/**
 * The variable a prepared (and bound) statement is kept in, `const stmt = env.DB.prepare(…).bind(…)`, and the end of
 * that chain, whose `.bind()` gives the arguments of a run that binds none of its own.
 */
function preparedValue(prepare: N, ctx: Ctx): N {
  let cur = prepare;
  for (;;) {
    const m = ctx.parent.get(cur);
    const call = m && ctx.parent.get(m);
    if (m?.type !== "MemberExpression" || m.object !== cur || memberName(m) !== "bind" || call?.type !== "CallExpression") break;
    cur = call;
  }
  return cur;
}

// What tells whether a run changed a row: its `meta.changes`, and the rows a RETURNING gives back. `.first()` gives
// the row or null; `.all()` gives an array, always truthy, so only its length or first row tells. Without RETURNING,
// `.first()` on a write yields nothing that tells whether a row changed.
// shortcut: the rows of `.raw()` never count; add them here if real code checks that way.
export type ResultPath = readonly (readonly string[])[];
const CHANGES = [["meta"], ["changes"]];
const ROWS = [["results"], ["length", "0"]];

export function resultPaths(method: string | null, returning: boolean): ResultPath[] {
  if (method === "first") return returning ? [[]] : [];
  if (method !== "run" && method !== "all") return [];
  return returning ? [CHANGES, ROWS] : [CHANGES];
}

/** Whether a statement's result is checked: meta.changes and RETURNING rows are tracked separately (spec §8.1). */
function resultChecked(exec: N, r: Reads, returning: boolean): { changes: boolean; rows: boolean } {
  const method = memberName(unwrap(exec.callee));
  if (method === "first") return { changes: false, rows: returning && reaches(exec, [], r, 4) };
  if (method !== "run" && method !== "all") return { changes: false, rows: false };
  return {
    changes: reaches(exec, CHANGES, r, 4),
    rows: returning && reaches(exec, ROWS, r, 4),
  };
}

/** `<D1 binding>.prepare(<literal SQL>)` statements; a non-literal SQL string is a spot not examined. */
export function d1Statements(ctx: Ctx, notes: NotExamined): D1Stmt[] {
  const calls = ctx.nodes.flatMap((n) => {
    const c = bindingCall(n, ctx);
    return c?.kind === "d1" ? [c] : [];
  });
  if (calls.length === 0) return [];
  const vars = variables(ctx);
  // Execs (`.run()`, `.first()`, …) and batch items, grouped once by where their chain starts: a prepare call, or the
  // variable a statement is kept in, wherever it is read (a nested callback too), never a same-named one declared
  // elsewhere. Grouping keeps large generated files linear (Review Focus 2).
  const group = (nodes: N[]) => {
    const out = new Map<N | string, N[]>();
    for (const n of nodes) {
      const r = chainRoot(n);
      const key = r.type === "Identifier" ? vars.keyOf(r) : r;
      if (key !== null) (out.get(key) ?? out.set(key, []).get(key)!).push(n);
    }
    return out;
  };
  // Batch items, each with the batch() call that runs it.
  const batchOf = new Map<N, N>();
  const batches = group(
    calls.flatMap((c) => {
      const list = c.method === "batch" && c.call.arguments[0] ? unwrap(c.call.arguments[0]) : null;
      const items = list?.type === "ArrayExpression" ? (list.elements.filter(Boolean) as N[]) : [];
      for (const item of items) batchOf.set(item, c.call);
      return items;
    }),
  );
  const execs = group(ctx.nodes.filter((n) => n.type === "CallExpression" && EXEC.has(memberName(unwrap(n.callee)) ?? "")));
  const directCalls = new Map<N, N[]>();
  const callees = new Set<N>();
  const firstEffect = new Map<Fn, N>();
  for (const n of ctx.nodes) {
    if (n.type !== "CallExpression") continue;
    const fn = ctx.fnOf.get(n)!;
    const binding = bindingCall(n, ctx);
    if (!firstEffect.has(fn) && (isGlobalFetch(n, ctx) ||
      binding?.kind === "kv" && ["put", "delete"].includes(binding.method) ||
      binding?.kind === "queue_producer" && ["send", "sendBatch"].includes(binding.method) ||
      binding?.kind === "r2" && ["put", "delete"].includes(binding.method))) firstEffect.set(fn, n);
    const callee = unwrap(n.callee);
    const site = callee.type === "Identifier" ? declarationOf(callee, ctx)?.site : null;
    const target = site?.type === "VariableDeclarator" && site.init ? unwrap(site.init) : site;
    if (isFunction(target)) {
      callees.add(callee);
      (directCalls.get(target) ?? directCalls.set(target, []).get(target)!).push(n);
    }
  }
  const handlers = new Set([...ctx.handlers.values()].flatMap((h) => h.fn ? [h.fn] : []));
  const escapes = new Set<N>(handlers);
  for (const fn of directCalls.keys()) {
    const { cur, parent } = outerOf(fn, ctx);
    const held = parent?.type === "VariableDeclarator" && parent.init === cur ? parent : null;
    const id = fn.type === "FunctionDeclaration" ? fn.id : held?.id;
    const key = id?.type === "Identifier" ? vars.keyOf(id) : null;
    const owner = held ? ctx.parent.get(ctx.parent.get(held)!) : parent;
    if (key === null || !vars.fixed(key) || owner?.type.startsWith("Export") ||
      vars.references.get(key)?.some((ref) => ref !== id && !namesOnly(ctx, ref) && !callees.has(ref))) escapes.add(fn);
  }
  const reads: Reads = { ctx, vars, calls: directCalls, escapes, firstEffect, handlers };
  const out: D1Stmt[] = [];
  for (const c of calls) {
    if (!NO_SQL.has(c.method)) notes.push({ item: spot(ctx, c.call), reason: "orm_or_dynamic_sql" });
    if (c.method !== "prepare") continue;
    const sql = literalString(c.call.arguments[0]);
    if (sql === null) notes.push({ item: spot(ctx, c.call), reason: "orm_or_dynamic_sql" });
    const prepared = preparedValue(c.call, ctx);
    const { cur, parent } = outerOf(prepared, ctx);
    const id = parent?.type === "VariableDeclarator" && parent.init === cur && parent.id.type === "Identifier" ? parent.id as N : null;
    const heldKey = id && vars.keyOf(id);
    // A variable set again may hold another statement at each read, so none of its runs counts as this one's.
    const stable = heldKey !== null && vars.fixed(heldKey);
    const keys: (N | string)[] = stable ? [c.call, heldKey] : [c.call];
    const shape = classifySql(sql ?? "");
    // A run binds its own arguments, or runs with those the kept statement was bound with.
    const argsOf = (from: N, runNode: N): BindArg[] | null => {
      const list = bindOf(from) ?? (stable ? bindOf(prepared) : null) ?? [];
      return list.some((a) => a.type === "SpreadElement") ? null : list.map((a) => vars.valueOf(a, runNode));
    };
    const runs: D1Run[] = [
      ...keys
        .flatMap((k) => execs.get(k) ?? [])
        .map((e) => {
          const res = shape.op !== "select" ? resultChecked(e, reads, shape.returning) : { changes: false, rows: false };
          return { node: e, unit: unitOf(ctx.fnOf.get(e)!), at: e.start, checked: res.changes || res.rows, checkedRows: res.rows, args: argsOf(unwrap(e.callee).object, e) };
        }),
      // A batch's results are not read per statement here, so a batch run is never a checked one.
      ...keys.flatMap((k) => batches.get(k) ?? []).map((item) => {
        const batchNode = batchOf.get(item)!;
        return { node: batchNode, unit: unitOf(ctx.fnOf.get(batchNode)!), at: item.start, checked: false, checkedRows: false, args: argsOf(item, batchNode) };
      }),
    ].sort((a, b) => a.at - b.at);
    const refs = stable ? vars.references.get(heldKey) ?? [] : [];
    const recognized = new Set(keys.flatMap((k) => [
      ...(execs.get(k) ?? []).map((e) => chainRoot(unwrap(e.callee).object)),
      ...(batches.get(k) ?? []).map(chainRoot),
    ]));
    const executionUnseen = stable
      ? ctx.parent.get(ctx.parent.get(parent!)!)?.type === "ExportNamedDeclaration" ||
        refs.some((ref) => ref !== id && !namesOnly(ctx, ref) && !recognized.has(ref))
      : runs.length === 0 && (parent?.type !== "ExpressionStatement" || parent.expression !== cur);
    if (executionUnseen && sql !== null) notes.push({ item: spot(ctx, c.call), reason: "orm_or_dynamic_sql" });
    out.push({ ...c, sql, shape, checksChanges: runs.some((r) => r.checked), inBatch: keys.some((k) => batches.has(k)), runs, executionUnseen });
  }
  return out;
}

export function d1Drafts(ctx: Ctx, stmts: D1Stmt[]): Draft[] {
  const drafts: Draft[] = [];
  // Group executed SELECTs by their execution unit (not prepare scope) so separate functions sharing
  // module-prepared statements never pair falsely.
  type UnitStmt = { stmt: D1Stmt; runs: D1Run[] };
  const reads = new Map<Fn, UnitStmt[]>();
  const clearStmts: D1Stmt[] = [];
  const runsByUnit = (runs: D1Run[]) => {
    const m = new Map<Fn, D1Run[]>();
    for (const r of runs) (m.get(r.unit) ?? m.set(r.unit, []).get(r.unit)!).push(r);
    return m;
  };
  let insertCount = 0;
  let totalInserts = 0;
  for (const r of stmts) {
    if (r.sql === null) continue;
    if (r.shape.op === "insert" && r.shape.table !== null) {
      totalInserts++;
      if (r.runs.length > 0) insertCount++;
    }
    if (r.shape.op === "delete" || r.shape.op === "update" || r.shape.replaces || r.shape.upserts) clearStmts.push(r);
    if (r.shape.op !== "select" || !r.runs.length) continue;
    for (const [unit, unitRuns] of runsByUnit(r.runs)) {
      (reads.get(unit) ?? reads.set(unit, []).get(unit)!).push({ stmt: r, runs: unitRuns });
    }
  }
  const hasInsert = insertCount > 0;
  if (hasInsert && totalInserts > 1) {
    for (const r of stmts) {
      if (r.sql !== null && r.shape.op === "insert" && r.shape.table !== null && !r.shape.replaces && !r.shape.upserts) {
        clearStmts.push(r);
      }
    }
  }
  const helperGraph = (() => {
    if (!hasInsert || clearStmts.length === 0) return null;
    const vars = variables(ctx);
    const isAwaited = (expr: N): boolean => {
      let cur = expr;
      let p = ctx.parent.get(cur);
      while (p && unwrap(p) !== p) {
        cur = p;
        p = ctx.parent.get(p);
      }
      return p?.type === "AwaitExpression";
    };
    const settledAtReturn = (expr: N): boolean => {
      if (isAwaited(expr)) return true;
      const { cur, parent } = outerOf(expr, ctx);
      if (parent?.type === "ArrowFunctionExpression" && parent.body === cur) return true;
      return parent?.type === "ReturnStatement" && !finallyMayOverrideReturn(parent, ctx.fnOf.get(parent)?.node, ctx);
    };
    const sharesLoop = (unit: Fn, node: N, a: N, b: N): boolean => {
      for (let p = ctx.parent.get(node); p && p !== unit.node; p = ctx.parent.get(p)) {
        if (LOOPS.has(p.type) && (within(a, p) || within(b, p))) return true;
      }
      return false;
    };
    const isWriteTarget = (expr: N): boolean => {
      let cur = expr;
      let p = ctx.parent.get(cur);
      while (p) {
        if (unwrap(p) !== p) {
          cur = p;
          p = ctx.parent.get(p);
          continue;
        }
        if (p.type === "Property" && p.value === cur) {
          cur = p;
          p = ctx.parent.get(p);
          continue;
        }
        if (p.type === "ObjectPattern" || p.type === "ArrayPattern" || p.type === "RestElement") {
          cur = p;
          p = ctx.parent.get(p);
          continue;
        }
        if (p.type === "AssignmentPattern" && p.left === cur) {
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
    const fnMutatesOrEscapesThis = (fnNode: N): boolean => {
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
    const objPropImmutable = (objIdent: N, initObj: N, seen = new Set<N>()): boolean => {
      if (seen.has(initObj)) return false;
      seen.add(initObj);
      const k = vars.keyOf(objIdent);
      if (!k || !vars.fixed(k) || vars.membersChanged(k)) return false;
      const d = declarationOf(objIdent, ctx);
      if (!d || d.site.type !== "VariableDeclarator" || !d.site.init) return false;
      const vd = ctx.parent.get(d.site);
      if (vd && ctx.parent.get(vd)?.type === "ExportNamedDeclaration") return false;
      if ((initObj.properties as N[]).some((p) => p.type !== "Property" || p.kind !== "init" || keyName(p.key, p.computed) === null)) return false;
      for (const r of vars.references.get(k) ?? []) {
        if (r === d.site.id || namesOnly(ctx, r)) continue;
        const { cur, parent } = outerOf(r, ctx);
        if (parent?.type !== "MemberExpression" || parent.object !== cur || memberName(parent) === null) return false;
      }
      for (const prop of initObj.properties as N[]) {
        const val = unwrap(prop.value);
        const isFnNode = (x: N): boolean => isFunction(x);
        if (isFnNode(val)) {
          if (fnMutatesOrEscapesThis(val)) return false;
        } else if (val.type === "Literal" || (val.type === "TemplateLiteral" && val.expressions.length === 0)) {
          continue;
        } else if (val.type === "Identifier") {
          const fnDecl = declarationOf(val, ctx);
          const fnKey = vars.keyOf(val);
          if (fnDecl?.site.type === "FunctionDeclaration") {
            if (fnMutatesOrEscapesThis(fnDecl.site)) return false;
          } else if (fnDecl?.site.type === "VariableDeclarator" && fnDecl.site.id.type === "Identifier" && fnKey && vars.fixed(fnKey) && fnDecl.site.init) {
            const inner = unwrap(fnDecl.site.init);
            if (isFnNode(inner)) {
              if (fnMutatesOrEscapesThis(inner)) return false;
            } else {
              return false;
            }
          } else {
            return false;
          }
        } else {
          return false;
        }
      }
      return true;
    };
    const resolveFnUnit = (expr: N, depth = 0, seen = new Set<string>()): Fn | null => {
      if (depth > 16) return null;
      const e: N = unwrap(expr);
      if (isFunction(e)) {
        const fn = ctx.fnOf.get(e);
        return fn ? unitOf(fn) : null;
      }
      const node: N = e;
      if (node.type === "Identifier") {
        const k = vars.keyOf(node);
        if (!k || seen.has(k)) return null;
        seen.add(k);
        const d = declarationOf(node, ctx);
        if (!d) return null;
        if (d.site.type === "FunctionDeclaration") {
          const fn = ctx.fnOf.get(d.site);
          return fn ? unitOf(fn) : null;
        }
        if (d.site.type === "VariableDeclarator" && d.site.id.type === "Identifier" && vars.fixed(k) && d.site.init) {
          return resolveFnUnit(d.site.init, depth + 1, seen);
        }
        return null;
      }
      if (node.type === "MemberExpression" && !node.computed) {
        const prop = memberName(node);
        if (!prop) return null;
        const obj = unwrap(node.object);
        if (obj.type === "ThisExpression") {
          for (let p = ctx.parent.get(ctx.fnOf.get(node)?.node ?? node); p; p = ctx.parent.get(p)) {
            if (p.type === "ClassDeclaration" || p.type === "ClassExpression") {
              const body = (p.body?.body ?? []) as N[];
              const field = body.findLast((m) => m.type === "PropertyDefinition" && !m.static && keyName(m.key, m.computed) === prop);
              if (field) return field.value ? resolveFnUnit(field.value, depth + 1, seen) : null;
              const method = body.findLast((m) => m.type === "MethodDefinition" && !m.static && m.kind !== "constructor" && keyName(m.key, m.computed) === prop);
              return method && method.kind === "method" && method.value ? resolveFnUnit(method.value, depth + 1, seen) : null;
            }
            if (p.type === "ObjectExpression") {
              const m = (p.properties as N[]).findLast((q) => q.type === "Property" && keyName(q.key, q.computed) === prop);
              return m?.kind === "init" && m.value ? resolveFnUnit(m.value, depth + 1, seen) : null;
            }
          }
        } else if (obj.type === "Identifier") {
          const d = declarationOf(obj, ctx);
          if (d?.site.type === "VariableDeclarator" && d.site.init) {
            const initObj = unwrap(d.site.init);
            if (initObj.type === "ObjectExpression" && objPropImmutable(obj, initObj)) {
              const m = (initObj.properties as N[]).findLast((q) => q.type === "Property" && q.kind === "init" && keyName(q.key, q.computed) === prop);
              return m?.value ? resolveFnUnit(m.value, depth + 1, seen) : null;
            }
          }
        }
      }
      return null;
    };
    const memberAssignedFns = new Map<string, Set<Fn>>();
    const addMemberFn = (prop: string, fn: Fn | null) => {
      if (!fn) return;
      (memberAssignedFns.get(prop) ?? memberAssignedFns.set(prop, new Set()).get(prop)!).add(fn);
    };
    for (const n of ctx.nodes) {
      if (n.type === "AssignmentExpression") {
        const lhs = unwrap(n.left);
        const prop = lhs.type === "MemberExpression" ? memberName(lhs) : null;
        if (prop !== null) addMemberFn(prop, resolveFnUnit(n.right));
      } else if (n.type === "CallExpression") {
        const c = unwrap(n.callee);
        const obj = c.type === "MemberExpression" ? unwrap(c.object) : null;
        if (obj?.type === "Identifier" && obj.name === "Object" && !declarationOf(obj, ctx) && memberName(c) === "assign") {
          for (const a of n.arguments.slice(1) as N[]) {
            const u = unwrap(a);
            if (u.type !== "ObjectExpression") continue;
            for (const q of u.properties as N[]) {
              if (q.type !== "Property" || q.kind !== "init") continue;
              const prop = keyName(q.key, q.computed);
              if (prop !== null && q.value) addMemberFn(prop, resolveFnUnit(q.value));
            }
          }
        }
      }
    }
    type CallEdge = { call: N; argCall?: N; target: Fn; directInUnit: boolean; settledBeforeNext: boolean; settledAtReturn: boolean; partialAdvance?: boolean };
    const directEdges = new Map<Fn, CallEdge[]>();
    const escapeRefs = new Map<Fn, { node: N; target: Fn }[]>();
    const directCallees = new Set<N>();
    const hasDirectYield = (fnNode: N): boolean =>
      nodesWithin(ctx, fnNode).some((node) => node.type === "YieldExpression" && ctx.fnOf.get(node)?.node === fnNode);
    const mayBreakForOf = (loopBody: N, ownerFn: Fn | undefined): boolean =>
      nodesWithin(ctx, loopBody).some(
        (node) =>
          ctx.fnOf.get(node) === ownerFn &&
          (node.type === "BreakStatement" || node.type === "ReturnStatement" || node.type === "ThrowStatement"),
      );
    const isDiscarded = (cur: N, parent: N | undefined): boolean =>
      Boolean(
        (parent?.type === "ExpressionStatement" && parent.expression === cur) ||
        (parent?.type === "UnaryExpression" && parent.operator === "void" && parent.argument === cur) ||
        (parent?.type === "SequenceExpression" && parent.expressions.at(-1) !== cur),
      );
    const unwrapParent = (node: N): { cur: N; parent: N | undefined } => {
      let cur = node;
      let parent = ctx.parent.get(cur);
      while (parent && unwrap(parent) !== parent) {
        cur = parent;
        parent = ctx.parent.get(parent);
      }
      return { cur, parent };
    };
    const recordGeneratorUse = (expr: N, argCall: N, target: Fn, targetHasYield: boolean, seenVars: Set<string>): void => {
      const pushEdge = (site: N, settledBeforeNext: boolean, settledAtReturn: boolean, partialAdvance = false) => {
        const siteFn = ctx.fnOf.get(site)!;
        const siteUnit = unitOf(siteFn);
        (directEdges.get(siteUnit) ?? directEdges.set(siteUnit, []).get(siteUnit)!).push({
          call: site,
          argCall,
          target,
          directInUnit: siteFn === siteUnit,
          settledBeforeNext,
          settledAtReturn,
          partialAdvance,
        });
      };
      const pushEscape = (node: N) => {
        const u = unitOf(ctx.fnOf.get(node)!);
        (escapeRefs.get(u) ?? escapeRefs.set(u, []).get(u)!).push({ node, target });
      };
      const { cur, parent } = outerOf(expr, ctx);
      if (isDiscarded(cur, parent)) return;
      if (
        parent?.type === "VariableDeclarator" &&
        parent.init === cur &&
        parent.id.type === "Identifier" &&
        !ctx.parent.get(ctx.parent.get(parent)!)?.type.startsWith("Export")
      ) {
        const k = vars.keyOf(parent.id);
        if (k !== null && vars.fixed(k) && !seenVars.has(k)) {
          seenVars.add(k);
          for (const r of vars.references.get(k) ?? []) {
            if (r === parent.id || namesOnly(ctx, r)) continue;
            if (!initializedBefore(parent, r, ctx)) {
              const used = outerOf(r, ctx);
              if (!isDiscarded(used.cur, used.parent)) pushEscape(r);
              continue;
            }
            recordGeneratorUse(r, argCall, target, targetHasYield, seenVars);
          }
          return;
        }
      }
      if (parent?.type === "ForOfStatement" && parent.right === cur) {
        if (target.node?.async && !parent.await) return;
        const partial = targetHasYield && mayBreakForOf(parent.body, ctx.fnOf.get(parent));
        pushEdge(parent, true, true, partial);
        return;
      }
      if (parent?.type === "MemberExpression" && parent.object === cur) {
        const prop = memberName(parent);
        const { cur: memCur, parent: memParent } = unwrapParent(parent);
        if (prop === "next" && memParent?.type === "CallExpression" && memParent.callee === memCur) {
          const isAsyncGen = Boolean(target.node?.async);
          pushEdge(memParent, isAsyncGen ? isAwaited(memParent) : true, isAsyncGen ? settledAtReturn(memParent) : true, targetHasYield);
          return;
        }
        if (seenVars.size === 0 && (prop === "return" || prop === "throw") && memParent?.type === "CallExpression" && memParent.callee === memCur) {
          return;
        }
      }
      if (parent?.type === "YieldExpression" && parent.delegate && parent.argument === cur) {
        if (target.node?.async && !ctx.fnOf.get(parent)?.node?.async) return;
        pushEdge(parent, true, true, targetHasYield);
        return;
      }
      if (!target.node?.async) {
        if (parent?.type === "SpreadElement" && parent.argument === cur) {
          const pType = ctx.parent.get(parent)?.type;
          if (pType === "ArrayExpression" || pType === "CallExpression" || pType === "NewExpression") {
            pushEdge(parent, true, true, false);
            return;
          }
        }
        if (parent?.type === "VariableDeclarator" && parent.init === cur && parent.id.type === "ArrayPattern") {
          pushEdge(parent, true, true, targetHasYield);
          return;
        }
      }
      pushEscape(expr);
    };
    for (const n of ctx.nodes) {
      if (n.type !== "CallExpression") continue;
      const callee = unwrap(n.callee);
      const target = resolveFnUnit(callee);
      const fn = ctx.fnOf.get(n)!;
      const unit = unitOf(fn);
      if (!target) {
        if (callee.type === "MemberExpression") {
          const prop = memberName(callee);
          const obj = unwrap(callee.object);
          if (prop !== null) {
            const cands = new Set<Fn>(memberAssignedFns.get(prop) ?? []);
            if (obj.type === "Identifier") {
              const d = declarationOf(obj, ctx);
              const initObj = d?.site.type === "VariableDeclarator" && d.site.init ? unwrap(d.site.init) : null;
              if (initObj?.type === "ObjectExpression") {
                const m = (initObj.properties as N[]).findLast((q) => q.type === "Property" && q.kind === "init" && keyName(q.key, q.computed) === prop);
                const initFn = m?.value ? resolveFnUnit(m.value) : null;
                if (initFn) cands.add(initFn);
              }
            }
            for (const cand of cands) {
              (escapeRefs.get(unit) ?? escapeRefs.set(unit, []).get(unit)!).push({ node: n, target: cand });
            }
          }
        }
        continue;
      }
      directCallees.add(callee);
      if (target.node?.generator) {
        recordGeneratorUse(n, n, target, hasDirectYield(target.node), new Set());
        continue;
      }
      (directEdges.get(unit) ?? directEdges.set(unit, []).get(unit)!).push({
        call: n,
        target,
        directInUnit: fn === unit,
        settledBeforeNext: isAwaited(n),
        settledAtReturn: settledAtReturn(n),
      });
    }
    for (const n of ctx.nodes) {
      if (n.type === "Identifier") {
        if (namesOnly(ctx, n) || directCallees.has(n)) continue;
        const d = declarationOf(n, ctx);
        if (!d || d.site === n || d.site.id === n) continue;
        let declParent = ctx.parent.get(n);
        while (declParent && unwrap(declParent) !== declParent) declParent = ctx.parent.get(declParent);
        if (
          declParent?.type === "VariableDeclarator" &&
          unwrap(declParent.init) === n &&
          declParent.id.type === "Identifier" &&
          vars.fixed(vars.keyOf(declParent.id) ?? "") &&
          !ctx.parent.get(ctx.parent.get(declParent)!)?.type.startsWith("Export")
        ) {
          continue;
        }
        const target = resolveFnUnit(n);
        if (target) {
          const unit = unitOf(ctx.fnOf.get(n)!);
          (escapeRefs.get(unit) ?? escapeRefs.set(unit, []).get(unit)!).push({ node: n, target });
        }
      } else if (n.type === "MemberExpression" && !n.computed && !directCallees.has(n)) {
        const target = resolveFnUnit(n);
        if (target) {
          const unit = unitOf(ctx.fnOf.get(n)!);
          (escapeRefs.get(unit) ?? escapeRefs.set(unit, []).get(unit)!).push({ node: n, target });
        }
      }
    }
    const unseenClearRefs = new Map<D1Stmt, { unit: Fn; node: N }[]>();
    for (const t of clearStmts) {
      if (!t.executionUnseen) continue;
      const list: { unit: Fn; node: N }[] = [{ unit: unitOf(t.fn), node: t.call }];
      const { cur, parent } = outerOf(preparedValue(t.call, ctx), ctx);
      if (parent?.type === "VariableDeclarator" && parent.init === cur && parent.id.type === "Identifier") {
        const k = vars.keyOf(parent.id);
        if (k !== null && vars.fixed(k)) {
          for (const ref of vars.references.get(k) ?? []) {
            if (ref !== parent.id && !namesOnly(ctx, ref)) list.push({ unit: unitOf(ctx.fnOf.get(ref)!), node: ref });
          }
        }
      }
      unseenClearRefs.set(t, list);
    }
    const reverseCallers = new Map<Fn, Set<Fn>>();
    const addReverseCaller = (target: Fn, caller: Fn) => {
      let callers = reverseCallers.get(target);
      if (!callers) {
        callers = new Set();
        reverseCallers.set(target, callers);
      }
      callers.add(caller);
    };
    for (const [caller, edges] of directEdges) {
      for (const e of edges) addReverseCaller(e.target, caller);
    }
    for (const [caller, refs] of escapeRefs) {
      for (const r of refs) addReverseCaller(r.target, caller);
    }
    type ClearIndex = {
      matchingClears: D1Stmt[];
      directClearsByUnit: Map<Fn, { t: D1Stmt; x: D1Run }[]>;
      unseenClearsByUnit: Map<Fn, { t: D1Stmt; r: { unit: Fn; node: N } }[]>;
      canReachClear: Set<Fn>;
    };
    const clearIndexCache = new Map<string, ClearIndex>();
    const clearIndexFor = (binding: string): ClearIndex => {
      const hit = clearIndexCache.get(binding);
      if (hit) return hit;
      const matchingClears = clearStmts.filter((t) => t.binding === binding && t.shape.table !== null);
      const directClearsByUnit = new Map<Fn, { t: D1Stmt; x: D1Run }[]>();
      const unseenClearsByUnit = new Map<Fn, { t: D1Stmt; r: { unit: Fn; node: N } }[]>();
      const canReachClear = new Set<Fn>();
      const queue: Fn[] = [];
      const enqueue = (unit: Fn) => {
        if (canReachClear.has(unit)) return;
        canReachClear.add(unit);
        queue.push(unit);
      };
      for (const t of matchingClears) {
        for (const x of t.runs) {
          (directClearsByUnit.get(x.unit) ?? directClearsByUnit.set(x.unit, []).get(x.unit)!).push({ t, x });
          enqueue(x.unit);
        }
        for (const r of unseenClearRefs.get(t) ?? []) {
          (unseenClearsByUnit.get(r.unit) ?? unseenClearsByUnit.set(r.unit, []).get(r.unit)!).push({ t, r });
          enqueue(r.unit);
        }
      }
      for (let i = 0; i < queue.length; i++) {
        for (const caller of reverseCallers.get(queue[i]!) ?? []) enqueue(caller);
      }
      const entry: ClearIndex = { matchingClears, directClearsByUnit, unseenClearsByUnit, canReachClear };
      clearIndexCache.set(binding, entry);
      return entry;
    };
    const staticTruth = (expr: N, paramTruth?: Map<string, boolean>, depth = 0): boolean | null => {
      if (depth > 16) return null;
      const e = unwrap(expr);
      if (e.type === "Literal") {
        if (e.regex || e.bigint !== undefined) return null;
        return Boolean(e.value);
      }
      if (e.type === "TemplateLiteral" && e.expressions.length === 0) return Boolean(e.quasis[0]?.value.cooked ?? "");
      if (e.type === "Identifier") {
        if (!declared(e, ctx.fnOf.get(e)!)) {
          if (e.name === "undefined" || e.name === "NaN") return false;
          if (e.name === "Infinity") return true;
          return null;
        }
        const k = vars.keyOf(e);
        if (!k || !vars.fixed(k)) return null;
        if (paramTruth?.has(k)) return paramTruth.get(k)!;
        const d = declarationOf(e, ctx);
        if (d?.site.type === "VariableDeclarator" && d.site.id.type === "Identifier" && d.site.init && initializedBefore(d.site, e, ctx)) {
          return staticTruth(d.site.init, paramTruth, depth + 1);
        }
        return null;
      }
      if (e.type === "UnaryExpression") {
        if (e.operator === "!") {
          const inner = staticTruth(e.argument, paramTruth, depth + 1);
          return inner === null ? null : !inner;
        }
        if (e.operator === "void") {
          const v = e.argument;
          if (unwrap(v).type === "Literal" || unwrap(v).type === "Identifier") return false;
        }
        return null;
      }
      if (e.type === "LogicalExpression") {
        const lt = staticTruth(e.left, paramTruth, depth + 1);
        if (e.operator === "&&") {
          if (lt === false) return false;
          const rt = staticTruth(e.right, paramTruth, depth + 1);
          if (lt === true) return rt;
          return rt === false ? false : null;
        }
        if (e.operator === "||") {
          if (lt === true) return true;
          const rt = staticTruth(e.right, paramTruth, depth + 1);
          if (lt === false) return rt;
          return rt === true ? true : null;
        }
      }
      if (e.type === "ConditionalExpression") {
        const t = staticTruth(e.test, paramTruth, depth + 1);
        if (t === true) return staticTruth(e.consequent, paramTruth, depth + 1);
        if (t === false) return staticTruth(e.alternate, paramTruth, depth + 1);
        return null;
      }
      if (e.type === "BinaryExpression" && (e.operator === "===" || e.operator === "!==" || e.operator === "==" || e.operator === "!=")) {
        const primOf = (x: N): string | number | boolean | null | undefined | symbol => {
          const u = unwrap(x);
          if (u.type === "Literal" && !u.regex && u.bigint === undefined) return u.value as string | number | boolean | null;
          if (u.type === "Identifier" && !declared(u, ctx.fnOf.get(u)!) && u.name === "undefined") return undefined;
          return Symbol.for("unknown");
        };
        const lv = primOf(e.left);
        const rv = primOf(e.right);
        if (typeof lv === "symbol" || typeof rv === "symbol") return null;
        if (e.operator === "===") return lv === rv;
        if (e.operator === "!==") return lv !== rv;
        if (e.operator === "==") return lv == rv;
        return lv != rv;
      }
      return null;
    };
    const callParamTruth = (call: N, target: Fn, callerTruth?: Map<string, boolean>): Map<string, boolean> => {
      const map = new Map<string, boolean>();
      const fnNode = target.node;
      if (!fnNode || (call.arguments as N[]).some((a) => a.type === "SpreadElement")) return map;
      const params = (fnNode.params ?? []) as N[];
      for (let i = 0; i < params.length; i++) {
        const p = params[i]!;
        if (p.type !== "Identifier") continue;
        const k = vars.keyOf(p);
        if (!k || !vars.fixed(k)) continue;
        const arg = call.arguments[i] as N | undefined;
        const t = arg ? staticTruth(arg, callerTruth) : false;
        if (t !== null) map.set(k, t);
      }
      return map;
    };
    const alwaysExitsCache = new Map<N, boolean>();
    const mayExitCache = new Map<N, boolean>();
    const blockExitCache = new Map<N, { indexOf: Map<N, number>; firstAlwaysExit: number; firstMayExit: number }>();
    const alwaysExitsStmt = (stmt: N | null | undefined, paramTruth?: Map<string, boolean>, depth = 0): boolean => {
      if (!stmt || depth > 16) return false;
      const useCache = (!paramTruth || paramTruth.size === 0) && depth === 0;
      if (useCache && alwaysExitsCache.has(stmt)) return alwaysExitsCache.get(stmt)!;
      let res = false;
      if (stmt.type === "ReturnStatement" || stmt.type === "ThrowStatement") res = true;
      else if ((stmt.type === "BreakStatement" || stmt.type === "ContinueStatement") && !stmt.label) res = true;
      else if (stmt.type === "BlockStatement") res = (stmt.body as N[]).some((b) => alwaysExitsStmt(b, paramTruth, depth + 1));
      else if (stmt.type === "IfStatement") {
        const t = staticTruth(stmt.test, paramTruth);
        if (t === true) res = alwaysExitsStmt(stmt.consequent, paramTruth, depth + 1);
        else if (t === false) res = stmt.alternate ? alwaysExitsStmt(stmt.alternate, paramTruth, depth + 1) : false;
        else res = alwaysExitsStmt(stmt.consequent, paramTruth, depth + 1) && !!stmt.alternate && alwaysExitsStmt(stmt.alternate, paramTruth, depth + 1);
      } else if (stmt.type === "TryStatement") {
        res =
          alwaysExitsStmt(stmt.finalizer, paramTruth, depth + 1) ||
          (alwaysExitsStmt(stmt.block, paramTruth, depth + 1) && (!stmt.handler || alwaysExitsStmt(stmt.handler.body, paramTruth, depth + 1)));
      }
      if (useCache) alwaysExitsCache.set(stmt, res);
      return res;
    };
    const mayExitStmt = (stmt: N | null | undefined, paramTruth?: Map<string, boolean>, depth = 0): boolean => {
      if (!stmt || depth > 16) return false;
      const useCache = (!paramTruth || paramTruth.size === 0) && depth === 0;
      if (useCache && mayExitCache.has(stmt)) return mayExitCache.get(stmt)!;
      let res = false;
      if (["ReturnStatement", "ThrowStatement", "BreakStatement", "ContinueStatement"].includes(stmt.type)) res = true;
      else if (stmt.type === "BlockStatement") res = (stmt.body as N[]).some((b) => mayExitStmt(b, paramTruth, depth + 1));
      else if (stmt.type === "IfStatement") {
        const t = staticTruth(stmt.test, paramTruth);
        if (t === true) res = mayExitStmt(stmt.consequent, paramTruth, depth + 1);
        else if (t === false) res = stmt.alternate ? mayExitStmt(stmt.alternate, paramTruth, depth + 1) : false;
        else res = mayExitStmt(stmt.consequent, paramTruth, depth + 1) || (!!stmt.alternate && mayExitStmt(stmt.alternate, paramTruth, depth + 1));
      } else if (stmt.type === "TryStatement") {
        res =
          mayExitStmt(stmt.finalizer, paramTruth, depth + 1) ||
          mayExitStmt(stmt.block, paramTruth, depth + 1) ||
          (!!stmt.handler && mayExitStmt(stmt.handler.body, paramTruth, depth + 1));
      } else if (LOOPS.has(stmt.type)) res = mayExitStmt(stmt.body, paramTruth, depth + 1);
      else if (stmt.type === "SwitchStatement") res = (stmt.cases as N[]).some((c) => (c.consequent as N[]).some((b) => mayExitStmt(b, paramTruth, depth + 1)));
      if (useCache) mayExitCache.set(stmt, res);
      return res;
    };
    type ExecState = "always" | "maybe" | "never";
    const execState = (node: N, unit: Fn, paramTruth?: Map<string, boolean>, guardedWrite?: N): ExecState => {
      let state: ExecState = "always";
      const mergeExec = (next: ExecState) => {
        if (next === "never") state = "never";
        else if (next === "maybe" && state === "always") state = "maybe";
      };
      for (let cur: N | undefined = node, p = ctx.parent.get(cur); cur && cur !== unit.node && p; cur = p, p = ctx.parent.get(p)) {
        const enclosesWrite = Boolean(guardedWrite && within(guardedWrite, p));
        if (p.type === "IfStatement" || p.type === "ConditionalExpression") {
          const t = staticTruth(p.test, paramTruth);
          if (cur === p.consequent && t === false) return "never";
          if (cur === p.alternate && t === true) return "never";
          if (t === null && !enclosesWrite && (cur === p.consequent || cur === p.alternate)) mergeExec("maybe");
        } else if (p.type === "LogicalExpression" && p.right === cur) {
          const lt = staticTruth(p.left, paramTruth);
          if (p.operator === "&&" && lt === false) return "never";
          if (p.operator === "||" && lt === true) return "never";
          if (!enclosesWrite && ((p.operator === "&&" && lt !== true) || (p.operator === "||" && lt !== false) || p.operator === "??")) {
            mergeExec("maybe");
          }
        } else if (p.type === "WhileStatement" && p.body === cur) {
          if (staticTruth(p.test, paramTruth) === false) return "never";
          if (!enclosesWrite) mergeExec("maybe");
        } else if (p.type === "ForStatement" && (p.body === cur || p.update === cur)) {
          if (p.test && staticTruth(p.test, paramTruth) === false) return "never";
          if (!enclosesWrite) mergeExec("maybe");
        } else if ((p.type === "ForOfStatement" || p.type === "ForInStatement") && p.body === cur) {
          if (!enclosesWrite) mergeExec("maybe");
        } else if (p.type === "CatchClause" || p.type === "SwitchStatement") {
          if (!enclosesWrite) mergeExec("maybe");
        } else if (p.type === "BlockStatement" || p.type === "SwitchCase") {
          const blockStmts = (p.type === "BlockStatement" ? p.body : p.consequent) as N[];
          if (!paramTruth || paramTruth.size === 0) {
            let info = blockExitCache.get(p);
            if (!info) {
              const indexOf = new Map<N, number>();
              let firstAlwaysExit = blockStmts.length;
              let firstMayExit = blockStmts.length;
              for (let i = 0; i < blockStmts.length; i++) {
                const b = blockStmts[i]!;
                indexOf.set(b, i);
                if (firstAlwaysExit === blockStmts.length && alwaysExitsStmt(b)) firstAlwaysExit = i;
                if (firstMayExit === blockStmts.length && mayExitStmt(b)) firstMayExit = i;
              }
              info = { indexOf, firstAlwaysExit, firstMayExit };
              blockExitCache.set(p, info);
            }
            const idx = info.indexOf.get(cur) ?? -1;
            if (idx > 0) {
              if (info.firstAlwaysExit < idx) return "never";
              if (!enclosesWrite && info.firstMayExit < idx) mergeExec("maybe");
            }
          } else {
            const idx = blockStmts.indexOf(cur);
            if (idx > 0) {
              for (let i = 0; i < idx; i++) {
                const b = blockStmts[i]!;
                if (alwaysExitsStmt(b, paramTruth)) return "never";
                if (!enclosesWrite && mayExitStmt(b, paramTruth)) mergeExec("maybe");
              }
            }
          }
        }
      }
      return state;
    };
    return { directEdges, escapeRefs, clearIndexFor, callParamTruth, execState, isAwaited, settledAtReturn, sharesLoop, vars };
  })();
  for (const s of stmts) {
    if (s.sql === null) continue;
    const prepFn = unitName(s.fn);
    drafts.push({
      symbol: prepFn,
      at: s.call.start,
      fact: {
        kind: "d1.statement",
        binding: s.binding,
        sql: s.sql.slice(0, SQL_FACT_MAX),
        op: s.shape.op,
        table: s.shape.table,
        conditional: s.shape.conditional,
        checks_changes: s.checksChanges,
        returning: s.shape.returning,
        in_batch: s.inBatch,
        fn: prepFn,
        loc: locAt(ctx, s.call.start),
      },
    });
    const table = s.shape.table;
    if ((s.shape.op !== "insert" && s.shape.op !== "update") || table === null || !s.runs.length) continue;
    for (const [execUnit, runs] of runsByUnit(s.runs)) {
      const last = runs.at(-1)!.at;
      let read: UnitStmt | null = null;
      for (const r of reads.get(execUnit) ?? []) {
        const before = r.stmt.binding === s.binding && sqlLower(r.stmt.shape.table ?? "") === sqlLower(table) && r.runs[0]!.at < last;
        if (before && (read === null || r.runs[0]!.at > read.runs[0]!.at)) read = r;
      }
      if (!read) continue;
      // The runs after the check are the ones that race: a changes check names a winner only if each of them makes one.
      const after = read.runs[0]!.at;
      const checked = !s.executionUnseen && runs.every((x) => x.at < after || x.checked);
      const checkedRows = !s.executionUnseen && runs.every((x) => x.at < after || x.checkedRows);
      const keyed = [...predicateColumns(read.stmt.sql ?? "")];
      const readNode = read.runs[0]!.node;
      const writeNode = runs.at(-1)!.node;
      const overwrites = s.shape.onConflict && !s.shape.ignoresDuplicate;
      const conditional = s.shape.conditional || s.shape.ignoresDuplicate;
      const rawMitigations: D1Mitigation[] = [];
      if (!overwrites) {
        if (s.shape.conditional) rawMitigations.push("conditional_where");
        if (conditional && checked) rawMitigations.push("checks_changes");
        // A returned row names the winner only to code that actually reads returned rows.
        if (conditional && s.shape.returning && checkedRows) rawMitigations.push("returning");
        if (s.shape.ignoresDuplicate && checked) rawMitigations.push("on_conflict");
      }
      const {
        same: rawSame,
        nonNull: rawNonNull,
        fixedNonNull: rawFixedNonNull,
        knownNull: rawKnownNull,
        rowidSameNonNull: rawRowidSameNonNull,
        posValueCount: rawPosValueCount,
        posFixedNonNull: rawPosFixedNonNull,
        posSameNonNull: rawPosSameNonNull,
        posKnownNull: rawPosKnownNull,
      } =
        s.shape.op === "insert" && !read.stmt.executionUnseen && !s.executionUnseen
          ? sameValues(read.stmt, read.runs, s, runs, after, last)
          : { same: [], nonNull: [], fixedNonNull: [], knownNull: [], rowidSameNonNull: [], posValueCount: undefined, posFixedNonNull: [], posSameNonNull: [], posKnownNull: [] };
      type ClearVerdict = "none" | "unknown" | "overlaps";
      type ClearState = {
        verdict: ClearVerdict;
        updateTrigger: boolean;
        deleteTrigger: boolean;
        insertTrigger: boolean;
        otherDeletes: Set<string>;
        otherUpdates: Set<string>;
        otherInserts: Set<string>;
        updatedOverlapCols: Set<string>;
        updatedUnknownCols: Set<string>;
        updatedAllUnknown: boolean;
      };
      type ClearClassify = {
        kind: "disjoint" | "noop_update" | "noop_insert" | "unknown" | "overlaps";
        updatedCols?: string[];
        allUnknown?: boolean;
        matchStrength?: "overlaps" | "unknown";
      };
      const CLEAR_RANK: Record<ClearVerdict, number> = { none: 0, unknown: 1, overlaps: 2 };
      const emptyClear = (): ClearState => ({
        verdict: "none",
        updateTrigger: false,
        deleteTrigger: false,
        insertTrigger: false,
        otherDeletes: new Set(),
        otherUpdates: new Set(),
        otherInserts: new Set(),
        updatedOverlapCols: new Set(),
        updatedUnknownCols: new Set(),
        updatedAllUnknown: false,
      });
      const hasClearEffect = (st: ClearState): boolean =>
        st.verdict !== "none" ||
        st.updateTrigger ||
        st.deleteTrigger ||
        st.insertTrigger ||
        st.otherDeletes.size > 0 ||
        st.otherUpdates.size > 0 ||
        st.otherInserts.size > 0 ||
        st.updatedOverlapCols.size > 0 ||
        st.updatedUnknownCols.size > 0 ||
        st.updatedAllUnknown;
      const mergeClear = (acc: ClearState, step: ClearState, nextVerdict: ClearVerdict = step.verdict, downgrade = false): ClearState => ({
        verdict: CLEAR_RANK[acc.verdict] >= CLEAR_RANK[nextVerdict] ? acc.verdict : nextVerdict,
        updateTrigger: acc.updateTrigger || step.updateTrigger,
        deleteTrigger: acc.deleteTrigger || step.deleteTrigger,
        insertTrigger: acc.insertTrigger || step.insertTrigger,
        otherDeletes: new Set([...acc.otherDeletes, ...step.otherDeletes]),
        otherUpdates: new Set([...acc.otherUpdates, ...step.otherUpdates]),
        otherInserts: new Set([...acc.otherInserts, ...step.otherInserts]),
        updatedOverlapCols: downgrade
          ? new Set(acc.updatedOverlapCols)
          : new Set([...acc.updatedOverlapCols, ...step.updatedOverlapCols]),
        updatedUnknownCols: downgrade
          ? new Set([...acc.updatedUnknownCols, ...step.updatedOverlapCols, ...step.updatedUnknownCols])
          : new Set([...acc.updatedUnknownCols, ...step.updatedUnknownCols]),
        updatedAllUnknown: acc.updatedAllUnknown || step.updatedAllUnknown,
      });
      const stateOfKind = (t: D1Stmt, res: ClearClassify, exec: "always" | "maybe"): ClearState => {
        if (res.kind === "disjoint") return { ...emptyClear(), updateTrigger: t.shape.op === "update", deleteTrigger: t.shape.op === "delete" };
        if (res.kind === "noop_insert") return { ...emptyClear(), insertTrigger: true };
        if (res.kind === "noop_update") {
          const cols = res.updatedCols ?? [];
          const overlaps = exec === "always" && res.matchStrength === "overlaps";
          return {
            ...emptyClear(),
            updateTrigger: t.shape.op === "update",
            updatedOverlapCols: overlaps ? new Set(cols) : new Set(),
            updatedUnknownCols: overlaps ? new Set() : new Set(cols),
            updatedAllUnknown: Boolean(res.allUnknown),
          };
        }
        const effKind = exec === "maybe" && res.kind === "overlaps" ? "unknown" : res.kind;
        return {
          ...emptyClear(),
          verdict: effKind,
          updateTrigger: t.shape.op === "update" || t.shape.upserts,
          deleteTrigger: t.shape.op === "delete" || t.shape.replaces,
          insertTrigger: t.shape.op === "insert",
        };
      };
      const stateOfOther = (t: D1Stmt): ClearState => {
        const tbl = sqlLower(t.shape.table!);
        const orReplace = t.shape.op === "update" && updateAssignments(t.sql ?? "").orReplace;
        return {
          ...emptyClear(),
          otherDeletes: t.shape.op === "delete" || orReplace || t.shape.replaces ? new Set([tbl]) : new Set(),
          otherUpdates: t.shape.op === "update" || t.shape.upserts ? new Set([tbl]) : new Set(),
          otherInserts: t.shape.op === "insert" ? new Set([tbl]) : new Set(),
        };
      };
      const clearState: ClearState = (() => {
        if (s.shape.op !== "insert" || !helperGraph) return emptyClear();
        const sameTable = (t: D1Stmt) => t.shape.table !== null && sqlLower(t.shape.table) === sqlLower(table);
        const { directEdges, escapeRefs, clearIndexFor, callParamTruth, execState, isAwaited, settledAtReturn, sharesLoop, vars } = helperGraph;
        const { matchingClears, directClearsByUnit, unseenClearsByUnit, canReachClear } = clearIndexFor(s.binding);
        if (matchingClears.length === 0) return emptyClear();
        const resolvePins = (sql: string, stmtRuns: D1Run[], entries: Iterable<[string, string]>): Map<string, string> => {
          const pins = new Map<string, string>();
          if (stmtRuns.length === 0) return pins;
          const expected = paramCount(sql);
          const argsList = stmtRuns.map((r) => (r.args?.length === expected ? r.args : null));
          for (const [col, token] of entries) {
            const first = resolveToken(token, argsList[0] ?? null);
            if (first.value !== null && argsList.every((args) => resolveToken(token, args).value === first.value)) {
              pins.set(col, first.value);
            }
          }
          return pins;
        };
        const insertPins = !s.executionUnseen
          ? resolvePins(s.sql, runs.filter((r) => r.at > after), insertedValues(s.sql))
          : new Map<string, string>();
        const resolveWithParams = (token: string, args: BindArg[] | null, paramMap?: Map<string, BindArg>): string | null => {
          const v = resolveToken(token, args).value;
          if (v === null) return null;
          return paramMap?.get(v)?.value ?? v;
        };
        const classifyClearRun = (t: D1Stmt, x: D1Run, paramMap?: Map<string, BindArg>): ClearClassify => {
          if (t.shape.op === "insert") {
            return t.shape.replaces || t.shape.upserts ? { kind: "unknown" } : { kind: "noop_insert" };
          }
          const runArgs = x.args?.length === paramCount(t.sql ?? "") ? x.args : null;
          const wc = whereConjuncts(t.sql ?? "");
          const ua = t.shape.op === "update" ? updateAssignments(t.sql ?? "") : null;
          const targetSet = ua ? new Set(ua.targetNames) : null;
          const isTargetConjunct = (q: { qualifier: string | null }): boolean => {
            if (!ua) return true;
            if (ua.hasFrom) return q.qualifier !== null && targetSet!.has(q.qualifier);
            return q.qualifier === null || targetSet!.has(q.qualifier);
          };
          if (wc.hasWhere && !ua?.orReplace) {
            for (const c of wc.qualified) {
              if (!isTargetConjunct(c)) continue;
              const vClear = resolveWithParams(c.token, runArgs, paramMap);
              const vRow = insertPins.get(c.column);
              if (vClear !== null && vRow !== undefined && valuesDisjoint(vClear, vRow)) return { kind: "disjoint" };
            }
          }
          const overlapsWhere =
            !wc.hasWhere ||
            ((!ua || !ua.hasFrom) &&
              wc.allPinned &&
              wc.qualified.length > 0 &&
              wc.qualified.every(isTargetConjunct) &&
              wc.qualified.every((c) => {
                const vClear = resolveWithParams(c.token, runArgs, paramMap);
                const vRow = insertPins.get(c.column);
                return vClear !== null && vRow !== undefined && vClear === vRow;
              }));
          const touchesRowidAlias =
            ua ? ua.assignments.some((a) => !a.selfAssign && ROWID_ALIASES.has(a.column)) || keyed.some((k) => ROWID_ALIASES.has(k)) : false;
          if (ua && !ua.orReplace && !touchesRowidAlias) {
            const mutated = ua.assignments.filter((a) => {
              if (a.selfAssign) return false;
              if (a.pinnedValue !== null) {
                const vNew = resolveWithParams(a.pinnedValue, runArgs, paramMap);
                const vRow = insertPins.get(a.column);
                if (vNew !== null && vRow !== undefined && vNew === vRow) return false;
              }
              return true;
            });
            if (!mutated.some((a) => keyed.includes(a.column))) {
              return {
                kind: "noop_update",
                updatedCols: [...new Set(mutated.map((a) => a.column))],
                allUnknown: ua.assignments.length === 0,
                matchStrength: overlapsWhere ? "overlaps" : "unknown",
              };
            }
          }
          return { kind: overlapsWhere ? "overlaps" : "unknown" };
        };
        const callParamMap = (call: N, target: Fn, callerParams?: Map<string, BindArg>): Map<string, BindArg> => {
          const map = new Map<string, BindArg>();
          const fnNode = target.node;
          if (!fnNode || (call.arguments as N[]).some((a) => a.type === "SpreadElement")) return map;
          const params = (fnNode.params ?? []) as N[];
          for (let i = 0; i < params.length; i++) {
            const p = params[i]!;
            const arg = call.arguments[i] as N | undefined;
            if (p.type !== "Identifier" || !arg) continue;
            const k = vars.keyOf(p);
            if (!k || !vars.fixed(k)) continue;
            const val = vars.valueOf(arg, call);
            const resolved = val.value !== null && callerParams?.has(val.value) ? callerParams.get(val.value)! : val;
            map.set(JSON.stringify([k]), resolved);
          }
          return map;
        };
        const unseenOutcome = (t: D1Stmt): ClearState => {
          if (!sameTable(t)) return stateOfOther(t);
          if (t.shape.op === "insert") {
            return t.shape.replaces || t.shape.upserts
              ? { ...emptyClear(), verdict: "unknown", deleteTrigger: t.shape.replaces, updateTrigger: t.shape.upserts, insertTrigger: true }
              : { ...emptyClear(), insertTrigger: true };
          }
          if (t.shape.op !== "update") return { ...emptyClear(), verdict: "unknown", deleteTrigger: t.shape.op === "delete" };
          const ua = updateAssignments(t.sql ?? "");
          const touchesRowidAlias =
            ua.assignments.some((a) => !a.selfAssign && ROWID_ALIASES.has(a.column)) || keyed.some((k) => ROWID_ALIASES.has(k));
          if (!ua.orReplace && !touchesRowidAlias && !ua.assignments.some((a) => !a.selfAssign && keyed.includes(a.column))) {
            return {
              ...emptyClear(),
              updateTrigger: true,
              updatedUnknownCols: new Set(ua.assignments.filter((a) => !a.selfAssign).map((a) => a.column)),
              updatedAllUnknown: ua.assignments.length === 0,
            };
          }
          return { ...emptyClear(), verdict: "unknown", updateTrigger: true };
        };
        const plainInsertAlreadyTracked = (t: D1Stmt, cur: ClearState): boolean =>
          t.shape.op === "insert" &&
          !t.shape.replaces &&
          !t.shape.upserts &&
          (sameTable(t) ? cur.insertTrigger : t.shape.table !== null && cur.otherInserts.has(sqlLower(t.shape.table)));
        let state: ClearState = emptyClear();
        for (const { t, x } of directClearsByUnit.get(execUnit) ?? []) {
          if (t === s || plainInsertAlreadyTracked(t, state)) continue;
          const inWindow = x.at > after && x.at < last && ctx.fnOf.get(x.node) === execUnit;
          const otherIntervene =
            !inWindow &&
            (sharesLoop(execUnit, x.node, readNode, writeNode) || (x.at < last && (ctx.fnOf.get(x.node) !== execUnit || !isAwaited(x.node))));
          if (!inWindow && !otherIntervene) continue;
          const exec = execState(x.node, execUnit, undefined, writeNode);
          if (exec === "never") continue;
          const st = sameTable(t) ? stateOfKind(t, classifyClearRun(t, x), exec) : stateOfOther(t);
          if (inWindow) state = mergeClear(state, st);
          else state = mergeClear(state, st, st.verdict === "overlaps" ? "unknown" : st.verdict, true);
        }
        for (const { t, r } of unseenClearsByUnit.get(execUnit) ?? []) {
          if (t === s || plainInsertAlreadyTracked(t, state)) continue;
          if ((r.node.start < last || sharesLoop(execUnit, r.node, readNode, writeNode)) && execState(r.node, execUnit, undefined, writeNode) !== "never") {
            state = mergeClear(state, unseenOutcome(t));
          }
        }
        let steps = 0;
        const inspectUnit = (
          unit: Fn,
          paramMap: Map<string, BindArg> | undefined,
          paramTruth: Map<string, boolean> | undefined,
          visiting: Set<Fn>,
          depth: number,
        ): ClearState & { settled: boolean } => {
          if (!canReachClear.has(unit)) return { ...emptyClear(), settled: true };
          if (++steps > 256 || depth > 16 || visiting.has(unit)) return { ...emptyClear(), verdict: "unknown", settled: false };
          visiting.add(unit);
          let out: ClearState = emptyClear();
          let settled = true;
          for (const { t, x } of directClearsByUnit.get(unit) ?? []) {
            if (t === s) continue;
            const exec = execState(x.node, unit, paramTruth);
            if (exec === "never") continue;
            const st = sameTable(t) ? stateOfKind(t, classifyClearRun(t, x, paramMap), exec) : stateOfOther(t);
            out = mergeClear(out, st);
            if (ctx.fnOf.get(x.node) !== unit || !settledAtReturn(x.node) || exec !== "always") settled = false;
          }
          for (const { t, r } of unseenClearsByUnit.get(unit) ?? []) {
            if (t === s) continue;
            if (execState(r.node, unit, paramTruth) !== "never") {
              out = mergeClear(out, unseenOutcome(t));
              settled = false;
            }
          }
          for (const e of directEdges.get(unit) ?? []) {
            if (!canReachClear.has(e.target)) continue;
            const exec = execState(e.call, unit, paramTruth);
            if (exec === "never") continue;
            const argNode = e.argCall ?? e.call;
            const child = inspectUnit(e.target, callParamMap(argNode, e.target, paramMap), callParamTruth(argNode, e.target, paramTruth), visiting, depth + 1);
            if (!hasClearEffect(child)) continue;
            const exact = e.directInUnit && exec === "always" && !e.partialAdvance;
            out = mergeClear(out, child, exact ? child.verdict : child.verdict === "none" ? "none" : "unknown", !exact);
            if (!e.directInUnit || exec !== "always" || !e.settledAtReturn || !child.settled) settled = false;
          }
          for (const r of escapeRefs.get(unit) ?? []) {
            if (!canReachClear.has(r.target) || execState(r.node, unit, paramTruth) === "never") continue;
            const esc = inspectUnit(r.target, undefined, undefined, visiting, depth + 1);
            if (hasClearEffect(esc)) {
              out = mergeClear(out, esc, esc.verdict === "none" ? "none" : "unknown", true);
              settled = false;
            }
          }
          visiting.delete(unit);
          return { ...out, settled };
        };
        for (const e of directEdges.get(execUnit) ?? []) {
          if (!canReachClear.has(e.target)) continue;
          const exec = execState(e.call, execUnit, undefined, writeNode);
          if (exec === "never") continue;
          const argNode = e.argCall ?? e.call;
          const res = inspectUnit(e.target, callParamMap(argNode, e.target), callParamTruth(argNode, e.target), new Set([execUnit]), 0);
          if (!hasClearEffect(res)) continue;
          if (e.call.start > after && e.call.start < last) {
            const exact = e.directInUnit && exec === "always" && !e.partialAdvance;
            state = mergeClear(state, res, exact ? res.verdict : res.verdict === "none" ? "none" : "unknown", !exact);
          } else if (sharesLoop(execUnit, e.call, readNode, writeNode) || (e.call.start < last && (!e.directInUnit || exec !== "always" || !e.settledBeforeNext || !res.settled))) {
            state = mergeClear(state, res, res.verdict === "none" ? "none" : "unknown", true);
          }
        }
        for (const r of escapeRefs.get(execUnit) ?? []) {
          if (!canReachClear.has(r.target) || execState(r.node, execUnit, undefined, writeNode) === "never") continue;
          if (r.node.start < last || sharesLoop(execUnit, r.node, readNode, writeNode)) {
            const esc = inspectUnit(r.target, undefined, undefined, new Set([execUnit]), 0);
            if (hasClearEffect(esc)) {
              state = mergeClear(state, esc, esc.verdict === "none" ? "none" : "unknown", true);
            }
          }
        }
        return state;
      })();
      const mitigations = clearState.verdict === "none" ? rawMitigations : [];
      const clearUnknown = !overwrites && clearState.verdict === "unknown" && (rawMitigations.length > 0 || rawSame.length > 0);
      const hasUpdateTrig = !overwrites && clearState.verdict === "none" && clearState.updateTrigger && (rawMitigations.length > 0 || rawSame.length > 0);
      const hasDeleteTrig = !overwrites && clearState.verdict === "none" && clearState.deleteTrigger && (rawMitigations.length > 0 || rawSame.length > 0);
      const hasInsertTrig = !overwrites && clearState.verdict === "none" && clearState.insertTrigger && (rawMitigations.length > 0 || rawSame.length > 0);
      const otherDeletes = !overwrites && clearState.verdict === "none" && (rawMitigations.length > 0 || rawSame.length > 0) ? [...clearState.otherDeletes].sort() : [];
      const otherUpdates = !overwrites && clearState.verdict === "none" && (rawMitigations.length > 0 || rawSame.length > 0) ? [...clearState.otherUpdates].sort() : [];
      const otherInserts = !overwrites && clearState.verdict === "none" && (rawMitigations.length > 0 || rawSame.length > 0) ? [...clearState.otherInserts].sort() : [];
      const updatedOverlap =
        !overwrites && clearState.verdict === "none" && (rawMitigations.length > 0 || rawSame.length > 0)
          ? [...clearState.updatedOverlapCols].sort()
          : [];
      const updatedUnknown =
        !overwrites && clearState.verdict === "none" && (rawMitigations.length > 0 || rawSame.length > 0)
          ? [...clearState.updatedUnknownCols].filter((c) => !clearState.updatedOverlapCols.has(c)).sort()
          : [];
      const updatedAllUnknown =
        !overwrites && clearState.verdict === "none" && clearState.updatedAllUnknown && (rawMitigations.length > 0 || rawSame.length > 0);
      const same = clearState.verdict === "none" || (clearUnknown && rawMitigations.length === 0) ? rawSame : [];
      const nonNull = clearState.verdict === "none" || (clearUnknown && rawMitigations.length === 0) ? rawNonNull : [];
      const fixedNonNull = clearState.verdict === "none" ? rawFixedNonNull : [];
      const knownNull = clearState.verdict === "none" ? rawKnownNull : [];
      const rowidSameNonNull = clearState.verdict === "none" ? rawRowidSameNonNull : [];
      const posValueCount = clearState.verdict === "none" ? rawPosValueCount : undefined;
      const posFixedNonNull = clearState.verdict === "none" ? rawPosFixedNonNull : [];
      const posSameNonNull = clearState.verdict === "none" ? rawPosSameNonNull : [];
      const posKnownNull = clearState.verdict === "none" ? rawPosKnownNull : [];
      const execFn = unitName(execUnit);
      drafts.push({
        symbol: execFn,
        at: execUnit === unitOf(s.fn) ? s.call.start : runs[0]!.at,
        fact: {
          kind: "d1.check-then-act",
          binding: s.binding,
          table,
          fn: execFn,
          select_loc: locAt(ctx, read.stmt.call.start),
          write_loc: locAt(ctx, s.call.start),
          mitigations,
          ...(clearUnknown ? { intervening_clear_unknown: true as const } : {}),
          ...(hasUpdateTrig ? { intervening_update_trigger: true as const } : {}),
          ...(hasDeleteTrig ? { intervening_delete_trigger: true as const } : {}),
          ...(hasInsertTrig ? { intervening_insert_trigger: true as const } : {}),
          ...(otherDeletes.length > 0 ? { intervening_other_deletes: otherDeletes } : {}),
          ...(otherUpdates.length > 0 ? { intervening_other_updates: otherUpdates } : {}),
          ...(otherInserts.length > 0 ? { intervening_other_inserts: otherInserts } : {}),
          ...(updatedOverlap.length > 0 ? { intervening_updated_overlap: updatedOverlap } : {}),
          ...(updatedUnknown.length > 0 ? { intervening_updated_unknown: updatedUnknown } : {}),
          ...(updatedAllUnknown ? { intervening_updated_all_unknown: true as const } : {}),
          ...(same.length > 0 ? { same_value_columns: same } : {}),
          ...(nonNull.length > 0 ? { non_null_columns: nonNull } : {}),
          ...(fixedNonNull.length > 0 ? { inserted_fixed_non_null: fixedNonNull } : {}),
          ...(knownNull.length > 0 ? { inserted_known_null: knownNull } : {}),
          ...(rowidSameNonNull.length > 0 ? { rowid_same_non_null: rowidSameNonNull } : {}),
          ...(posValueCount !== undefined ? { pos_value_count: posValueCount } : {}),
          ...(posFixedNonNull.length > 0 ? { pos_fixed_non_null: posFixedNonNull } : {}),
          ...(posSameNonNull.length > 0 ? { pos_same_non_null: posSameNonNull } : {}),
          ...(posKnownNull.length > 0 ? { pos_known_null: posKnownNull } : {}),
        },
      });
    }
  }
  return drafts;
}

const NUMERIC_STR = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function valuesDisjoint(a: string, b: string): boolean {
  const isNum = (s: string) => s.startsWith("=I:") || s.startsWith("=R:");
  if (isNum(a) && isNum(b)) return Number(a.slice(3)) !== Number(b.slice(3));
  if (a.startsWith('="') && b.startsWith('="')) {
    const sa = JSON.parse(a.slice(1)) as string;
    const sb = JSON.parse(b.slice(1)) as string;
    // SQLite's COLLATE NOCASE stops comparison at the first embedded NUL byte, so strings differing only after `\0` can collide.
    if (sa.includes("\0") || sb.includes("\0")) return false;
    return !NUMERIC_STR.test(sa.trim()) && !NUMERIC_STR.test(sb.trim()) && sa.trim().toLowerCase() !== sb.trim().toLowerCase();
  }
  return false;
}

function resolveToken(token: string, args: BindArg[] | null): BindArg {
  if (token.startsWith("?")) return args?.[Number(token.slice(1)) - 1] ?? { value: null, nonNull: false };
  const isReal = /[.eE]/.test(token);
  return { value: canonicalNumber(Number(token), isReal ? "real" : "int") ?? token, nonNull: true };
}

/**
 * The columns every applicable check and INSERT pins to the same value (see
 * Variables.valueOf), sorted, along with the subset proven non-null on the JS/SQL side.
 */
const VALUE_TOKEN = /^(?:\?\d+|-?\d+(?:\.\d+)?)$/;

function sameValues(
  check: D1Stmt,
  checkRuns: D1Run[],
  write: D1Stmt,
  writeRuns: D1Run[],
  after: number,
  last: number,
): {
  same: string[];
  nonNull: string[];
  fixedNonNull: string[];
  knownNull: string[];
  rowidSameNonNull: string[];
  posValueCount?: number;
  posFixedNonNull: number[];
  posSameNonNull: string[];
  posKnownNull: number[];
} {
  const argsOf = (s: D1Stmt, r: D1Run) => (r.args?.length === paramCount(s.sql ?? "") ? r.args : null);
  const tests = checkRuns.filter((r) => r.at < last).map((r) => argsOf(check, r));
  const writes = writeRuns.filter((r) => r.at > after).map((r) => argsOf(write, r));
  const given = singleRowInsertValues(write.sql ?? "");
  const rawSqlGiven = singleRowInsertRawValues(write.sql ?? "");
  const rawGiven = singleRowInsertValues(write.sql ?? "");
  const checkPins = pinnedValues(check.sql ?? "");
  const same: string[] = [];
  const nonNull: string[] = [];
  const fixedNonNull: string[] = [];
  const knownNull: string[] = [];
  const rowidSameNonNull: string[] = [];
  const posVals = singleRowColumnlessInsertValues(write.sql ?? "");
  const posValueCount = posVals?.length;
  const posFixedNonNull: number[] = [];
  const posSameNonNull: string[] = [];
  const posKnownNull: number[] = [];
  const isKnownNullToken = (token: string) =>
    /^NULL$/i.test(token) || (token.startsWith("?") && writes.length > 0 && writes.every((args) => resolveToken(token, args).isNull === true));
  for (const [column, token] of rawSqlGiven) {
    if (isKnownNullToken(token)) knownNull.push(column);
  }
  for (const [column, token] of checkPins) {
    const first = resolveToken(token, tests[0] ?? null);
    const set = given.get(column);
    if (
      tests.length > 0 &&
      first.value !== null &&
      set !== undefined &&
      tests.every((args) => resolveToken(token, args).value === first.value) &&
      writes.length > 0 &&
      writes.every((args) => resolveToken(set, args).value === first.value)
    ) {
      same.push(column);
      if (writes.every((args) => resolveToken(set, args).nonNull)) nonNull.push(column);
    }
  }
  for (const [column, token] of rawGiven) {
    if (writes.length === 0) continue;
    const first = resolveToken(token, writes[0] ?? null);
    if (
      first.nonNull &&
      first.value !== null &&
      first.value.startsWith("=I:") &&
      writes.every((args) => {
        const v = resolveToken(token, args);
        return v.nonNull && v.value === first.value;
      })
    ) {
      fixedNonNull.push(column);
    }
  }
  for (const [checkCol, checkToken] of checkPins) {
    for (const [writeCol, writeToken] of rawGiven) {
      if (checkCol !== writeCol && !ROWID_ALIASES.has(checkCol) && !ROWID_ALIASES.has(writeCol)) continue;
      if (tests.length === 0 || writes.length === 0) continue;
      const first = resolveToken(checkToken, tests[0] ?? null);
      if (
        first.value !== null &&
        tests.every((args) => resolveToken(checkToken, args).value === first.value) &&
        writes.every((args) => {
          const v = resolveToken(writeToken, args);
          return v.nonNull && v.value === first.value;
        })
      ) {
        rowidSameNonNull.push(`${checkCol}=${writeCol}`);
      }
    }
  }
  if (posVals) {
    for (const [i, token] of posVals.entries()) {
      if (isKnownNullToken(token)) {
        posKnownNull.push(i);
        continue;
      }
      if (!VALUE_TOKEN.test(token) || writes.length === 0) continue;
      const firstWrite = resolveToken(token, writes[0] ?? null);
      if (
        firstWrite.nonNull &&
        firstWrite.value !== null &&
        firstWrite.value.startsWith("=I:") &&
        writes.every((args) => {
          const v = resolveToken(token, args);
          return v.nonNull && v.value === firstWrite.value;
        })
      ) {
        posFixedNonNull.push(i);
      }
      if (tests.length === 0) continue;
      for (const [checkCol, checkToken] of checkPins) {
        const firstCheck = resolveToken(checkToken, tests[0] ?? null);
        if (
          firstCheck.value !== null &&
          tests.every((args) => resolveToken(checkToken, args).value === firstCheck.value) &&
          writes.every((args) => {
            const v = resolveToken(token, args);
            return v.nonNull && v.value === firstCheck.value;
          })
        ) {
          posSameNonNull.push(`${checkCol}=${i}`);
        }
      }
    }
  }
  return {
    same: same.sort(),
    nonNull: nonNull.sort(),
    fixedNonNull: fixedNonNull.sort(),
    knownNull: knownNull.sort(),
    rowidSameNonNull: rowidSameNonNull.sort(),
    ...(posValueCount !== undefined ? { posValueCount } : {}),
    posFixedNonNull,
    posSameNonNull: posSameNonNull.sort(),
    posKnownNull,
  };
}
