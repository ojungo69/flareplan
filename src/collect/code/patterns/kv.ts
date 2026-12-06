import { type BindingCall, bindingCall, type Ctx, type Draft, type Fn, locAt, type N, nodesWithin, outerOf, sourceOf, unitName, unitOf, unwrap } from "../ast.ts";
import type { EnvUse } from "./env-use.ts";

export const KV_METHODS = new Set(["get", "put", "delete", "list", "getWithMetadata"]);
// Plan Task 8: a KV read is a flag when its namespace (`FEATURE_FLAGS`), its key or the name it is stored under says so.
const FLAG = /kill|flag|feature|control|switch/i;
const CACHE_VAR = /_MS$|TTL/;

export interface KvOp extends BindingCall {
  op: "get" | "put" | "delete" | "list" | "getWithMetadata";
  /** The key expression's source text, whitespace collapsed; "" without an argument. */
  keyText: string;
}

/** KV calls on bindings the config types as KV; an R2 or DO `get` never counts. */
export function kvOps(ctx: Ctx): KvOp[] {
  const out: KvOp[] = [];
  for (const n of ctx.nodes) {
    const c = bindingCall(n, ctx);
    if (c?.kind !== "kv" || !KV_METHODS.has(c.method)) continue;
    const arg: N | undefined = c.call.arguments[0];
    out.push({ ...c, op: c.method as KvOp["op"], keyText: arg ? sourceOf(ctx, arg) : "" });
  }
  return out;
}

/** The name a call's result is stored under: `const killed = await env.FLAGS.get(…)`. */
function receiver(call: N, ctx: Ctx): string | null {
  const { cur, parent: p } = outerOf(call, ctx);
  if (p?.type === "VariableDeclarator" && p.init === cur && p.id.type === "Identifier") return p.id.name;
  if (p?.type === "AssignmentExpression" && p.right === cur && p.left.type === "Identifier") return p.left.name;
  return null;
}

const isRead = (o: KvOp) => o.op === "get" || o.op === "getWithMetadata";

export function kvDrafts(ctx: Ctx, ops: KvOp[], uses: EnvUse[]): Draft[] {
  const drafts: Draft[] = [];
  for (const [i, o] of ops.entries()) {
    const unit = unitOf(o.fn);
    const fn = unitName(o.fn);
    const loc = locAt(ctx, o.call.start);
    drafts.push({ symbol: fn, at: o.call.start, fact: { kind: "kv.op", binding: o.binding, op: o.op, key_expr: o.keyText.slice(0, 200), fn, loc } });
    if (o.op === "put" && o.keyText !== "") {
      // The same key read earlier in the same function on the same namespace: two requests can both pass the read.
      const read = ops
        .slice(0, i)
        .reverse()
        .find((g) => isRead(g) && g.binding === o.binding && g.keyText === o.keyText && unitOf(g.fn) === unit);
      if (read) {
        drafts.push({
          symbol: fn,
          at: o.call.start,
          fact: { kind: "kv.read-then-write", binding: o.binding, key_expr: o.keyText.slice(0, 200), fn, get_loc: locAt(ctx, read.call.start), put_loc: loc },
        });
      }
    }
    if (isRead(o) && (FLAG.test(o.binding) || FLAG.test(o.keyText) || FLAG.test(receiver(o.call, ctx) ?? ""))) {
      // The function's own var first, then one read by a same-file function it calls directly (a `cacheMs(env)`
      // helper), else one read by code outside every function; an unrelated function's TTL says nothing here. The
      // anonymous callbacks at module level (Hono routes) all make up `<module>`: for a read in one, the callback that
      // holds it stands for its function, so a sibling route's var never counts.
      const module = ctx.fnOf.get(ctx.nodes[0]!)!;
      let own = unit;
      if (!unit.node) for (let f: Fn | null = o.fn; f && f !== module; f = f.parent) own = f;
      const inOwn = (fn: Fn) => {
        for (let f: Fn | null = fn; f; f = f.parent) if (f === own) return true;
        return false;
      };
      const cacheIn = (match: (fn: Fn) => boolean) => uses.find((u) => match(u.fn) && CACHE_VAR.test(u.binding));
      const cacheInCallee = () => {
        if (!own.node) return undefined;
        for (const n of nodesWithin(ctx, own.node)) {
          if (n.type !== "CallExpression") continue;
          const callee = unwrap(n.callee);
          if (callee.type !== "Identifier" || ctx.imported.has(callee.name)) continue;
          const target = ctx.functions.get(callee.name);
          const hit = target ? uses.find((u) => unitOf(u.fn).node === target && CACHE_VAR.test(u.binding)) : undefined;
          if (hit) return hit;
        }
        return undefined;
      };
      const cache = cacheIn((fn) => (unit.node ? unitOf(fn) === unit : own !== module && inOwn(fn))) ?? cacheInCallee() ?? cacheIn((fn) => fn === module);
      drafts.push({
        symbol: fn,
        at: o.call.start,
        fact: { kind: "kv.flag-read", binding: o.binding, key_expr: o.keyText.slice(0, 200), fn, cache_ms_var: cache?.binding ?? null, loc },
      });
    }
  }
  return drafts;
}
