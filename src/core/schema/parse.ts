import { isMap, isScalar, isSeq, LineCounter, parseDocument } from "yaml";
import type * as z from "zod";
import { didYouMean, FlareplanError } from "../errors.ts";
import type { ErrorInfo } from "./actions.ts";

/** Maps a value path to its 1-based source position, if known. */
export type PositionOf = (path: readonly PropertyKey[]) => { line: number; col: number } | null;

// Fields the tool computes. An agent that writes one gets E_DERIVED_FIELD, not a generic unknown-key error.
const DERIVED = new Set(["id", "revision", "parent_revision", "updated_at", "updated_by", "digest"]);

/**
 * Validates agent input. On failure throws FlareplanError whose `infos` hold one ErrorInfo per problem;
 * `path` is a JSON pointer, followed by " (file:line:col)" when `positions` locates it.
 */
export function parseInput<S extends z.ZodType>(schema: S, value: unknown, file: string, positions?: PositionOf): z.output<S> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const infos = r.error.issues.flatMap((issue) => toInfos(issue, value, (p) => locate(p, file, positions)));
  // A written derived field is reported first, so the error says "flareplan computes this" whatever else is wrong.
  infos.sort((a, b) => Number(b.code === "E_DERIVED_FIELD") - Number(a.code === "E_DERIVED_FIELD"));
  const [first, ...rest] = infos;
  if (!first) throw new FlareplanError("E_VALIDATION", {}); // zod always reports at least one issue
  throw new FlareplanError(first.code, first, rest);
}

function pointer(path: readonly PropertyKey[]): string {
  return path.map((p) => `/${String(p).replaceAll("~", "~0").replaceAll("/", "~1")}`).join("");
}

function locate(path: readonly PropertyKey[], file: string, positions?: PositionOf): string {
  // A missing field has no position; fall back to its nearest existing parent.
  for (let i = path.length; positions && i >= 0; i--) {
    const pos = positions(path.slice(0, i));
    if (pos) return [pointer(path), `(${file}:${pos.line}:${pos.col})`].filter(Boolean).join(" ");
  }
  return pointer(path);
}

function valueAt(value: unknown, path: readonly PropertyKey[]): unknown {
  let cur = value;
  for (const seg of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<PropertyKey, unknown>)[seg];
  }
  return cur;
}

// Short, safe rendering of the offending value: primitives as-is (clipped), containers by type only.
function describe(v: unknown): string {
  if (v === undefined) return "missing";
  if (v === null) return "null";
  if (typeof v === "string") return v.length > 80 ? `${v.slice(0, 77)}...` : v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return Array.isArray(v) ? "array" : typeof v;
}

const sizeUnit: Record<string, string> = { string: " characters", array: " items", set: " items", file: " bytes" };

function toInfos(issue: z.core.$ZodIssue, value: unknown, at: (path: readonly PropertyKey[]) => string): ErrorInfo[] {
  const got = describe(valueAt(value, issue.path));
  switch (issue.code) {
    case "unrecognized_keys":
      return issue.keys.map((k): ErrorInfo =>
        DERIVED.has(k)
          ? { code: "E_DERIVED_FIELD", path: at([...issue.path, k]), expected: "omit this field: flareplan computes it", got: k }
          : { code: "E_VALIDATION", path: at([...issue.path, k]), expected: "no such field", got: k },
      );
    case "invalid_value": {
      const allowed = issue.values.map(String);
      return [{ code: "E_VALIDATION", path: at(issue.path), expected: "one of the allowed values", got, allowed, did_you_mean: didYouMean(got, allowed) }];
    }
    case "invalid_union": {
      if ("options" in issue && Array.isArray(issue.options)) {
        // Discriminated union: the path already points at the discriminator field.
        const allowed = issue.options.map(String);
        return [{ code: "E_VALIDATION", path: at(issue.path), expected: "a known kind", got, allowed, did_you_mean: didYouMean(got, allowed) }];
      }
      // Union of single-key objects (predicates, evidence refs): offer the keys each branch requires.
      const allowed = [
        ...new Set(
          issue.errors.flatMap((branch) =>
            branch.filter((i) => i.code === "invalid_type" && i.path.length === 1 && valueAt(value, [...issue.path, ...i.path]) === undefined).map((i) => String(i.path[0])),
          ),
        ),
      ];
      // A derived key inside a union member: at the top only when no member accepts it; deeper, the member was
      // already chosen by the object's own key.
      const derived = new Map<string, ErrorInfo>();
      const rejectedByAll = (k: string) => issue.errors.every((b) => b.some((i) => i.code === "unrecognized_keys" && i.path.length === 0 && i.keys.includes(k)));
      for (const i of issue.errors.flat()) {
        if (i.code !== "unrecognized_keys") continue;
        for (const k of i.keys.filter((k) => DERIVED.has(k) && (i.path.length > 0 || rejectedByAll(k)))) {
          const path = at([...issue.path, ...i.path, k]);
          derived.set(path, { code: "E_DERIVED_FIELD", path, expected: "omit this field: flareplan computes it", got: k });
        }
      }
      const obj = valueAt(value, issue.path);
      const keys = (obj && typeof obj === "object" && !Array.isArray(obj) ? Object.keys(obj) : []).filter((k) => !(DERIVED.has(k) && rejectedByAll(k)));
      const info: ErrorInfo = { code: "E_VALIDATION", path: at(issue.path), expected: "one of the allowed shapes", got: keys.length > 0 ? keys.join(",") : got };
      if (allowed.length === 0) return [...derived.values(), info];
      return [...derived.values(), { ...info, expected: "an object with exactly one of the allowed keys", allowed, did_you_mean: [...new Set(keys.flatMap((k) => didYouMean(k, allowed)))] }];
    }
    case "invalid_type":
      return [{ code: "E_VALIDATION", path: at(issue.path), expected: issue.expected, got }];
    case "too_big":
    case "too_small": {
      const unit = sizeUnit[issue.origin] ?? "";
      const bound = issue.code === "too_big" ? `at most ${String(issue.maximum)}` : `at least ${String(issue.minimum)}`;
      const v = valueAt(value, issue.path);
      const size = typeof v === "string" || Array.isArray(v) ? `${v.length}${unit}` : got;
      return [{ code: "E_VALIDATION", path: at(issue.path), expected: `${bound}${unit}`, got: size }];
    }
    case "invalid_format": {
      const expected = "pattern" in issue && issue.pattern ? `matching ${String(issue.pattern)}` : "prefix" in issue ? `starting with ${String(issue.prefix)}` : issue.format;
      return [{ code: "E_VALIDATION", path: at(issue.path), expected, got }];
    }
    case "invalid_key":
      return [{ code: "E_VALIDATION", path: at(issue.path), expected: "a valid key", got: String(issue.path.at(-1) ?? "") }];
    case "custom":
      // Our own refinement messages; never third-party text.
      return [{ code: "E_VALIDATION", path: at(issue.path), expected: issue.message }];
    default:
      return [{ code: "E_VALIDATION", path: at(issue.path), expected: issue.code, got }];
  }
}

/**
 * Parses agent-written YAML with a position map for parseInput. Syntax errors keep only the
 * position and the parser's error code: the parser's messages quote source text.
 */
export function readYaml(text: string, file: string): { value: unknown; positions: PositionOf } {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, prettyErrors: false, uniqueKeys: true });
  const errorAt = (offset: number, code: string): ErrorInfo => {
    const p = lineCounter.linePos(offset);
    return { code: "E_VALIDATION", path: `(${file}:${p.line}:${p.col})`, expected: "valid YAML", got: code };
  };
  const [first, ...rest] = doc.errors.map((e) => errorAt(e.pos[0], e.code));
  if (first) throw new FlareplanError("E_VALIDATION", first, rest);
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 100 });
  } catch {
    throw new FlareplanError("E_VALIDATION", errorAt(0, "too_many_aliases"));
  }
  return { value, positions: (path) => position(doc.contents, path, lineCounter) };
}

function position(root: unknown, path: readonly PropertyKey[], lineCounter: LineCounter): { line: number; col: number } | null {
  let node = root;
  let range = (root as { range?: [number, number, number] } | null)?.range;
  for (const seg of path) {
    if (isMap(node)) {
      const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === String(seg));
      if (!pair) return null;
      // Point at the key: errors are about the field.
      range = (pair.key as { range?: [number, number, number] }).range;
      node = pair.value;
    } else if (isSeq(node)) {
      node = node.items[Number(seg)];
      range = (node as { range?: [number, number, number] } | undefined)?.range;
    } else {
      return null;
    }
  }
  if (!range) return null;
  const p = lineCounter.linePos(range[0]);
  return { line: p.line, col: p.col };
}
