// Code mode of the parser child: one source file in, facts with stable keys out (spec §6.4, §8.1).
import { parseSync } from "oxc-parser";
import type { CodeFact } from "../../core/schema/code.ts";
import { bindingCall, type Ctx, type Draft, indexProgram, keyName, literalString, type N, type NotExamined, spot } from "./ast.ts";
import { d1Drafts, d1HandedOff, d1Statements } from "./patterns/d1.ts";
import { envUseDrafts, envUses } from "./patterns/env-use.ts";
import { doClassDrafts, fetchDrafts, handlerDrafts } from "./patterns/handlers.ts";
import { KV_METHODS, kvDrafts, kvOps } from "./patterns/kv.ts";
import { consumerDrafts, produceDrafts } from "./patterns/queue.ts";
import type { BindingKinds, ParsedFile, SourceFile } from "./scan.ts";

// Methods whose meaning depends on the binding's kind; on an untyped binding they are not examined.
const TYPED_METHODS = new Set([...KV_METHODS, "prepare", "batch", "exec", "send", "sendBatch"]);
// Mirrors CodeKey in core/schema/common.ts; the child stays free of zod to start fast.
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

/** Relative and package specifiers this file imports at run time; a computed dynamic import is reported. */
function importsOf(ctx: Ctx, notes: NotExamined): string[] {
  const out = new Set<string>();
  for (const n of ctx.nodes) {
    const typeOnly = n.importKind === "type" || n.exportKind === "type";
    if ((n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || (n.type === "ExportNamedDeclaration" && n.source)) && !typeOnly) {
      out.add(n.source.value);
    } else if (n.type === "ImportExpression") {
      const s = literalString(n.source);
      if (s === null) notes.push({ item: spot(ctx, n), reason: "dynamic_import" });
      else out.add(s);
    }
  }
  return [...out];
}

const stringish = (t: N | null | undefined): boolean =>
  !t ||
  t.type === "TSStringKeyword" ||
  t.type === "TSAnyKeyword" ||
  t.type === "TSUnknownKeyword" ||
  (t.type === "TSLiteralType" && typeof t.literal?.value === "string") ||
  (t.type === "TSUnionType" && t.types.some(stringish));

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
    const uses = envUses(ctx, notes);
    const ops = kvOps(ctx);
    const stmts = d1Statements(ctx, notes);
    d1HandedOff(ctx, notes);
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
    const imports = importsOf(ctx, notes);
    const notExamined = [...new Map(notes.map((x) => [`${x.reason}\0${x.item}`, x])).values()];
    return { path: file.path, ok: true, imports, facts, envMembers: envMembers(ctx), notExamined };
  } catch (e) {
    // A stack overflow means the tree was too deep to walk; anything else is a crash of this file's scan.
    return failed(e instanceof RangeError ? "too_deep" : "parser_crash");
  }
}
