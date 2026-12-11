// Config mode of the parser child: the literal parts of cloudflare.config.ts, read without running it (spec §8.1).
import { parseSync } from "oxc-parser";
import { keyName, lineIndex, lineStartsOf, type N, unwrap } from "./ast.ts";
import type { ParsedConfig } from "./scan.ts";

const OMIT = Symbol("non-literal");
type Value = string | number | boolean | null | Value[] | { [key: string]: Value };

/** `a.b`, `a[0]`, `vars["MY-KEY"]`: dot for identifier keys, a JSON string in brackets for others. */
const child = (path: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/.test(key) ? (path === "" ? key : `${path}.${key}`) : `${path}[${JSON.stringify(key)}]`;

// The cf CLI's config package (developers.cloudflare.com/cf: `import { defineConfig } from "cf/config"`).
const CONFIG_PACKAGE = "cf/config";

/** Whether `local` names the defineConfig of the cf config package, imported as a value (renamed or not). */
const isDefineConfig = (program: N, local: string): boolean =>
  program.body.some(
    (s: N) =>
      s.type === "ImportDeclaration" &&
      s.source.value === CONFIG_PACKAGE &&
      s.importKind !== "type" &&
      s.specifiers.some((sp: N) => sp.type === "ImportSpecifier" && sp.importKind !== "type" && sp.local.name === local && (sp.imported.name ?? sp.imported.value) === "defineConfig"),
  );

function read(program: N, lineOf: (offset: number) => number): ParsedConfig {
  const decl = program.body.find((s: N) => s.type === "ExportDefaultDeclaration")?.declaration;
  const top = decl ? unwrap(decl) : null;
  const call = top?.type === "CallExpression" ? top : null;
  const callArg = call?.arguments[0] ? unwrap(call.arguments[0]) : null;
  const root = top?.type === "ObjectExpression" ? top : callArg?.type === "ObjectExpression" ? callArg : null;
  if (!root) return { ok: false, reason: "no_default_export", value: null, dynamic: [], lines: {} };

  const dynamic: ParsedConfig["dynamic"] = [];
  // Only the cf config package's `defineConfig(<object>)` passes the object through as written (spec §8.1). Any
  // other call (a same-named helper too), or more arguments, can change every key: the literal parts stay in
  // `value`, and the root is listed as unknown.
  const callee = call ? unwrap(call.callee) : null;
  if (call && !(callee?.type === "Identifier" && isDefineConfig(program, callee.name) && call.arguments.length === 1)) {
    dynamic.push({ path: "", line: lineOf(call.start) });
  }
  const lines: ParsedConfig["lines"] = Object.create(null);
  const unknown = (path: string | null, n: N, kept?: string[]): typeof OMIT => {
    if (path !== null) dynamic.push({ path, line: lineOf(n.start), ...(kept ? { kept } : {}) });
    return OMIT;
  };
  const literal = (node: N, path: string | null): Value | typeof OMIT => {
    const v = valueOf(unwrap(node), path);
    if (v !== OMIT && path) lines[path] = lineOf(unwrap(node).start);
    return v;
  };
  const arrayValue = (n: N, path: string | null): Value[] => {
    // The normalizer checks discarded literals for home paths before clearing the array. A spread gives none of
    // its contents a usable index, so no source paths or line numbers are recorded inside it.
    const spread = n.elements.some((e: N | null) => e?.type === "SpreadElement");
    if (spread) unknown(path, n);
    return n.elements.map((e: N | null, i: number) => {
      const elementPath = spread || path === null ? null : `${path}[${i}]`;
      const v = e ? literal(e, elementPath) : unknown(elementPath, n);
      // Kept as null so later elements keep their index; the dynamic entry says it is not a value.
      return v === OMIT ? null : v;
    });
  };
  const objectValue = (n: N, path: string | null): Value => {
    const props: N[] = n.properties;
    const nameOf = (p: N) => p.type === "Property" ? keyName(p.key, p.computed) : null;
    const prototype = (p: N) => nameOf(p) === "__proto__" && !p.computed && !p.shorthand && !p.method && p.kind === "init";
    const counts = new Map<string, number>();
    for (const p of props) {
      const k = nameOf(p);
      if (k !== null && !prototype(p)) counts.set(k, (counts.get(k) ?? 0) + 1);
    }
    const plainKey = (p: N, k: string | null): k is string => k !== null && counts.get(k) === 1 && p.kind === "init" && !p.method && !prototype(p);
    // Later properties win in JavaScript: a key written after the last spread or computed key is certain whatever
    // those hold, so it is kept; every other key of this object stays unknown.
    const kept = props.slice(props.findLastIndex((p) => nameOf(p) === null) + 1).flatMap((p) => {
      const k = nameOf(p);
      return plainKey(p, k) ? [k] : [];
    });
    const entries = props.flatMap((p): [string, Value][] => {
      const k = nameOf(p);
      if (k === null) {
        unknown(path, p, kept);
        return [];
      }
      // A prototype may supply inherited keys but cannot replace own keys.
      if (prototype(p)) {
        const v = unwrap(p.value);
        if (v.type !== "Literal" || v.regex) unknown(path, p, kept);
        return [];
      }
      const keyPath = path === null ? null : child(path, k);
      if (!plainKey(p, k)) {
        unknown(keyPath, p);
        return [];
      }
      const v = literal(p.value, keyPath);
      return v === OMIT ? [] : [[k, v]];
    });
    return Object.fromEntries(entries);
  };
  const valueOf = (n: N, path: string | null): Value | typeof OMIT => {
    if (n.type === "Literal") {
      const v: unknown = n.value;
      return n.regex || typeof v === "bigint" ? unknown(path, n) : (v as Value);
    }
    if (n.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis[0]?.value.cooked ?? unknown(path, n);
    if (n.type === "UnaryExpression" && n.operator === "-" && unwrap(n.argument).type === "Literal" && typeof unwrap(n.argument).value === "number") {
      return -unwrap(n.argument).value;
    }
    if (n.type === "ArrayExpression") return arrayValue(n, path);
    if (n.type === "ObjectExpression") return objectValue(n, path);
    return unknown(path, n);
  };
  const value = literal(root, "");
  return { ok: true, value: value === OMIT ? {} : value, dynamic, lines };
}

export function analyzeConfig(file: { path: string; text: string }): ParsedConfig {
  const failed = (reason?: ParsedConfig["reason"]): ParsedConfig => ({ ok: false, ...(reason ? { reason } : {}), value: null, dynamic: [], lines: {} });
  try {
    const parsed = parseSync(file.path, file.text, { lang: "ts", sourceType: "module", preserveParens: false });
    // Parser messages quote the source, so only the fact that it failed leaves this process.
    if (parsed.errors.some((e) => String(e.severity) === "Error")) return failed();
    const starts = lineStartsOf(file.text);
    return read(parsed.program as unknown as N, (offset) => lineIndex(starts, offset) + 1);
  } catch (e) {
    return failed(e instanceof RangeError ? "too_deep" : "parser_crash");
  }
}
