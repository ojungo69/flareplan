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
import { classifySql, insertedValues, paramCount, pinnedValues, SQL_FACT_MAX, type SqlShape, updatedColumns } from "../sql.ts";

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
  // `const a = x` and `a = x`: two names for one object, so a member set through either is set for both.
  const aliases: [N, N][] = [];
  for (const n of ctx.nodes) {
    if (n.type === "VariableDeclarator") {
      const decl = ctx.parent.get(n)!;
      const scope = declaredIn(decl, ctx);
      // Declared once, a `var` in a loop is set on every pass.
      let looped = false;
      for (let p = ctx.parent.get(decl); decl.kind === "var" && p && p !== scope; p = ctx.parent.get(p)) looped ||= LOOPS.has(p.type);
      declare(scope, rootsOf(n.id), looped);
      if (n.id.type === "Identifier" && n.init && unwrap(n.init).type === "Identifier") aliases.push([n.id, unwrap(n.init)]);
    } else if (n.type === "CatchClause") declare(n, rootsOf(n.param));
    else if (/^Import(?:Default|Namespace)?Specifier$/.test(n.type)) declare(program, [n.local]);
    else if (n.type === "ClassDeclaration" && n.id) declare(declaredIn(n, ctx), [n.id]);
    else if (n.type === "AssignmentExpression") {
      targets.push(n.left);
      if (unwrap(n.left).type === "Identifier" && unwrap(n.right).type === "Identifier") aliases.push([unwrap(n.left), unwrap(n.right)]);
    } else if (n.type === "UpdateExpression") targets.push(n.argument);
    else if ((n.type === "ForInStatement" || n.type === "ForOfStatement") && n.left.type !== "VariableDeclaration") targets.push(n.left);
    if (isFunction(n)) {
      declare(n, n.params.flatMap((p: N) => rootsOf(p)));
      if (n.id) declare(n.type === "FunctionDeclaration" ? declaredIn(n, ctx) : n, [n.id]);
    }
  }
  const keyOf = (id: N): string | null => {
    for (let p = ctx.parent.get(id); p; p = ctx.parent.get(p)) if (declared.get(p)?.has(id.name)) return `${ctx.index.get(p)}\0${id.name}`;
    return null;
  };
  const keysOf = (ids: N[]) => ids.flatMap((id) => keyOf(id) ?? []);
  const bound = new Set(targets.flatMap((t) => rootsOf(t, false)));
  const rebound = new Set([...keysOf([...bound]), ...redeclared]);
  // A member set (`x.y = …`, `x.n++`), through the variable or through another name for its object.
  const membersSet = new Set(keysOf(targets.flatMap((t) => rootsOf(t)).filter((id) => !bound.has(id))));
  const near = new Map<string, string[]>();
  for (const [a, b] of aliases) {
    const [x, y] = [keyOf(a), keyOf(b)];
    if (x === null || y === null) continue;
    (near.get(x) ?? near.set(x, []).get(x)!).push(y);
    (near.get(y) ?? near.set(y, []).get(y)!).push(x);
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
  return {
    keyOf,
    fixed: (key) => !rebound.has(key),
    // shortcut: a member is taken as fixed unless the file sets it through its variable or another name for its object
    // (`const a = x`); a call given the object (`Object.assign(x, …)`, `f(x)`) or an object that keeps it (`o.x = x`) may
    // set it unseen, which errs toward silence. Count those as setting it if that hides a changed key.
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
      // A bare variable holds another value only when it is set again.
      return key === null || (path.length === 0 ? rebound : changing).has(key) ? null : [key, ...path].join(".");
    },
  };
}

const COMPARISONS = new Set(["===", "!==", "==", "!=", "<", "<=", ">", ">="]);
const TESTS = new Set(["IfStatement", "ConditionalExpression", "WhileStatement", "DoWhileStatement", "ForStatement"]);
const LITERALS = new Set(["ObjectExpression", "ArrayExpression", "TemplateLiteral"]);

/** What reading a run's result needs: the file, the nodes of the function unit the statement is in, and its variables. */
interface Reads {
  ctx: Ctx;
  unit: N[];
  vars: Variables;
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
    if (held) return p.type === "ReturnStatement";
    if (p.type === "LogicalExpression") {
      // Run as a statement, its left side decides whether the right one runs; elsewhere the value passes on.
      if (p.left === cur && p.operator !== "??" && r.ctx.parent.get(p)?.type === "ExpressionStatement") return true;
      continue;
    }
    if (p.type === "VariableDeclarator" && p.init === cur) return kept(p.id, [], r, hops);
    if (TESTS.has(p.type)) return p.test === cur;
    return p.type === "ReturnStatement" || (p.type === "SwitchStatement" && p.discriminant === cur) || (p.type === "ArrowFunctionExpression" && p.body === cur);
  }
  return false;
}

/**
 * Whether reading `path` off the value at `n` decides something (see decides). Each step lists the member names it may
 * take; the value may be kept in a variable or a pattern on the way (see kept).
 */
function reaches(n: N, path: string[][], r: Reads, hops: number): boolean {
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
function kept(target: N, path: string[][], r: Reads, hops: number): boolean {
  if (target.type === "AssignmentPattern") return kept(target.left, path, r, hops);
  if (target.type === "ObjectPattern") {
    return path.length > 0 && target.properties.some((p: N) => p.type === "Property" && path[0]!.includes(keyName(p.key, p.computed) ?? "") && kept(p.value, path.slice(1), r, hops));
  }
  const key = target.type === "Identifier" && hops > 0 ? r.vars.keyOf(target) : null;
  if (key === null || !r.vars.fixed(key)) return false;
  return r.unit.some((n) => n !== target && n.type === "Identifier" && n.name === target.name && r.vars.keyOf(n) === key && reaches(n, path, r, hops - 1));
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

// What tells whether a run changed a row: its `meta.changes`, and the rows a RETURNING gives back. `.first()` gives
// the row or null; `.all()` gives an array, always truthy, so only its length or first row tells. Without RETURNING,
// `.first()` on a write yields nothing that tells whether a row changed.
// shortcut: the rows of `.raw()` never count; add them here if real code checks that way.
const CHANGES = [["meta"], ["changes"]];
const ROWS = new Map<string, string[][]>([
  ["first", []],
  ["all", [["results"], ["length", "0"]]],
]);

/** Whether a statement's result is checked: what tells whether the run changed a row is read where it decides something (spec §8.1). */
function resultChecked(exec: N, r: Reads, returning: boolean): boolean {
  const rows = returning ? ROWS.get(memberName(unwrap(exec.callee)) ?? "") : undefined;
  return reaches(exec, CHANGES, r, 2) || (rows !== undefined && reaches(exec, rows, r, 2));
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
    let held = storedAs(c.call, ctx);
    const heldKey = held && vars.keyOf(held.id);
    // A variable set again may hold another statement at each read, so none of its runs counts as this one's.
    // shortcut: such a statement then runs where it is prepared (see runsOf) and its result counts as unchecked; follow
    // the variable by flow if that misplaces real checks.
    if (heldKey && !vars.fixed(heldKey)) held = null;
    const keys: (N | string)[] = held && heldKey ? [c.call, heldKey] : [c.call];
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
        .map((e) => ({ node: e, at: e.start, checked: shape.op !== "select" && resultChecked(e, { ctx, unit: unit(), vars }, shape.returning), args: argsOf(unwrap(e.callee).object) })),
      // A batch's results are not read per statement here, so a batch run is never a checked one.
      ...keys.flatMap((k) => batches.get(k) ?? []).map((item) => ({ node: batchOf.get(item)!, at: item.start, checked: false, args: argsOf(item) })),
    ].sort((a, b) => a.at - b.at);
    out.push({ ...c, sql, shape, checksChanges: runs.some((r) => r.checked), inBatch: keys.some((k) => batches.has(k)), runs });
  }
  return out;
}

export function d1Drafts(ctx: Ctx, stmts: D1Stmt[]): Draft[] {
  const drafts: Draft[] = [];
  // The literal SELECTs of each function: a check-then-act pairs a write with one that runs before it there. And its
  // literal DELETEs and UPDATEs, which may clear the key between the two.
  const reads = new Map<Fn, D1Stmt[]>();
  const clears = new Map<Fn, D1Stmt[]>();
  for (const r of stmts) {
    const into = r.sql === null ? null : r.shape.op === "select" ? reads : r.shape.op === "delete" || r.shape.op === "update" ? clears : null;
    if (!into) continue;
    const unit = unitOf(r.fn);
    (into.get(unit) ?? into.set(unit, []).get(unit)!).push(r);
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
    // A DELETE, or an UPDATE that sets a column the check pins, run between the check and an INSERT lets a second
    // request clear the first one's row: both INSERTs then succeed and see `changes` 1, so no conflict, condition,
    // changes check or UNIQUE names one winner.
    // shortcut: every such DELETE counts, even one whose WHERE cannot match the new row (an expiry sweep), which errs
    // toward reporting; a clear by code not followed here (a helper, SQL that is not a literal) is not seen, which errs
    // toward silence. Compare the DELETE's key, and read helpers, if real code needs it.
    const keyed = [...pinnedValues(read.sql ?? "").keys()];
    const cleared =
      s.shape.op === "insert" &&
      (clears.get(unitOf(s.fn)) ?? []).some(
        (t) =>
          t.binding === s.binding &&
          t.shape.table?.toLowerCase() === table.toLowerCase() &&
          (t.shape.op === "delete" || keyed.some((c) => updatedColumns(t.sql ?? "").has(c))) &&
          runsOf(t).some((x) => x.at > after && x.at < last),
      );
    // batch() is not a mitigation: it runs fixed statements in order, and an UPDATE that hits no row does not roll it back (spec §9.3).
    // A changes check or RETURNING names a winner only on a conditional write: otherwise every racer gets `changes` 1
    // and a row back. An INSERT that overwrites (OR REPLACE, DO UPDATE) lets the last writer replace the first winner.
    const overwrites = s.shape.onConflict && !s.shape.ignoresDuplicate;
    const conditional = s.shape.conditional || s.shape.ignoresDuplicate;
    const mitigations: D1Mitigation[] = [];
    if (!overwrites && !cleared) {
      if (s.shape.conditional) mitigations.push("conditional_where");
      if (conditional && checked) mitigations.push("checks_changes");
      // A returned row names the winner only to code that reads it.
      if (conditional && s.shape.returning && checked) mitigations.push("returning");
      if (s.shape.ignoresDuplicate && checked) mitigations.push("on_conflict");
    }
    const same = s.shape.op === "insert" && !cleared ? sameValues(read, s, after) : [];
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
