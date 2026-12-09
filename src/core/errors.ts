// Type-only import: schema/actions.ts imports ERROR_CODES from here at runtime, so no runtime cycle.
import type { ErrorInfo } from "./schema/actions.ts";

export const ERROR_CODES = [
  "E_BAD_ID",
  "E_BAD_KEY",
  "E_VALIDATION",
  "E_REVISION_CONFLICT",
  "E_STATE_ROOT",
  "E_SYMLINK",
  "E_OUT_OF_ROOT",
  "E_LOCKED",
  "E_NOT_WRITABLE",
  "E_NOT_FOUND",
  "E_DERIVED_FIELD",
  "E_UNKNOWN_FACT",
  "E_FETCH_DENIED",
  "E_FETCH_FAILED",
  "E_QUOTE_NOT_FOUND",
  "E_NOT_ALLOWED",
  "E_NEEDS_TTY",
  "E_REMOTE_BINDING",
  "E_INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];


export class FlareplanError extends Error {
  readonly code: ErrorCode;
  /** The first problem. */
  readonly info: ErrorInfo;
  /** Every problem, `info` first. */
  readonly infos: readonly ErrorInfo[];

  constructor(code: ErrorCode, info: Omit<ErrorInfo, "code"> = {}, more: readonly ErrorInfo[] = []) {
    // The message is only the code: it may be printed, and must never carry third-party text.
    super(code);
    this.name = "FlareplanError";
    this.code = code;
    this.info = { code, ...info };
    this.infos = [this.info, ...more];
  }
}

export const EXIT = { complete: 0, fail: 1, usage: 2, conflict: 3, needs: 4, internal: 5 } as const;

/**
 * Exit code for a command that stops on this error. E_LOCKED counts as a conflict: another FlarePlan process holds the
 * lock, so retrying later can succeed. E_NOT_WRITABLE (the lock cannot be created at all) is a usage error: retrying
 * cannot help until the directory is writable.
 */
export function exitCodeFor(code: ErrorCode): number {
  if (code === "E_INTERNAL") return EXIT.internal;
  if (code === "E_REVISION_CONFLICT" || code === "E_LOCKED") return EXIT.conflict;
  return EXIT.usage;
}

/** Up to `max` candidates within a small edit distance of `got`, closest first. */
export function didYouMean(got: string, candidates: readonly string[], max = 3): string[] {
  const limit = Math.max(2, Math.floor(got.length / 3));
  return candidates
    .map((c) => [c, editDistance(got.toLowerCase(), c.toLowerCase())] as const)
    .filter(([, d]) => d <= limit)
    .sort((a, b) => a[1] - b[1])
    .slice(0, max)
    .map(([c]) => c);
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}
