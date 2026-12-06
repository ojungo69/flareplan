import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod";
import { sha256Hex } from "../core/canonical.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { DecId, Digest as DigestSchema, IsoDateTime, SfId } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import { parseInput } from "../core/schema/parse.ts";
import type { ChangeImpact, SourceFact } from "../core/schema/records.ts";
import { factDigest } from "./predicates.ts";

const day = (iso: string) => iso.slice(0, 10);
const plusDays = (d: string, n: number) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);

/** Nothing is permanent (spec §12): every suppression ends within this many days. */
export const MAX_SUPPRESS_DAYS = 90;
const FILE = "suppressions.json";

const SuppressionBase = z.strictObject({
  id: z.string().regex(/^sup-[0-9a-f]{12}$/),
  decision: DecId.optional(),
  fact: SfId.optional(),
  reason: z.string().min(1).max(500),
  created_at: IsoDateTime,
  /** Always set: a condition alone still ends at the 90-day cap. */
  expires_at: z.iso.date(),
  /** Ends early when the fact's digest is no longer the one recorded here ("until this fact changes again"). */
  until_fact_changes: z.strictObject({ fact: SfId, digest: DigestSchema }).optional(),
});
/** A suppression names a decision or a fact, and ends within MAX_SUPPRESS_DAYS of its creation: a hand-edited file gets the same checks as `suppress add`. */
export const Suppression = SuppressionBase.refine((s) => s.decision !== undefined || s.fact !== undefined, { message: "a decision or a fact" }).refine(
  (s) => s.expires_at <= plusDays(day(s.created_at), MAX_SUPPRESS_DAYS),
  { message: `an end date within ${MAX_SUPPRESS_DAYS} days of created_at` },
);
export type Suppression = z.infer<typeof SuppressionBase>;
const MAX_BYTES = 1024 * 1024;
const SEAL = "suppressions.sha256";
const Store = z.object({ suppressions: z.array(Suppression) });

export async function readSuppressions(root: StateRoot): Promise<Suppression[]> {
  let text: string;
  try {
    text = await readFileCapped(await safePath(root.root, FILE), MAX_BYTES);
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") return [];
    throw e;
  }
  // The seal sits in the per-user private dir and is written only by `suppress add` (a terminal), so a hand-edited file is refused, not trusted.
  let seal = "";
  try {
    seal = (await readFileCapped(await safePath(root.privateDir, SEAL), 128)).trim();
  } catch {
    // missing: refused below
  }
  if (seal !== sha256Hex(text)) throw new FlareplanError("E_VALIDATION", { path: FILE, expected: "the file as `flareplan suppress add` wrote it", got: "edited_by_hand" });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new FlareplanError("E_VALIDATION", { path: FILE, expected: "JSON", got: "invalid_json" });
  }
  return parseInput(Store, value, FILE).suppressions;
}

export interface SuppressInput {
  decision?: string;
  fact?: string;
  reason?: string;
  /** YYYY-MM-DD, at most 90 days ahead. */
  until?: string;
  untilFactChanges?: boolean;
}

/** Validates and stores one suppression. The caller has already required a terminal (suppress add is human-only). */
export async function addSuppression(root: StateRoot, input: SuppressInput, m: Model, now: string): Promise<Suppression> {
  const bad = (path: string, expected: string, got = "missing") => new FlareplanError("E_VALIDATION", { path, expected, got });
  if (!input.reason?.trim()) throw bad("--reason", "a reason");
  if (input.decision === undefined && input.fact === undefined) throw bad("argv", "--decision DEC-… or --fact SF-… to say what to silence");
  if (input.until === undefined && !input.untilFactChanges) throw bad("argv", "--until YYYY-MM-DD (within 90 days) or --until-fact-changes");
  if (input.decision !== undefined) {
    const ids = m.decisions.map((d) => d.id);
    if (!ids.includes(input.decision)) throw new FlareplanError("E_NOT_FOUND", { path: "--decision", expected: "an existing decision ID", allowed: ids, did_you_mean: didYouMean(input.decision.slice(0, 80), ids) });
  }
  let fact: SourceFact | undefined;
  if (input.fact !== undefined) {
    fact = m.facts.get(input.fact);
    if (!fact) throw new FlareplanError("E_NOT_FOUND", { path: "--fact", expected: "an existing fact ID", got: input.fact.slice(0, 80) });
  }
  if (input.untilFactChanges && !fact) throw bad("--until-fact-changes", "--fact SF-… naming the fact to watch", "no_fact");
  const today = day(now);
  const cap = plusDays(today, MAX_SUPPRESS_DAYS);
  if (input.until !== undefined && !(z.iso.date().safeParse(input.until).success && input.until > today && input.until <= cap)) {
    throw bad("--until", `a date after ${today} and no later than ${cap}`, input.until.slice(0, 40));
  }
  const body = {
    ...(input.decision === undefined ? {} : { decision: input.decision }),
    ...(input.fact === undefined ? {} : { fact: input.fact }),
    reason: input.reason.trim(),
    created_at: now,
    expires_at: input.until ?? cap,
    ...(input.untilFactChanges && fact ? { until_fact_changes: { fact: fact.id, digest: factDigest(fact) } } : {}),
  };
  const s = parseInput(Suppression, { id: `sup-${sha256Hex(JSON.stringify(body)).slice(0, 12)}`, ...body }, FILE);
  // Expired entries are dropped here, so the file stays under the read cap.
  const all = (await readSuppressions(root)).filter((x) => day(now) <= x.expires_at);
  if (!all.some((x) => x.id === s.id)) {
    const text = `${JSON.stringify({ _generated: "GENERATED by flareplan; do not edit. Change via flareplan suppress add.", suppressions: [...all, s] }, null, 2)}\n`;
    if (Buffer.byteLength(text) > MAX_BYTES) throw bad("suppressions.json", `under ${MAX_BYTES} bytes`, "too_large");
    const path = await safePath(root.root, FILE);
    await mkdir(dirname(path), { recursive: true });
    await writeFileAtomic(path, text);
    await writeFileAtomic(await safePath(root.privateDir, SEAL), sha256Hex(text), 0o600);
  }
  return s;
}

/** Whether an impact about `decision` with this trigger is silenced now. A suppression only mutes notification; the record is still written. */
export function isSuppressed(list: readonly Suppression[], decision: string, trigger: ChangeImpact["trigger"], m: Model, now: string): boolean {
  const today = day(now);
  return list.some((s) => {
    if (today > s.expires_at) return false;
    if (s.decision !== undefined && s.decision !== decision) return false;
    if (s.fact !== undefined && !("fact_changed" in trigger && trigger.fact_changed === s.fact)) return false;
    if (s.until_fact_changes) {
      const f = m.facts.get(s.until_fact_changes.fact);
      // A fact that is gone has changed.
      if (!f || factDigest(f) !== s.until_fact_changes.digest) return false;
    }
    return true;
  });
}
