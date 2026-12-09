import { createHash } from "node:crypto";

export type Digest = `sha256:${string}`;

/** RFC 8785 style canonical JSON. Only JSON values: plain objects, arrays, strings, finite numbers, booleans, null. */
export function canonicalize(value: unknown): string {
  return write(value, new Set());
}

function write(v: unknown, ancestors: Set<object>): string {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError("canonicalize: non-finite number");
    return JSON.stringify(v);
  }
  if (typeof v !== "object") throw new TypeError(`canonicalize: unsupported ${typeof v}`);
  if (ancestors.has(v)) throw new TypeError("canonicalize: cycle");
  ancestors.add(v);
  try {
    if (Array.isArray(v)) {
      const items: string[] = [];
      // Index loop so holes and undefined elements throw instead of becoming null.
      for (let i = 0; i < v.length; i++) items.push(write(v[i], ancestors));
      return `[${items.join(",")}]`;
    }
    const proto: unknown = Object.getPrototypeOf(v);
    // A Map or Date would silently serialize as {} and make different inputs share a digest.
    if (proto !== Object.prototype && proto !== null) throw new TypeError("canonicalize: not a plain object");
    const obj = v as Record<string, unknown>;
    // Default sort compares UTF-16 code units, as RFC 8785 requires.
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${write(obj[k], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(v);
  }
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function digest(value: unknown): Digest {
  return `sha256:${sha256Hex(canonicalize(value))}`;
}

export function digestText(text: string): Digest {
  return `sha256:${sha256Hex(text)}`;
}

export function merkle(entries: ReadonlyArray<readonly [string, Digest]>): Digest {
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]![0] === sorted[i - 1]![0]) throw new TypeError(`merkle: duplicate key ${sorted[i]![0]}`);
  }
  return digest(sorted);
}
