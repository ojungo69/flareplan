import * as z from "zod";
import { ID_MAX, ID_RE, type IdKind, KEY_MAX, KEY_RE } from "../ids.ts";

// Status axes (spec §6.5). They are separate fields and are never merged into one score.
export const Status = z.enum(["pass", "fail", "unknown", "not_applicable"]);
export type Status = z.infer<typeof Status>;
export const Freshness = z.enum(["current", "stale", "conflict", "unavailable"]);
export type Freshness = z.infer<typeof Freshness>;
export const Provenance = z.enum(["documented", "observed", "inferred", "tested"]);
export type Provenance = z.infer<typeof Provenance>;
export const Severity = z.enum(["critical", "high", "medium", "low", "info"]);
export type Severity = z.infer<typeof Severity>;

// Runtime check is exactly /^sha256:[0-9a-f]{64}$/; the template literal types it like canonical.ts's Digest.
export const Digest = z.templateLiteral(["sha256:", z.string().regex(/^[0-9a-f]{64}$/)]);
export type Digest = z.infer<typeof Digest>;

/** UTC timestamp with a Z suffix, as produced by Date#toISOString. */
export const IsoDateTime = z.iso.datetime();
export type IsoDateTime = z.infer<typeof IsoDateTime>;

export const Key = z.string().max(KEY_MAX).regex(KEY_RE);
export type Key = z.infer<typeof Key>;

export function idOf(kind: IdKind) {
  return z.string().max(ID_MAX).regex(ID_RE).startsWith(`${kind}-`);
}
export const AnyId = z.string().max(ID_MAX).regex(ID_RE);
export const ReqId = idOf("REQ");
export const SfId = idOf("SF");
export const DecId = idOf("DEC");
export const OblId = idOf("OBL");
export const ImpId = idOf("IMP");
export const ActId = idOf("ACT");
export const SnapId = idOf("SNAP");
export const PktId = idOf("PKT");

export const RelPath = z
  .string()
  .min(1)
  .max(512)
  .refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), { message: "a relative path without .. segments" });
export type RelPath = z.infer<typeof RelPath>;

export const Loc = z.object({ file: RelPath, line: z.int().min(1), column: z.int().min(0) });
export type Loc = z.infer<typeof Loc>;

/**
 * Control (Cc), format (Cf: bidi, zero-width, soft hyphen, Unicode tag characters), unassigned (Cn), line/paragraph
 * separator and default-ignorable characters (variation selectors, Hangul fillers, U+034F: invisible, yet Mn or Lo)
 * (spec §13.2): never in output text or a code key. A class body for a RegExp with the `u` flag.
 */
export const UNSAFE_CHARS = "\\p{Cc}\\p{Cf}\\p{Cn}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}";

/**
 * `<kind>:<path>#<symbol>[~n]`, e.g. kv.read-then-write:src/booking.ts#claimSlot (spec §6.4).
 * Requirements and the ledger can contain legacy keys for paths the current scanner skips.
 */
export const CodeKey = z
  .string()
  .regex(new RegExp(`^[a-z0-9.-]+:[^#\\s${UNSAFE_CHARS}]+#[A-Za-z0-9_$<>~.-]+$`, "u"))
  .max(300);
export type CodeKey = z.infer<typeof CodeKey>;

/** The scanner excludes quotes and backticks so these keys can be pasted into single-quoted shell arguments. */
export const ScannedCodeKey = CodeKey.refine((key) => !/['`]/.test(key));

export const EvidenceRef = z.discriminatedUnion("type", [
  z.object({ type: z.literal("fact"), id: SfId }),
  z.object({ type: z.literal("code"), key: CodeKey }),
  z.object({ type: z.literal("observation"), snapshot: SnapId, resource: z.string().max(200) }),
  z.object({ type: z.literal("test"), obligation: OblId, run: Digest }),
  z.object({ type: z.literal("config"), file: RelPath, path: z.string().max(200), line: z.int().optional() }),
]);
export type EvidenceRef = z.infer<typeof EvidenceRef>;

export const NotExaminedReason = z.enum([
  "dynamic_import",
  "too_large",
  "too_deep",
  "parser_crash",
  "outside_root",
  "unsupported_syntax",
  "orm_or_dynamic_sql",
  "unknown_binding_kind",
  "not_configured",
  "other",
]);
export type NotExaminedReason = z.infer<typeof NotExaminedReason>;

export const Scope = z.object({
  examined: z.array(z.string().max(300)),
  not_examined: z.array(z.object({ item: z.string().max(300), reason: NotExaminedReason })),
});
export type Scope = z.infer<typeof Scope>;
