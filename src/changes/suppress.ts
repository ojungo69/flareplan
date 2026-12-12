import { storedPath } from "../core/pinned-repo.ts";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod";
import { makeAction } from "../core/actions.ts";
import { type Digest, digestText, sha256Hex } from "../core/canonical.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { acquireLock } from "../core/lock.ts";
import { containsHomePath, readOrNull, rootModes, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { cleanStoredReason, type StoredReasonRedactOpts } from "../core/redact.ts";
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
export const Suppression = SuppressionBase.refine((s) => s.decision !== undefined || s.fact !== undefined, { message: "a decision or a fact" })
  .refine((s) => s.expires_at <= plusDays(day(s.created_at), MAX_SUPPRESS_DAYS), { message: `an end date within ${MAX_SUPPRESS_DAYS} days of created_at` })
  .refine((s) => s.until_fact_changes === undefined || s.fact === s.until_fact_changes.fact, { message: "until_fact_changes must match the suppressed fact" });
export type Suppression = z.infer<typeof SuppressionBase>;
const MAX_BYTES = 1024 * 1024;
const Store = z.object({ suppressions: z.array(Suppression) });
const Seal = z.strictObject({ current: DigestSchema.nullable(), pending: DigestSchema.optional() });

export function suppressionRecovery() {
  return makeAction("suppressions", {
    kind: "resolve_conflict", actor: "user", blocking: [FILE], template: "changes.suppressions-invalid", argv: [],
    options: [
      "For an unconfirmed file, preview it at your terminal with flareplan suppress migrate, using the same repository and state directory. Confirm the digest only after reviewing the entries.",
      "If the file or its private seal is damaged, restore the matching files from a trusted copy or remove the damaged files to leave notifications enabled.",
    ],
    doneWhen: "the suppression file is locally confirmed or removed",
  });
}

const invalid = (expected: string, got: string) => new FlareplanError("E_VALIDATION", { path: FILE, expected, got, fix: suppressionRecovery() });

function parseStore(text: string): Suppression[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalid("JSON", "invalid_json");
  }
  const result = Store.safeParse(value);
  if (!result.success) throw invalid("suppressions with valid targets, conditions and expiration dates", "bad_schema");
  return result.data.suppressions;
}

async function withStore<T>(root: StateRoot, use: (store: { path: string; sealPath: string; text: string | null; current: Digest | null }) => Promise<T>): Promise<T> {
  const name = `suppressions-${sha256Hex(storedPath(root.root))}`;
  const lock = `${name}.lock`;
  const release = await acquireLock(await safePath(root.privateDir, lock), 5_000, lock);
  try {
    const path = await safePath(root.root, FILE);
    const sealPath = await safePath(root.privateDir, `${name}.seal.json`);
    const text = await readOrNull(path, MAX_BYTES);
    const raw = await readOrNull(sealPath, 512);
    let seal: z.infer<typeof Seal> = { current: null };
    if (raw !== null) {
      try {
        seal = Seal.parse(JSON.parse(raw));
      } catch {
        throw invalid("a readable private suppression seal", "bad_seal");
      }
    }
    // An interrupted rename leaves either the old authorized body or the pending authorized body.
    // Settle on the one present. A failed seal cleanup still leaves a verifiable body.
    let current = seal.current;
    if (text === null) {
      // Deletion cancels authorization. Commit that before reporting an empty store.
      if (current !== null || seal.pending !== undefined) await writeSeal(sealPath, { current: null });
      current = null;
    } else if (seal.pending !== undefined) {
      const actual = digestText(text);
      if (actual === current || actual === seal.pending) {
        if (actual === seal.pending) current = seal.pending;
        await writeSeal(sealPath, { current }).catch(() => {});
      }
    }
    return await use({ path, sealPath, text, current });
  } finally {
    await release();
  }
}

const writeSeal = (path: string, seal: z.infer<typeof Seal>) => writeFileAtomic(path, JSON.stringify(seal), 0o600);

function readSealed(text: string | null, current: string | null): Suppression[] {
  if (text === null) return [];
  if (digestText(text) !== current) {
    throw current === null
      ? invalid("a locally confirmed suppression file; review it with `flareplan suppress migrate`", "unsealed")
      : invalid("the file last confirmed by `flareplan suppress`", "edited_by_hand");
  }
  return parseStore(text);
}

export async function readSuppressions(root: StateRoot): Promise<Suppression[]> {
  return withStore(root, async ({ text, current }) => readSealed(text, current));
}

/** A terminal can preview an unsealed file and authorize the exact text it reviewed. */
export async function migrateSuppressions(root: StateRoot, now: string, confirm?: string): Promise<{ digest: string; entries: Suppression[]; sealed: boolean }> {
  return withStore(root, async ({ sealPath, text, current }) => {
    if (text === null) throw new FlareplanError("E_NOT_FOUND", { path: FILE, expected: "an unsealed suppressions file" });
    const digest = digestText(text);
    const entries = parseStore(text);
    if (confirm !== undefined && confirm !== digest) throw invalid("the digest shown by `flareplan suppress migrate`", "digest_changed");
    if (current === digest) return { digest, entries, sealed: true };
    if (entries.some((entry) => Date.parse(entry.created_at) > Date.parse(now))) {
      throw invalid("suppression entries created no later than the review", "future_creation");
    }
    if (confirm === undefined) return { digest, entries, sealed: false };
    await writeSeal(sealPath, { current: digest });
    return { digest, entries, sealed: true };
  });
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
export async function addSuppression(root: StateRoot, input: SuppressInput, m: Model, now: string, redactOpts?: StoredReasonRedactOpts): Promise<Suppression> {
  const bad = (path: string, expected: string, got = "missing") => new FlareplanError("E_VALIDATION", { path, expected, got });
  const reason = cleanStoredReason(input.reason ?? "", redactOpts);
  if (!reason) throw bad("--reason", "a reason");
  if (containsHomePath(reason)) throw bad("--reason", "a reason without home-directory paths", "contains_home_path");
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
    reason,
    created_at: now,
    expires_at: input.until ?? cap,
    ...(input.untilFactChanges && fact ? { until_fact_changes: { fact: fact.id, digest: factDigest(fact) } } : {}),
  };
  const s = parseInput(Suppression, { id: `sup-${sha256Hex(JSON.stringify(body)).slice(0, 12)}`, ...body }, FILE);
  // Expired entries are dropped here, so the file stays under the read cap.
  await withStore(root, async ({ path, sealPath, text, current }) => {
    const all = readSealed(text, current).filter((x) => today <= x.expires_at);
    if (all.some((x) => x.id === s.id)) return;
    const next = `${JSON.stringify({ _generated: "GENERATED by flareplan; do not edit. Change via flareplan suppress add.", suppressions: [...all, s] }, null, 2)}\n`;
    if (Buffer.byteLength(next) > MAX_BYTES) throw bad("suppressions.json", `under ${MAX_BYTES} bytes`, "too_large");
    const modes = rootModes(root);
    await mkdir(dirname(path), { recursive: true, ...modes.dir });
    const pending = digestText(next);
    await writeSeal(sealPath, { current: text === null ? null : current, pending });
    await writeFileAtomic(path, next, modes.file);
    // Body publication is the commit point: pending + committed body is already active on next read.
    await writeSeal(sealPath, { current: pending }).catch(() => {});
  });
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
