import type { DedupSignal, SideEffect } from "../../../core/schema/code.ts";
import {
  bindingCall,
  bindingOf,
  type Ctx,
  type Draft,
  isEnvRoot,
  isFunction,
  keyName,
  locAt,
  memberName,
  type N,
  type NotExamined,
  nodesWithin,
  topLevel,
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
    // exec() runs SQL text that is not classified (reported by d1Statements): counted as a write to be safe.
    else if (c?.kind === "d1" && c.method === "exec") out.set(n, "d1_write");
    else if (c?.kind === "durable_object" && DO_STUB.has(c.method)) out.set(n, "do_call");
  }
  return out;
}

/** Function-valued members by name: methods, class fields and object properties holding a function. */
function methodsOf(members: N[]): Map<string, N> {
  const out = new Map<string, N>();
  for (const m of members) {
    const name = m.type === "MethodDefinition" || m.type === "PropertyDefinition" || m.type === "Property" ? keyName(m.key, m.computed) : null;
    const value = m.value ? unwrap(m.value) : null;
    if (name !== null && isFunction(value)) out.set(name, value);
  }
  return out;
}

/** Methods of the class or object literal holding `fn`, so `this.process(m)` can be followed. */
function siblingMethods(ctx: Ctx, fn: N): Map<string, N> {
  const body = ctx.parent.get(ctx.parent.get(fn) ?? fn);
  return methodsOf(body?.type === "ClassBody" ? body.body : body?.type === "ObjectExpression" ? body.properties : []);
}

/** Names a binding pattern declares: `x`, `{ a, b: c }`, `[d, ...e]`, `f = 1`. */
function boundNames(p: N | null | undefined): string[] {
  if (!p) return [];
  if (p.type === "Identifier") return [p.name];
  if (p.type === "AssignmentPattern") return boundNames(p.left);
  if (p.type === "RestElement") return boundNames(p.argument);
  if (p.type === "ArrayPattern") return p.elements.flatMap(boundNames);
  if (p.type === "ObjectPattern") return p.properties.flatMap((q: N) => boundNames(q.type === "RestElement" ? q.argument : q.value));
  return [];
}

// Globals whose calls stay inside the Worker (`fetch` leaves it, and is counted as an effect where it is called).
const GLOBALS = new Set([
  ...["Array", "ArrayBuffer", "AbortController", "Blob", "BigInt", "Boolean", "DataView", "Date", "Error", "FormData", "Headers", "Intl"],
  ...["JSON", "Map", "Math", "Number", "Object", "Promise", "RangeError", "Reflect", "RegExp", "Request", "Response", "Set", "String"],
  ...["Symbol", "TextDecoder", "TextEncoder", "TypeError", "URL", "URLSearchParams", "Uint8Array", "WeakMap", "WeakSet", "atob", "btoa"],
  ...["clearTimeout", "console", "crypto", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent", "fetch", "isFinite"],
  ...["isNaN", "parseFloat", "parseInt", "queueMicrotask", "scheduler", "setTimeout", "structuredClone"],
]);
// Binding kinds whose calls are all modelled: an effect counted by effectsByCall, or a read.
const MODELLED = new Set(["kv", "d1", "r2", "queue_producer", "durable_object", "var"]);

/**
 * The consumer's nodes plus those of the same-file functions and methods it calls, each with the position in the
 * consumer where it runs. Any call whose target is not seen (imported code, an unknown `this.x()`, a method of an
 * object of unknown origin, a binding kind whose effects are not modelled) makes the consumer partial and is
 * reported, so a part never examined does not read as "no side effects". `known` holds names whose values come
 * from examined code: the batch, the execution context, parameters given such values.
 */
function reach(ctx: Ctx, root: N, label: string, notes: NotExamined, effectOf: Map<N, SideEffect>, known: Set<string>): { node: N; at: number }[] {
  const out: { node: N; at: number }[] = [];
  const seen = new Set<N>([root]);
  const methods = siblingMethods(ctx, root);
  const program = ctx.nodes[0]!;
  let partial = false;
  const visit = (f: N, at: number | null, names: Set<string>) => {
    const nodes = nodesWithin(ctx, f);
    // What each local was set from; a for-of variable is an element of what it iterates.
    const locals = new Map<string, N | null>();
    for (const n of nodes) {
      if (n.type === "VariableDeclarator") {
        const loop = ctx.parent.get(ctx.parent.get(n)!);
        const from = n.init ?? (loop?.type === "ForOfStatement" || loop?.type === "ForInStatement" ? loop.right : null);
        for (const name of boundNames(n.id)) locals.set(name, from);
      } else if (n.type === "FunctionDeclaration" && n.id && n !== f) locals.set(n.id.name, n);
      // A caught error, and the parameters of a callback: values from code that is examined on its own.
      else if (n.type === "CatchClause") for (const name of boundNames(n.param)) names.add(name);
      else if (isFunction(n) && n !== f && ["CallExpression", "NewExpression"].includes(ctx.parent.get(n)?.type ?? "")) {
        for (const name of n.params.flatMap(boundNames)) names.add(name);
      }
    }
    /** Whether a value comes from examined code, so calling its methods hides nothing. */
    const isKnown = (expr: N, depth = 0): boolean => {
      let e = unwrap(expr);
      while (e.type === "AwaitExpression") e = unwrap(e.argument);
      const fn = ctx.fnOf.get(e)!;
      const b = bindingOf(e, fn);
      if (b) return MODELLED.has(ctx.kinds.get(b.name) ?? "");
      if (isEnvRoot(e, fn)) return true;
      if (depth > 8) return false;
      if (e.type === "Identifier") {
        if (names.has(e.name) || ctx.functions.has(e.name)) return true;
        if (locals.has(e.name)) {
          const from = locals.get(e.name);
          return !!from && isKnown(from, depth + 1);
        }
        if (ctx.imported.has(e.name)) return false;
        const top = topLevel(program, e.name);
        return top ? top.type !== "ClassDeclaration" && isKnown(top, depth + 1) : GLOBALS.has(e.name);
      }
      if (e.type === "MemberExpression") return isKnown(e.object, depth + 1);
      if (e.type === "CallExpression" || e.type === "NewExpression") return targetOf(e, depth + 1) !== null;
      if (e.type === "LogicalExpression") return isKnown(e.left, depth + 1) && isKnown(e.right, depth + 1);
      if (e.type === "ConditionalExpression") return isKnown(e.consequent, depth + 1) && isKnown(e.alternate, depth + 1);
      const spread = (x: N) => (x.type === "SpreadElement" ? x.argument : x);
      if (e.type === "ObjectExpression") return e.properties.every((p: N) => plain(spread(p.type === "Property" ? p.value : p), depth + 1));
      if (e.type === "ArrayExpression") return e.elements.every((x: N | null) => !x || plain(spread(x), depth + 1));
      // Literals, templates, functions and operators; `this` and its fields are not known.
      return e.type !== "ThisExpression" && e.type !== "Super";
    };
    /**
     * Known under any name. The env or a binding is not: renamed (a parameter, an object field) its calls are no
     * longer recognised as binding calls. A var is a string.
     */
    const plain = (e: N, depth = 0): boolean => {
      const fn = ctx.fnOf.get(e)!;
      const b = bindingOf(e, fn);
      if (b) return ctx.kinds.get(b.name) === "var";
      return !isEnvRoot(e, fn) && isKnown(e, depth);
    };
    /** The same-file function an expression names: a top-level function, `this.method`, `object.method`. */
    const refOf = (expr: N): N | null => {
      const e = unwrap(expr);
      if (e.type === "Identifier") return locals.has(e.name) ? null : (ctx.functions.get(e.name) ?? null);
      const method = memberName(e);
      const obj = method === null ? null : unwrap(e.object);
      if (obj?.type === "ThisExpression") return methods.get(method!) ?? null;
      if (obj?.type !== "Identifier" || locals.has(obj.name)) return null;
      const holder = topLevel(program, obj.name);
      return (holder?.type === "ObjectExpression" ? methodsOf(holder.properties).get(method!) : undefined) ?? null;
    };
    /** A same-file function to follow, "seen" when the call hides nothing, null when its target is not seen. */
    const targetOf = (n: N, depth = 0): N | "seen" | null => {
      if (effectOf.has(n)) return "seen";
      const callee = unwrap(n.callee);
      // An IIFE (a function or arrow expression called in place): its body is among these nodes.
      if (callee.type.endsWith("FunctionExpression")) return "seen";
      if (n.type === "NewExpression") return callee.type === "Identifier" && GLOBALS.has(callee.name) && !ctx.imported.has(callee.name) ? "seen" : null;
      const ref = refOf(callee);
      if (ref) return ref;
      if (callee.type === "Identifier") {
        // A function declared in here is among these nodes; a local holding anything else is not followed.
        const local = locals.get(callee.name);
        if (local !== undefined) return local && isFunction(unwrap(local)) ? "seen" : null;
        return names.has(callee.name) || (GLOBALS.has(callee.name) && !ctx.imported.has(callee.name)) ? "seen" : null;
      }
      if (callee.type !== "MemberExpression" || memberName(callee) === null || unwrap(callee.object).type === "ThisExpression") return null;
      const b = bindingCall(n, ctx);
      if (b) return MODELLED.has(b.kind ?? "") ? "seen" : null;
      return isKnown(callee.object, depth) ? "seen" : null;
    };
    const follow = (target: N, at: number, given: Set<string>) => {
      if (seen.has(target)) return;
      seen.add(target);
      visit(target, at, given);
    };
    for (const n of nodes) {
      out.push({ node: n, at: at ?? n.start });
      if (n.type !== "CallExpression" && n.type !== "NewExpression") continue;
      const target = targetOf(n);
      if (target === null) partial = true;
      else if (target !== "seen") {
        // A parameter given a known value is known there. One given the env or a binding is not: under another
        // name the callee's binding calls are not recognised, so calls on it count as not seen.
        const given = new Set<string>();
        for (const [i, p] of target.params.entries()) {
          const arg: N | undefined = n.arguments[i];
          if (arg && arg.type !== "SpreadElement" && plain(arg)) for (const name of boundNames(p)) given.add(name);
        }
        follow(target, at ?? n.start, given);
      }
      // A same-file function handed over as a callback (`batch.messages.map(handle)`) runs too; like an inline
      // callback, its parameters get values from the call that runs it.
      for (const arg of n.arguments) {
        const ref = refOf(arg);
        if (ref) follow(ref, at ?? n.start, new Set(ref.params.flatMap(boundNames)));
      }
    }
  };
  visit(root, null, known);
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
  // The batch and the execution context come from the runtime; the env parameter is recognised on its own.
  const scope = reach(ctx, consumer, fn, notes, effectOf, new Set([consumer.params[0], consumer.params[2]].flatMap(boundNames)));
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
