import { findNodeAtLocation, getNodeValue, parseTree, printParseErrorCode, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import type { NotExaminedReason } from "../../core/schema/common.ts";
import { runConfigParser } from "../code/scan.ts";

type Seg = string | number;

/** What a reader found, before normalization. Error entries carry positions only, never source text. */
export interface RawConfigRead {
  value: unknown;
  lineOf(path: Seg[]): number | null;
  errors: { line: number; column: number; code: string }[];
  /** Non-literal parts, as runConfigParser reports them: `kept` lists the keys after a spread that stay certain. */
  dynamic: { path: string; line: number | null; kept?: string[] }[];
  /** Set when the file could not be read at all (cf config parser failed): the config is not examined, never guessed. */
  unreadable?: { reason: NotExaminedReason };
}

const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * `kv_namespaces[0].id`, `env["eu-west"].name`: the path form of the cf config parser (config-literal.ts), a dot for
 * an identifier key, a JSON string in brackets for any other, `[n]` for an index.
 */
export const pathKey = (path: Seg[]): string =>
  path.reduce<string>((s, p) => (typeof p === "number" ? `${s}[${p}]` : !IDENT.test(p) ? `${s}[${JSON.stringify(p)}]` : s === "" ? p : `${s}.${p}`), "");

export function parsePathKey(key: string): Seg[] {
  const out: Seg[] = [];
  for (const m of key.matchAll(/\[(\d+)\]|\[("(?:[^"\\]|\\.)*")\]|([^.[\]]+)/g)) {
    if (m[1] !== undefined) out.push(Number(m[1]));
    else if (m[2] !== undefined) {
      // The child writes the key with JSON.stringify; a key it did not write that way is kept as written.
      try {
        out.push(String(JSON.parse(m[2])));
      } catch {
        out.push(m[2]);
      }
    } else out.push(m[3] as string);
  }
  return out;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}

function position(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - (starts[lo] as number) + 1 };
}

export function readJsonc(text: string): RawConfigRead {
  const errs: ParseError[] = [];
  const tree = parseTree(text, errs, { allowTrailingComma: true });
  const starts = lineStarts(text);
  return {
    value: tree ? getNodeValue(tree) : undefined,
    lineOf: (path) => {
      const node = tree ? findNodeAtLocation(tree, path) : undefined;
      return node ? position(starts, node.offset).line : null;
    },
    errors: errs.map((e) => ({ ...position(starts, e.offset), code: printParseErrorCode(e.error) })),
    dynamic: [],
  };
}

interface TomlHeader {
  segs: Seg[];
  line: number; // 0-based index into the lines
  end: number; // index of the next header (exclusive)
}

const splitDotted = (s: string): string[] => [...s.matchAll(/"([^"]*)"|'([^']*)'|([^.\s]+)/g)].map((m) => m[1] ?? m[2] ?? (m[3] as string));
const sameSegs = (a: Seg[], b: Seg[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Whether each line starts inside a multi-line string ("""…""" or '''…'''): such a line is no key and no header. */
function inMultilineString(lines: string[]): boolean[] {
  let open: string | null = null;
  return lines.map((line) => {
    const inside = open !== null;
    for (let i = 0; i < line.length; ) {
      if (open !== null) {
        if (open === '"""' && line[i] === "\\") i += 2;
        else if (line.startsWith(open, i)) [open, i] = [null, i + 3];
        else i++;
      } else if (line[i] === "#") break;
      else if (line.startsWith('"""', i) || line.startsWith("'''", i)) [open, i] = [line.slice(i, i + 3), i + 3];
      else if (line[i] === '"' || line[i] === "'") {
        // A one-line string: skip to its closing quote (a basic string may escape one).
        const q = line[i];
        for (i++; i < line.length && line[i] !== q; i += q === '"' && line[i] === "\\" ? 2 : 1);
        i++;
      } else i++;
    }
    return inside;
  });
}

// shortcut: dotted keys on the left of `=`, multi-line values and sub-tables of array elements are not located; the
// nearest table header line is returned instead. Upgrade when a rule needs exact lines inside such tables.
function tomlLineOf(text: string): (path: Seg[]) => number | null {
  const lines = text.split(/\r?\n/);
  const inString = inMultilineString(lines);
  const headers: TomlHeader[] = [];
  const seen = new Map<string, number>();
  lines.forEach((l, i) => {
    if (inString[i]) return;
    const m = /^\s*(\[\[?)\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/.exec(l);
    if (!m) return;
    const segs: Seg[] = splitDotted(m[2] as string);
    if (m[1] === "[[") {
      const k = segs.join("\u0000");
      const n = seen.get(k) ?? 0;
      seen.set(k, n + 1);
      segs.push(n);
    }
    const prev = headers[headers.length - 1];
    if (prev) prev.end = i;
    headers.push({ segs, line: i, end: lines.length });
  });
  const keyLine = (from: number, to: number, key: Seg): number | null => {
    for (let i = from; i < to; i++) {
      if (inString[i]) continue;
      const m = /^\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*=/.exec(lines[i] as string);
      if (m && (m[1] ?? m[2] ?? m[3]) === String(key)) return i + 1;
    }
    return null;
  };
  return (path) => {
    for (let n = path.length; n >= 0; n--) {
      const prefix = path.slice(0, n);
      const h = n === 0 ? { line: -1, end: headers[0]?.line ?? lines.length } : headers.find((x) => sameSegs(x.segs, prefix));
      if (!h) continue;
      if (n === path.length) return n === 0 ? null : h.line + 1;
      const found = keyLine(h.line + 1, h.end, path[n] as Seg);
      if (found) return found;
      if (n > 0) return h.line + 1;
    }
    return null;
  };
}

export function readToml(text: string): RawConfigRead {
  try {
    return { value: parseToml(text), lineOf: tomlLineOf(text), errors: [], dynamic: [] };
  } catch (e) {
    // The parser's message quotes source text; only the position survives.
    const { line, column } = e as { line?: unknown; column?: unknown };
    return {
      value: undefined,
      lineOf: () => null,
      errors: [{ line: typeof line === "number" ? line : 1, column: typeof column === "number" ? column : 1, code: "toml_syntax" }],
      dynamic: [],
    };
  }
}

const TS_PARSE_TIMEOUT_MS = 10_000;

/** Reads cloudflare.config.ts through the parser child (spec §8.1). Never runs the file; a failure means "not examined". */
export async function readConfigTs(text: string, file = "cloudflare.config.ts"): Promise<RawConfigRead> {
  const unreadable = (reason: NotExaminedReason): RawConfigRead => ({ value: undefined, lineOf: () => null, errors: [], dynamic: [], unreadable: { reason } });
  let parsed;
  try {
    parsed = await runConfigParser({ path: file, text }, { timeoutMs: TS_PARSE_TIMEOUT_MS });
  } catch {
    return unreadable("parser_crash");
  }
  if (!parsed.ok) return unreadable(parsed.reason === "too_deep" ? "too_deep" : parsed.reason === "no_default_export" ? "unsupported_syntax" : "parser_crash");
  const lines = parsed.lines;
  // Own keys only: a config key named `constructor` must not find Object.prototype's.
  const lineOf = (path: Seg[]) => (Object.hasOwn(lines, pathKey(path)) ? (lines[pathKey(path)] ?? null) : null);
  return { value: parsed.value, lineOf, errors: [], dynamic: parsed.dynamic };
}
