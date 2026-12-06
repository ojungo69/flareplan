import type { D1Mitigation } from "../../../core/schema/code.ts";
import {
  type BindingCall,
  bindingCall,
  type Ctx,
  declaredIn,
  type Draft,
  type Fn,
  isFunction,
  keyName,
  literalString,
  locAt,
  memberName,
  type N,
  type NotExamined,
  nodesWithin,
  outerOf,
  spot,
  unitName,
  unitOf,
  unwrap,
} from "../ast.ts";
import { classifySql, insertedValues, paramCount, pinnedValues, SQL_FACT_MAX, type SqlShape } from "../sql.ts";

const EXEC = new Set(["run", "all", "first", "raw"]);
// D1 methods that run no SQL of their own here (batch runs prepared statements, seen where they are prepared).
// Any other, `exec` first, runs SQL this scanner does not classify or returns a handle it does not follow.
const NO_SQL = new Set(["prepare", "batch", "withSession", "getBookmark"]);

export interface D1Stmt extends BindingCall {
  /** Null when the SQL is not a literal (reported as not examined): it still runs, and may write. */
  sql: string | null;
  shape: SqlShape;
  checksChanges: boolean;
  inBatch: boolean;
  /**
   * The calls that run it, in the order they run: `.run()`, `.first()`, `.all()`, `.raw()`, and batch() calls holding
   * it. `at` orders them: the call's position, or for a batch the item's place in the list, since batch() runs its
   * statements in the order it lists them. `args` names the value of each `.bind()` argument of the run (see
   * Variables.valueOf), null where it is not known; `args` itself is null after a spread.
   */
  runs: { node: N; at: number; checked: boolean; args: (string | null)[] | null }[];
}

/** Where a statement runs; one whose runs are not seen (handed to other code) runs where it is prepared. */
const runsOf = (s: D1Stmt): D1Stmt["runs"] => (s.runs.length > 0 ? s.runs : [{ node: s.call, at: s.call.start, checked: false, args: null }]);

/** The variables an assignment target or a declaration pattern names: `x`, the root of `x.y[z]`, each one in a pattern. */
function rootsOf(t: N | null | undefined): N[] {
  const e = t ? unwrap(t) : null;
  if (e?.type === "Identifier") return [e];
  if (e?.type === "MemberExpression") return rootsOf(e.object);
  if (e?.type === "AssignmentPattern") return rootsOf(e.left);
  if (e?.type === "RestElement") return rootsOf(e.argument);
  if (e?.type === "ArrayPattern") return e.elements.flatMap(rootsOf);
  if (e?.type === "ObjectPattern") return e.properties.flatMap((q: N) => rootsOf(q.type === "RestElement" ? q.argument : q.value));
  return [];
}

interface Variables {
  /** The variable a name means where it stands, as `<scope node index>\0<name>`; null when the file does not declare it. */
  keyOf(id: N): string | null;
  /** What a `.bind()` argument holds, the same string wherever it holds the same value; null when not known. */
  valueOf(arg: N): string | null;
}

const LOOPS = new Set(["ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement"]);

/** The file's variables, read once: where each name is declared, and which variables are ever set again. */
function variables(ctx: Ctx): Variables {
  const program = ctx.nodes[0]!;
  const declared = new Map<N, Set<string>>();
  // Declared again in one scope (a `var` over a parameter or another `var`), or a `var` in a loop: set again.
  const redeclared = new Set<string>();
  const declare = (scope: N, ids: N[], again = false) => {
    const names = declared.get(scope) ?? declared.set(scope, new Set()).get(scope)!;
    for (const id of ids) {
      if (again || names.has(id.name)) redeclared.add(`${ctx.index.get(scope)}\0${id.name}`);
      names.add(id.name);
    }
  };
  const targets: N[] = [];
  for (const n of ctx.nodes) {
    if (n.type === "VariableDeclarator") {
      const decl = ctx.parent.get(n)!;
      const scope = declaredIn(decl, ctx);
      // Declared once, a `var` in a loop is set on every pass.
      let looped = false;
      for (let p = ctx.parent.get(decl); decl.kind === "var" && p && p !== scope; p = ctx.parent.get(p)) looped ||= LOOPS.has(p.type);
      declare(scope, rootsOf(n.id), looped);
    } else if (n.type === "CatchClause") declare(n, rootsOf(n.param));
    else if (/^Import(?:Default|Namespace)?Specifier$/.test(n.type)) declare(program, [n.local]);
    else if (n.type === "ClassDeclaration" && n.id) declare(declaredIn(n, ctx), [n.id]);
    else if (n.type === "AssignmentExpression") targets.push(n.left);
    else if (n.type === "UpdateExpression") targets.push(n.argument);
    else if ((n.type === "ForInStatement" || n.type === "ForOfStatement") && n.left.type !== "VariableDeclaration") targets.push(n.left);
    if (isFunction(n)) {
      declare(n, n.params.flatMap(rootsOf));
      if (n.id) declare(n.type === "FunctionDeclaration" ? declaredIn(n, ctx) : n, [n.id]);
    }
  }
  const keyOf = (id: N): string | null => {
    for (let p = ctx.parent.get(id); p; p = ctx.parent.get(p)) if (declared.get(p)?.has(id.name)) return `${ctx.index.get(p)}\0${id.name}`;
    return null;
  };
  // Set anywhere in the file (`x = …`, `x.y = …`, `x++`, `for (x of …)`): it may hold another value at each read.
  const changing = new Set([...targets.flatMap(rootsOf).flatMap((r) => keyOf(r) ?? []), ...redeclared]);
  return {
    keyOf,
    // shortcut: a member is taken as fixed unless the file assigns to its variable; a method call that mutates it
    // (Object.assign) is not seen. Track calls on the variable if that hides a changed key.
    valueOf(arg) {
      const a = unwrap(arg);
      if (a.type === "Literal" && ["string", "number", "boolean"].includes(typeof a.value)) return `=${JSON.stringify(a.value)}`;
      let e = a;
      const path: string[] = [];
      while (e.type === "MemberExpression" && !e.computed) {
        path.unshift(memberName(e)!);
        e = unwrap(e.object);
      }
      const key = e.type === "Identifier" ? keyOf(e) : null;
      return key === null || changing.has(key) ? null : [key, ...path].join(".");
    },
  };
}

const COMPARISONS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">="]);

/** Whether the value at `n` decides something: a test, a comparison, `&&` or `||`, or what a function returns. */
function decides(n: N, ctx: Ctx): boolean {
  let cur = n;
  for (let p = ctx.parent.get(cur); p; cur = p, p = ctx.parent.get(p)) {
    // The value passes on through these, negated or not.
    const passes = p.type === "AwaitExpression" || unwrap(p) !== p || (p.type === "UnaryExpression" && p.operator === "!") || (p.type === "LogicalExpression" && p.operator === "??");
    if (passes || (p.type === "ConditionalExpression" && p.test !== cur)) continue;
    if (p.type === "LogicalExpression" || p.type === "ReturnStatement") return true;
    if (p.type === "BinaryExpression") return COMPARISONS.has(p.operator);
    if (["IfStatement", "ConditionalExpression", "WhileStatement", "DoWhileStatement", "ForStatement"].includes(p.type)) return p.test === cur;
    return (p.type === "SwitchStatement" && p.discriminant === cur) || (p.type === "ArrowFunctionExpression" && p.body === cur);
  }
  return false;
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
function storedAs(prepare: N, ctx: Ctx): { id: N; top: N } | null {
  let cur = prepare;
  for (;;) {
    const m = ctx.parent.get(cur);
    const call = m && ctx.parent.get(m);
    if (m?.type !== "MemberExpression" || m.object !== cur || memberName(m) !== "bind" || call?.type !== "CallExpression") break;
    cur = call;
  }
  const { cur: top, parent } = outerOf(cur, ctx);
  return parent?.type === "VariableDeclarator" && parent.init === top && parent.id.type === "Identifier" ? { id: parent.id, top: cur } : null;
}

const rootOf = (m: N): N => {
  let e = m;
  while (e.type === "MemberExpression") e = unwrap(e.object);
  return e;
};

/** Whether the variable `id` declares is read where it decides something: `id.meta.changes` and `id.changes`, or `id` itself. */
function decidedBy(id: N, ctx: Ctx, unit: N[], vars: Variables, member: boolean): boolean {
  const key = vars.keyOf(id);
  return unit.some((n) => {
    const read = member ? (n.type === "MemberExpression" && memberName(n) === "changes" ? rootOf(n) : null) : n;
    return n !== id && read?.type === "Identifier" && read.name === id.name && vars.keyOf(read) === key && decides(n, ctx);
  });
}

/**
 * Whether a statement's result is checked: `meta.changes` read where it decides something, or the row of `… RETURNING`
 * `.first()` used (spec §8.1).
 * shortcut: `changes` copied to a variable first (`const n = r.meta.changes; if (n === 0)`) is not followed, so that
 * run counts as unchecked; follow the copy if real code checks that way.
 */
function resultChecked(exec: N, ctx: Ctx, unit: N[], returning: boolean, vars: Variables): boolean {
  const method = memberName(unwrap(exec.callee));
  const { cur, parent } = outerOf(exec, ctx);
  if (!parent) return false;
  if (parent.type === "MemberExpression" && parent.object === cur) {
    for (let m: N | undefined = parent; m?.type === "MemberExpression"; m = ctx.parent.get(m)) if (memberName(m) === "changes") return decides(m, ctx);
  }
  if (parent.type === "VariableDeclarator" && parent.init === cur) {
    if (parent.id.type === "Identifier" && decidedBy(parent.id, ctx, unit, vars, true)) return true;
    if (parent.id.type === "ObjectPattern") {
      for (const p of parent.id.properties) {
        if (p.type !== "Property" || keyName(p.key, p.computed) !== "meta") continue;
        if (p.value.type === "Identifier" && decidedBy(p.value, ctx, unit, vars, true)) return true;
        for (const q of p.value.type === "ObjectPattern" ? p.value.properties : []) {
          const local = q.type === "Property" && keyName(q.key, q.computed) === "changes" ? rootsOf(q.value)[0] : undefined;
          if (local && decidedBy(local, ctx, unit, vars, false)) return true;
        }
      }
    }
  }
  // Without RETURNING, `.first()` on a write yields nothing that tells whether a row changed.
  // shortcut: a RETURNING row counts as read wherever `.first()` is kept, even if never read, and rows from `.all()`
  // never count; check their reads with decides() if that misjudges real code.
  return returning && method === "first" && parent.type !== "ExpressionStatement";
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
  const units = new Map<N | null, N[]>();
  const out: D1Stmt[] = [];
  for (const c of calls) {
    if (!NO_SQL.has(c.method)) notes.push({ item: spot(ctx, c.call), reason: "orm_or_dynamic_sql" });
    if (c.method !== "prepare") continue;
    const sql = literalString(c.call.arguments[0]);
    if (sql === null) notes.push({ item: spot(ctx, c.call), reason: "orm_or_dynamic_sql" });
    const unitFn = unitOf(c.fn);
    const held = storedAs(c.call, ctx);
    const heldKey = held && vars.keyOf(held.id);
    const keys: (N | string)[] = heldKey ? [c.call, heldKey] : [c.call];
    const shape = classifySql(sql ?? "");
    const unit = () => {
      if (!units.has(unitFn.node)) units.set(unitFn.node, unitFn.node ? nodesWithin(ctx, unitFn.node) : ctx.nodes);
      return units.get(unitFn.node)!;
    };
    // A run binds its own arguments, or runs with those the kept statement was bound with.
    const argsOf = (from: N) => {
      const list = bindOf(from) ?? (held ? bindOf(held.top) : null) ?? [];
      return list.some((a) => a.type === "SpreadElement") ? null : list.map((a) => vars.valueOf(a));
    };
    const runs = [
      ...keys
        .flatMap((k) => execs.get(k) ?? [])
        .map((e) => ({ node: e, at: e.start, checked: shape.op !== "select" && resultChecked(e, ctx, unit(), shape.returning, vars), args: argsOf(unwrap(e.callee).object) })),
      // A batch's results are not read per statement here, so a batch run is never a checked one.
      ...keys.flatMap((k) => batches.get(k) ?? []).map((item) => ({ node: batchOf.get(item)!, at: item.start, checked: false, args: argsOf(item) })),
    ].sort((a, b) => a.at - b.at);
    out.push({ ...c, sql, shape, checksChanges: runs.some((r) => r.checked), inBatch: keys.some((k) => batches.has(k)), runs });
  }
  return out;
}

export function d1Drafts(ctx: Ctx, stmts: D1Stmt[]): Draft[] {
  const drafts: Draft[] = [];
  // The literal SELECTs of each function: a check-then-act pairs a write with one that runs before it there.
  const reads = new Map<Fn, D1Stmt[]>();
  for (const r of stmts) {
    if (r.sql === null || r.shape.op !== "select") continue;
    const unit = unitOf(r.fn);
    if (!reads.has(unit)) reads.set(unit, []);
    reads.get(unit)!.push(r);
  }
  const firstRun = (s: D1Stmt) => runsOf(s)[0]!.at;
  for (const s of stmts) {
    if (s.sql === null) continue;
    const fn = unitName(s.fn);
    drafts.push({
      symbol: fn,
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
        fn,
        loc: locAt(ctx, s.call.start),
      },
    });
    const table = s.shape.table;
    if ((s.shape.op !== "insert" && s.shape.op !== "update") || table === null) continue;
    // A SELECT on the same table that runs before the write in the same function: two requests can both pass the
    // check. Each run counts, since a statement prepared once can run before the check and again after it; two run
    // by one batch() run in the order it lists them.
    const runs = runsOf(s);
    const last = runs.at(-1)!.at;
    let read: D1Stmt | null = null;
    for (const r of reads.get(unitOf(s.fn)) ?? []) {
      const before = r.binding === s.binding && r.shape.table?.toLowerCase() === table.toLowerCase() && firstRun(r) < last;
      if (before && (read === null || firstRun(r) > firstRun(read))) read = r;
    }
    if (!read) continue;
    // The runs after the check are the ones that race: a changes check names a winner only if each of them makes one.
    const after = firstRun(read);
    const checked = runs.every((x) => x.at < after || x.checked);
    // batch() is not a mitigation: it runs fixed statements in order, and an UPDATE that hits no row does not roll it back (spec §9.3).
    // A changes check or RETURNING names a winner only on a conditional write: otherwise every racer gets `changes` 1
    // and a row back. An INSERT that overwrites (OR REPLACE, DO UPDATE) lets the last writer replace the first winner.
    const overwrites = s.shape.onConflict && !s.shape.ignoresDuplicate;
    const conditional = s.shape.conditional || s.shape.ignoresDuplicate;
    const mitigations: D1Mitigation[] = [];
    if (!overwrites) {
      if (s.shape.conditional) mitigations.push("conditional_where");
      if (conditional && checked) mitigations.push("checks_changes");
      // A returned row names the winner only to code that reads it.
      if (conditional && s.shape.returning && checked) mitigations.push("returning");
      if (s.shape.ignoresDuplicate && checked) mitigations.push("on_conflict");
    }
    const same = s.shape.op === "insert" ? sameValues(read, s, after) : [];
    drafts.push({
      symbol: fn,
      at: s.call.start,
      fact: {
        kind: "d1.check-then-act",
        binding: s.binding,
        table,
        fn,
        select_loc: locAt(ctx, read.call.start),
        write_loc: locAt(ctx, s.call.start),
        mitigations,
        ...(same.length > 0 ? { same_value_columns: same } : {}),
      },
    });
  }
  return drafts;
}

/**
 * The columns the check's first run pins and every run of the INSERT after it sets to that same value (see
 * Variables.valueOf), sorted. A run whose arguments are not one per parameter tests or writes values not seen.
 */
function sameValues(check: D1Stmt, write: D1Stmt, after: number): string[] {
  const argsOf = (s: D1Stmt, r: D1Stmt["runs"][number]) => (r.args?.length === paramCount(s.sql ?? "") ? r.args : null);
  const valueOf = (token: string, args: (string | null)[] | null) => (token.startsWith("?") ? (args?.[Number(token.slice(1)) - 1] ?? null) : token);
  const tested = argsOf(check, runsOf(check)[0]!);
  const writes = runsOf(write).filter((r) => r.at > after).map((r) => argsOf(write, r));
  const given = insertedValues(write.sql ?? "");
  return [...pinnedValues(check.sql ?? "")]
    .filter(([column, token]) => {
      const value = valueOf(token, tested);
      const set = given.get(column);
      return value !== null && set !== undefined && writes.length > 0 && writes.every((args) => valueOf(set, args) === value);
    })
    .map(([column]) => column)
    .sort();
}
