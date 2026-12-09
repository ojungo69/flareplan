import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { digestText } from "../../core/canonical.ts";
import { FlareplanError } from "../../core/errors.ts";
import type { ExecFn } from "../../core/io.ts";
import type { OpName } from "../../core/schema/account.ts";
import { ALLOWLIST, type OpSpec } from "./allowlist.ts";
import type { Identity, PageInfo, PageResult, Transport } from "./transport.ts";

export interface CfOptions {
  cfPath?: string;
  /** `--profile <name>` on every call, from flareplan.yaml `accounts.<label>.cf_profile`. */
  profile?: string | null;
  /** Required: an empty private directory. cf loads cloudflare.config.ts and .env from its working directory (spec §14). */
  cwd: string;
  timeoutMs?: number;
}

type Run = Awaited<ReturnType<ExecFn>>;
type Obj = Record<string, unknown>;

// Cloudflare API codes for a credential that may not do this: 10000 "Authentication error", 9109 "Unauthorized".
const AUTH_CODES = new Set([10000, 9109]);
// A 401/403 only where the text says it is the HTTP status; a bare "403" may be anything (a delay, a count).
const AUTH_STATUS = /\b(?:status(?:\s*code)?|HTTP)["']?\s*[:=]?\s*40[13]\b/i;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// A cursor comes from cf's own output and goes back as an argument; it must never read as a flag.
const CURSOR = /^[A-Za-z0-9_.~+/=][A-Za-z0-9_.~+/=-]{0,1023}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const INFO_KEYS = ["page", "per_page", "count", "total_pages", "total_count"] as const;

const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const fail = (kind: "denied" | "error" | "unsupported", reason: string, errorCodes: number[] = []): PageResult => ({ kind, reason, errorCodes });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** API error codes in cf's error output (`[code: 10000]`, `"code": 10000`); the text itself is never kept. */
function errorCodes(text: string): number[] {
  return [...new Set([...text.matchAll(/\bcode\b["']?\s*[:=]?\s*(\d{3,6})\b/gi)].map((m) => Number(m[1])))].slice(0, 10);
}

/** stderr must be exactly one `result_info: {...}` line (whitespace allowed); anything else, nothing included, is null. */
function resultInfo(stderr: string): PageInfo | null {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  const m = lines.length === 1 ? /^result_info:\s*(\{.*\})$/.exec(lines[0]!) : null;
  const v = m ? parseJson(m[1]!) : undefined;
  if (!isObj(v)) return null;
  const info: PageInfo = {};
  for (const k of INFO_KEYS) {
    if (v[k] === undefined || v[k] === null) continue;
    if (!Number.isSafeInteger(v[k]) || (v[k] as number) < 0) return null;
    info[k] = v[k] as number;
  }
  if (v.cursor !== undefined && v.cursor !== null) {
    if (typeof v.cursor !== "string") return null;
    if (v.cursor !== "") info.cursor = v.cursor;
  }
  return info;
}

/** Strict reading of one listing call (spec §8.2): only exit 0, a JSON list and a clean stderr are "ok". */
function classify(run: Run | null, spec: OpSpec): PageResult {
  if (run === null) return fail("error", "cf_not_run");
  if (run.code === null) return fail("error", "timeout");
  if (run.code !== 0) {
    const codes = errorCodes(`${run.stderr}\n${run.stdout}`);
    const denied = codes.some((c) => AUTH_CODES.has(c)) || AUTH_STATUS.test(run.stderr);
    return denied ? fail("denied", "access_denied", codes) : fail("error", "exit_nonzero", codes);
  }
  if (run.stdout.trim() === "") return fail("unsupported", "empty_stdout");
  const v = parseJson(run.stdout);
  if (v === undefined) return fail("unsupported", "unparseable_stdout");
  const items = spec.listKey === undefined ? v : isObj(v) ? v[spec.listKey] : undefined;
  if (!Array.isArray(items)) return fail("unsupported", "unexpected_shape");
  // Every allowlisted listing prints result_info; without it nothing says whether more items exist.
  const info = resultInfo(run.stderr);
  if (info === null) return fail("unsupported", run.stderr.trim() === "" ? "missing_result_info" : "unexpected_stderr");
  return { kind: "ok", items, info };
}

function identityOf(run: Run | null): Identity {
  const unconfirmed = (reason: NonNullable<Identity["reason"]>): Identity => ({ authenticated: false, accounts: [], reason });
  if (run === null || run.code !== 0) return unconfirmed("cf_failed");
  const v = parseJson(run.stdout);
  if (!isObj(v) || typeof v.authenticated !== "boolean") return unconfirmed("unexpected_output");
  if (!v.authenticated || v.tokenValid === false) return unconfirmed("not_signed_in");
  if (!Array.isArray(v.accounts)) return unconfirmed("unexpected_output");
  const ids = v.accounts.map((a) => (isObj(a) && typeof a.id === "string" && ACCOUNT_ID.test(a.id) ? a.id : null));
  if (ids.includes(null)) return unconfirmed("unexpected_output");
  // The email only tells principals apart, so only its digest is kept, and only in memory.
  const principal = typeof v.email === "string" ? digestText(v.email) : null;
  return { authenticated: true, accounts: [...new Set(ids as string[])].map((id) => ({ id })), principal };
}

/**
 * cf through `exec`, without a shell, in the caller's empty private directory. Arguments come only from
 * ALLOWLIST; the account goes in the environment. Each call is limited to `timeoutMs`, or to the `timeoutMs`
 * paginate passes in a page's params. Unlike the plan's `cfTransport(exec, cfPath?)`, the directory is required:
 * without one cf would run wherever the caller runs, typically the repository.
 */
export function cfTransport(exec: ExecFn, options: CfOptions): Transport {
  const { cfPath = "cf", profile = null, cwd, timeoutMs = 30_000 }: Partial<CfOptions> = { ...options };
  if (typeof cwd !== "string" || !isAbsolute(cwd)) {
    throw new FlareplanError("E_NOT_ALLOWED", { path: "cwd", expected: "an absolute, empty private directory for cf (spec §14)" });
  }
  if (profile !== null && !PROFILE.test(profile)) {
    throw new FlareplanError("E_VALIDATION", { path: "flareplan.yaml", expected: `a cf_profile matching ${PROFILE.source}`, got: profile });
  }
  const profileArgs = profile === null ? [] : ["--profile", profile];
  const run = async (args: string[], accountId?: string, callTimeoutMs = timeoutMs): Promise<Run | null> => {
    // Nothing else from the user's environment: a CLOUDFLARE_API_TOKEN there would override the chosen profile.
    // Telemetry is off whatever cf's saved preference is: a read-only inspection sends nothing but its API calls.
    const env: Record<string, string> = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? homedir(), NO_COLOR: "1", DO_NOT_TRACK: "1", CF_SEND_TELEMETRY: "0" };
    if (accountId !== undefined) env.CLOUDFLARE_ACCOUNT_ID = accountId;
    try {
      return await exec(cfPath, args, { timeoutMs: callTimeoutMs, env, cwd });
    } catch {
      return null; // cf missing or not runnable; its error text is not kept
    }
  };
  return {
    kind: "cf",
    async version() {
      const r = await run(["--version"]);
      // Bounded: the version goes into Action params.
      return r?.code === 0 ? (/\b\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.]{1,32})?/.exec(r.stdout)?.[0] ?? null) : null;
    },
    async whoami() {
      return identityOf(await run(["auth", "whoami", ...profileArgs]));
    },
    async page(op: OpName, p) {
      if (!Object.hasOwn(ALLOWLIST, op)) throw new FlareplanError("E_NOT_ALLOWED", { got: op, allowed: Object.keys(ALLOWLIST) });
      const spec = ALLOWLIST[op];
      if (spec.argv === null) return fail("unsupported", "no_cf_command");
      if (p.cursor !== undefined && !CURSOR.test(p.cursor)) return fail("unsupported", "unsafe_cursor");
      return classify(await run([...spec.argv(p), ...profileArgs], p.accountId, p.timeoutMs), spec);
    },
  };
}
