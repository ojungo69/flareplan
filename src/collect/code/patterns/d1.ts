import type { D1Mitigation } from "../../../core/schema/code.ts";
import {
  type BindingCall,
  bindingCall,
  bindingOf,
  type Ctx,
  type Draft,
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
import { classifySql, type SqlShape } from "../sql.ts";

const EXEC = new Set(["run", "all", "first", "raw"]);

export interface D1Stmt extends BindingCall {
  sql: string;
  shape: SqlShape;
  checksChanges: boolean;
  inBatch: boolean;
}

/** The start of a call chain: `env.DB.prepare(…).bind(…).run()` → the prepare call; `stmt.bind(…)` → `stmt`. */
function chainRoot(expr: N, stop: N): N {
  let e = unwrap(expr);
  while (e !== stop && e.type === "CallExpression" && unwrap(e.callee).type === "MemberExpression") e = unwrap(unwrap(e.callee).object);
  return e;
}

/** The variable a prepared (and bound) statement is kept in: `const stmt = env.DB.prepare(…).bind(…)`. */
function storedAs(prepare: N, ctx: Ctx): string | null {
  let cur = prepare;
  for (;;) {
    const m = ctx.parent.get(cur);
    const call = m && ctx.parent.get(m);
    if (m?.type !== "MemberExpression" || m.object !== cur || memberName(m) !== "bind" || call?.type !== "CallExpression") break;
    cur = call;
  }
  const { cur: top, parent } = outerOf(cur, ctx);
  return parent?.type === "VariableDeclarator" && parent.init === top && parent.id.type === "Identifier" ? parent.id.name : null;
}

const rootName = (m: N): string | null => {
  let e = m;
  while (e.type === "MemberExpression") e = unwrap(e.object);
  return e.type === "Identifier" ? e.name : null;
};

/** Whether `name.meta.changes` (or `name.changes`) is read in the unit. */
function readsChanges(name: string, unit: N[]): boolean {
  return unit.some((n) => n.type === "MemberExpression" && memberName(n) === "changes" && rootName(n) === name);
}

/** Whether a statement's result is checked: `meta.changes` read, or the row of `.first()` used (spec §8.1). */
function resultChecked(exec: N, ctx: Ctx, unit: N[]): boolean {
  const method = memberName(unwrap(exec.callee));
  const { cur, parent } = outerOf(exec, ctx);
  if (!parent) return false;
  if (parent.type === "MemberExpression" && parent.object === cur) {
    for (let m: N | undefined = parent; m?.type === "MemberExpression"; m = ctx.parent.get(m)) if (memberName(m) === "changes") return true;
  }
  if (parent.type === "VariableDeclarator" && parent.init === cur) {
    if (parent.id.type === "Identifier" && readsChanges(parent.id.name, unit)) return true;
    if (parent.id.type === "ObjectPattern") {
      for (const p of parent.id.properties) {
        if (p.type !== "Property" || keyName(p.key, p.computed) !== "meta") continue;
        if (p.value.type === "Identifier" && readsChanges(p.value.name, unit)) return true;
        if (p.value.type === "ObjectPattern" && p.value.properties.some((q: N) => q.type === "Property" && keyName(q.key, q.computed) === "changes")) return true;
      }
    }
  }
  return method === "first" && parent.type !== "ExpressionStatement";
}

/** `<D1 binding>.prepare(<literal SQL>)` statements; a non-literal SQL string is a spot not examined. */
export function d1Statements(ctx: Ctx, notes: NotExamined): D1Stmt[] {
  const calls = ctx.nodes.flatMap((n) => {
    const c = bindingCall(n, ctx);
    return c?.kind === "d1" ? [c] : [];
  });
  const batchItems = calls.flatMap((c) => {
    const list = c.method === "batch" && c.call.arguments[0] ? unwrap(c.call.arguments[0]) : null;
    return list?.type === "ArrayExpression" ? (list.elements.filter(Boolean) as N[]) : [];
  });
  const execs = ctx.nodes.filter((n) => n.type === "CallExpression" && EXEC.has(memberName(unwrap(n.callee)) ?? ""));
  const units = new Map<N | null, N[]>();
  const out: D1Stmt[] = [];
  for (const c of calls) {
    if (c.method !== "prepare") continue;
    const sql = literalString(c.call.arguments[0]);
    if (sql === null) {
      notes.push({ item: spot(ctx, c.call), reason: "orm_or_dynamic_sql" });
      continue;
    }
    const unitNode = unitOf(c.fn).node;
    if (!units.has(unitNode)) units.set(unitNode, unitNode ? nodesWithin(ctx, unitNode) : ctx.nodes);
    const unit = units.get(unitNode)!;
    const inUnit = (e: N) => !unitNode || (e.start >= unitNode.start && e.end <= unitNode.end);
    const held = storedAs(c.call, ctx);
    const isThis = (e: N) => {
      const r = chainRoot(e, c.call);
      return r === c.call || (held !== null && r.type === "Identifier" && r.name === held);
    };
    out.push({
      ...c,
      sql,
      shape: classifySql(sql),
      checksChanges: execs.some((e) => inUnit(e) && isThis(e) && resultChecked(e, ctx, unit)),
      inBatch: batchItems.some(isThis),
    });
  }
  return out;
}

/** A D1 binding handed to other code (an ORM, a query builder): its SQL is not visible here (spec §8.1). */
export function d1HandedOff(ctx: Ctx, notes: NotExamined): void {
  for (const n of ctx.nodes) {
    if (n.type !== "MemberExpression" && n.type !== "Identifier") continue;
    const b = bindingOf(n, ctx.fnOf.get(n)!);
    if (!b || ctx.kinds.get(b.name) !== "d1") continue;
    const { cur, parent } = outerOf(n, ctx);
    const passed =
      ((parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent.arguments.includes(cur)) ||
      (parent?.type === "Property" && parent.value === cur && ctx.parent.get(parent)?.type === "ObjectExpression");
    if (passed) notes.push({ item: spot(ctx, n), reason: "orm_or_dynamic_sql" });
  }
}

export function d1Drafts(ctx: Ctx, stmts: D1Stmt[]): Draft[] {
  const drafts: Draft[] = [];
  for (const [i, s] of stmts.entries()) {
    const fn = unitName(s.fn);
    drafts.push({
      symbol: fn,
      at: s.call.start,
      fact: {
        kind: "d1.statement",
        binding: s.binding,
        sql: s.sql.slice(0, 500),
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
    // A SELECT on the same table earlier in the same function: two requests can both pass the check.
    const unit = unitOf(s.fn);
    const read = stmts
      .slice(0, i)
      .reverse()
      .find((r) => r.shape.op === "select" && r.binding === s.binding && r.shape.table?.toLowerCase() === table.toLowerCase() && unitOf(r.fn) === unit);
    if (!read) continue;
    // batch() is not a mitigation: it runs fixed statements in order, and an UPDATE that hits no row does not roll it back (spec §9.3).
    const mitigations: D1Mitigation[] = [];
    if (s.shape.conditional) mitigations.push("conditional_where");
    if (s.checksChanges) mitigations.push("checks_changes");
    if (s.shape.returning) mitigations.push("returning");
    if (s.shape.onConflict) mitigations.push("on_conflict");
    drafts.push({
      symbol: fn,
      at: s.call.start,
      fact: { kind: "d1.check-then-act", binding: s.binding, table, fn, select_loc: locAt(ctx, read.call.start), write_loc: locAt(ctx, s.call.start), mitigations },
    });
  }
  return drafts;
}
