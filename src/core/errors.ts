export const ERROR_CODES = [
  "E_BAD_ID",
  "E_BAD_KEY",
  "E_VALIDATION",
  "E_REVISION_CONFLICT",
  "E_STATE_ROOT",
  "E_SYMLINK",
  "E_OUT_OF_ROOT",
  "E_LOCKED",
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

export interface ErrorInfo {
  code: ErrorCode;
  path?: string;
  expected?: string;
  got?: string;
  allowed?: string[];
  did_you_mean?: string[];
}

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
