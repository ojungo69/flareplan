import { sha256Hex } from "./canonical.ts";
import { FlareplanError } from "./errors.ts";

export const ID_RE = /^(REQ|SF|DEC|OBL|IMP|CAND|Q|ACT|SNAP|PKT)-[a-z0-9]+(-[a-z0-9]+){0,7}$/;
export const KEY_RE = /^[a-z0-9]+(-[a-z0-9]+){0,6}$/;
export const ID_MAX = 80;
export const KEY_MAX = 60;
// 32 bits: with ~100 same-kind IDs the chance of a collision is ~1e-6 (16 bits gave ~7%).
export const ID_SUFFIX_LEN = 8;
export const LEGACY_ID_SUFFIX_LEN = 4;
export type IdKind = "REQ" | "SF" | "DEC" | "OBL" | "IMP" | "CAND" | "Q" | "ACT" | "SNAP" | "PKT";

export function assertKey(key: string): string {
  if (key.length > KEY_MAX || !KEY_RE.test(key)) {
    throw new FlareplanError("E_BAD_KEY", { expected: `${KEY_RE.source} (at most ${KEY_MAX} chars)`, got: key });
  }
  return key;
}

export function assertId(id: string, kind?: IdKind): string {
  if (id.length > ID_MAX || !ID_RE.test(id) || (kind !== undefined && !id.startsWith(`${kind}-`))) {
    const shape = kind === undefined ? ID_RE.source : `${kind}-... matching ${ID_RE.source}`;
    throw new FlareplanError("E_BAD_ID", { expected: `${shape} (at most ${ID_MAX} chars)`, got: id });
  }
  return id;
}

// These IDs name agent-chosen keys directly; the others get a suffix so branches do not collide.
const BARE: ReadonlySet<IdKind> = new Set(["REQ", "Q", "CAND"]);

export function makeId(kind: IdKind, key: string, salt?: string): string {
  assertKey(key);
  const id = BARE.has(kind) ? `${kind}-${key}` : `${kind}-${key}-${sha256Hex(`${key}\0${salt ?? ""}`).slice(0, ID_SUFFIX_LEN)}`;
  return assertId(id, kind);
}

/** Lookup only: releases before the eight-character suffix used the first four characters of the same hash. */
export function legacyId(id: string): string {
  return id.slice(0, LEGACY_ID_SUFFIX_LEN - ID_SUFFIX_LEN);
}
