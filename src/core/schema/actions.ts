import * as z from "zod";
import { ERROR_CODES } from "../errors.ts";
import { ActId, Provenance } from "./common.ts";

export const ActionKind = z.enum([
  "ask_user",
  "fill_requirement",
  "link_code",
  "fetch_source",
  "retry_with_quote",
  "run_obligation",
  "grant_permission",
  "confirm_account",
  "refresh_snapshot",
  "triage_change",
  "resolve_conflict",
  "review_decision",
]);
export type ActionKind = z.infer<typeof ActionKind>;

/** Built only from tool-owned templates; external text goes to Envelope.untrusted, never here (spec §13.2). */
export const Action = z.object({
  id: ActId,
  kind: ActionKind,
  actor: z.enum(["agent", "user", "either"]),
  blocking: z.array(z.string()),
  why: z.object({ template: z.string(), params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) }),
  do: z.object({
    argv: z.array(z.string()).refine((a) => a[0] === "flareplan", { message: 'argv[0] must be "flareplan"' }),
  }),
  options: z.array(z.string()).optional(),
  done_when: z.string(),
  attempts: z.int().min(0),
});
export type Action = z.infer<typeof Action>;

export const ErrorCode = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCode>;

/**
 * `path` is one of:
 * - for an invalid value inside an input: an RFC 6901 JSON pointer ("" = the whole document), followed by
 *   " (<file>:<line>:<col>)" only when parseInput was given a position map;
 * - for a YAML syntax error: only "(<file>:<line>:<col>)";
 * - for a whole-file or filesystem problem (ledger record, state root, symlink): the file path.
 * `got` carries the offending value or a short reason code such as "too_large", "missing" or "bad_schema".
 */
export const ErrorInfo = z.object({
  code: ErrorCode,
  path: z.string().optional(),
  expected: z.string().optional(),
  got: z.string().optional(),
  allowed: z.array(z.string()).optional(),
  did_you_mean: z.array(z.string()).optional(),
  fix: Action.optional(),
});
export type ErrorInfo = z.infer<typeof ErrorInfo>;

/** Fetched or external text, kept apart from tool-built fields. */
export const Untrusted = z.object({ source: z.string().max(200), provenance: Provenance, text: z.string().max(300) });
export type Untrusted = z.infer<typeof Untrusted>;

export const EnvelopeState = z.enum(["complete", "needs_input", "blocked_on_human", "failed"]);
export type EnvelopeState = z.infer<typeof EnvelopeState>;

export const Envelope = z.object({
  flareplan: z.string(),
  schema_version: z.literal(1),
  command: z.string(),
  ok: z.boolean(),
  state: EnvelopeState,
  done: z.boolean(),
  summary: z.string().max(300),
  results: z.array(z.unknown()),
  actions: z.array(Action),
  errors: z.array(ErrorInfo),
  untrusted: z.array(Untrusted),
});
export type Envelope = z.infer<typeof Envelope>;
