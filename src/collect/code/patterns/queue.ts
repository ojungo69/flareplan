import type { DedupSignal, SideEffect } from "../../../core/schema/code.ts";
import {
  bindingCall,
  type Ctx,
  type Draft,
  isFunction,
  keyName,
  locAt,
  memberName,
  type N,
  type NotExamined,
  nodesWithin,
  unitName,
  unwrap,
} from "../ast.ts";
import type { D1Stmt } from "./d1.ts";
import { isGlobalFetch } from "./handlers.ts";
import type { KvOp } from "./kv.ts";

const SIDE_EFFECTS: SideEffect[] = ["external_fetch", "d1_write", "kv_write", "queue_send", "r2_write", "do_call"];
const SIGNALS: DedupSignal[] = ["dedup_key_before_effect", "on_conflict", "idempotency_header", "message_id_check"];
const SEND = new Set(["send", "sendBatch"]);
const R2_WRITE = new Set(["put", "delete", "createMultipartUpload"]);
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
  for (const s of stmts) if (s.shape.op === "insert" || s.shape.op === "update" || s.shape.op === "delete") out.set(s.call, "d1_write");
  for (const n of ctx.nodes) {
    if (isGlobalFetch(n)) out.set(n, "external_fetch");
    const c = bindingCall(n, ctx);
    if (c?.kind === "queue_producer" && SEND.has(c.method)) out.set(n, "queue_send");
    else if (c?.kind === "r2" && R2_WRITE.has(c.method)) out.set(n, "r2_write");
    else if (c?.kind === "durable_object" && DO_STUB.has(c.method)) out.set(n, "do_call");
  }
  return out;
}

/** Methods of the class holding `fn`, by name, so `this.process(m)` can be followed. */
function siblingMethods(ctx: Ctx, fn: N): Map<string, N> {
  const method = ctx.parent.get(fn);
  const body = method?.type === "MethodDefinition" ? ctx.parent.get(method) : undefined;
  const out = new Map<string, N>();
  for (const m of body?.type === "ClassBody" ? body.body : []) {
    const name = m.type === "MethodDefinition" ? keyName(m.key, m.computed) : null;
    if (name !== null) out.set(name, m.value);
  }
  return out;
}

/**
 * The consumer's nodes plus those of the same-file functions and class methods it calls, each with the position
 * in the consumer where it runs. A call into imported code is not followed, and is reported.
 */
function reach(ctx: Ctx, root: N, label: string, notes: NotExamined): { node: N; at: number }[] {
  const out: { node: N; at: number }[] = [];
  const seen = new Set<N>([root]);
  const methods = siblingMethods(ctx, root);
  let partial = false;
  const visit = (f: N, at: number | null) => {
    for (const n of nodesWithin(ctx, f)) {
      out.push({ node: n, at: at ?? n.start });
      const callee = n.type === "CallExpression" ? unwrap(n.callee) : null;
      if (!callee) continue;
      const self = callee.type === "MemberExpression" && unwrap(callee.object).type === "ThisExpression";
      const target = callee.type === "Identifier" ? ctx.functions.get(callee.name) : self ? methods.get(memberName(callee) ?? "") : undefined;
      if (target && !seen.has(target)) {
        seen.add(target);
        visit(target, at ?? n.start);
      }
      let base = callee;
      while (base.type === "MemberExpression") base = unwrap(base.object);
      if (base.type === "Identifier" && ctx.imported.has(base.name)) partial = true;
    }
  };
  visit(root, null);
  if (partial) notes.push({ item: `${ctx.path}#${label}`.slice(0, 300), reason: "other" });
  return out;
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

const within = (n: N, outer: N) => n.start >= outer.start && n.end <= outer.end;
const isIdent = (e: N, name: string) => unwrap(e).type === "Identifier" && unwrap(e).name === name;

/** `queue.consumer`: what the queue handler does per batch (spec §8.1, §9.3). */
export function consumerDrafts(ctx: Ctx, kv: KvOp[], stmts: D1Stmt[], notes: NotExamined): Draft[] {
  const handler = ctx.handlers.get("queue");
  if (!handler) return [];
  if (!handler.fn) {
    // `queue: worker.queue` and the like: the consumer's body is not in this file.
    notes.push({ item: `${ctx.path}#queue`, reason: "other" });
    return [];
  }
  const consumer = handler.fn;
  const fn = unitName(ctx.fnOf.get(consumer)!);
  const effectOf = effectsByCall(ctx, kv, stmts);
  const stmtOf = new Map(stmts.map((s) => [s.call, s]));
  const scope = reach(ctx, consumer, fn, notes);
  const effects = scope.flatMap(({ node, at }) => {
    const e = effectOf.get(node);
    return e ? [{ e, at, node }] : [];
  });
  const loops = messageLoops(ctx, consumer);
  const own = nodesWithin(ctx, consumer);
  const inLoop = (pred: (n: N, variable: string) => boolean) => loops.some((l) => own.some((n) => within(n, l.body) && pred(n, l.variable)));

  // A D1 insert that skips or detects a duplicate, before any other effect: a dedup key claimed first.
  const isClaim = (s: D1Stmt | undefined) => s?.shape.op === "insert" && (s.shape.ignoresDuplicate || s.checksChanges);
  const claims = effects.filter((x) => isClaim(stmtOf.get(x.node)));
  const others = effects.filter((x) => !claims.includes(x));
  const signals = new Set<DedupSignal>();
  if (claims.length > 0 && others.length > 0 && Math.min(...claims.map((x) => x.at)) < Math.min(...others.map((x) => x.at))) {
    signals.add("dedup_key_before_effect");
  }
  if (scope.some(({ node }) => stmtOf.get(node)?.shape.onConflict)) signals.add("on_conflict");
  if (scope.some(({ node }) => node.type === "Literal" && typeof node.value === "string" && /^idempotency-key$/i.test(node.value))) {
    signals.add("idempotency_header");
  }
  // Weak: message IDs change when a producer sends the same notice twice (spec §8.1).
  if (inLoop((n, v) => n.type === "MemberExpression" && memberName(n) === "id" && isIdent(n.object, v))) signals.add("message_id_check");
  const acks = inLoop((n, v) => n.type === "CallExpression" && memberName(unwrap(n.callee)) === "ack" && isIdent(unwrap(n.callee).object, v));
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
        loc: locAt(ctx, handler.at.start),
      },
    },
  ];
}
