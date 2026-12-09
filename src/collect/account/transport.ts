import type { OpName } from "../../core/schema/account.ts";

// How FlarePlan reads an account (spec §8.2): cf over an injected ExecFn, or recorded cf runs.

/**
 * Who cf is signed in as. Only the sign-in state and raw account IDs are kept, in memory: emails, account
 * names, scopes and settings are dropped while parsing. `reason` says why a sign-in was not confirmed.
 */
export interface Identity {
  authenticated: boolean;
  accounts: { id: string }[];
  /** digestText of the signed-in email (null for a sign-in without one), compared before and after listing (spec §8.2). */
  principal?: string | null;
  reason?: "not_signed_in" | "cf_failed" | "unexpected_output";
}

export interface PageParams {
  accountId: string;
  page?: number;
  perPage?: number;
  cursor?: string;
  target?: string;
  /** The per-call limit for this page; the transport's own limit when absent. */
  timeoutMs?: number;
}

/** The fields of cf's `result_info:` stderr line that decide completeness. */
export interface PageInfo {
  page?: number;
  per_page?: number;
  count?: number;
  total_pages?: number;
  total_count?: number;
  cursor?: string;
}

/** One cf call. `reason` is a FlarePlan reason code; cf's own error text is never kept. */
export type PageResult =
  | { kind: "ok"; items: unknown[]; info: PageInfo }
  | { kind: "denied" | "error" | "unsupported"; reason: string; errorCodes: number[] };

export interface Transport {
  kind: "cf" | "fixture";
  version(): Promise<string | null>;
  whoami(): Promise<Identity>;
  page(op: OpName, p: PageParams): Promise<PageResult>;
}
