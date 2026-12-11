import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalize, type Digest, digest, sha256Hex } from "../core/canonical.ts";
import { legacyId, makeId } from "../core/ids.ts";
import { openLedger } from "../core/ledger.ts";
import { readOrNull, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { CodeKey, Status } from "../core/schema/common.ts";
import type { Predicate } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { ChangeImpact, CheckResult, Decision, SourceFact } from "../core/schema/records.ts";
import { codeWatchDigest, comparableCodeGlobBaseline, matchesCodeGlob, normalizeCodeGlob, normalizeCodePath } from "../protocol/code-watch.ts";
import { obligationCurrent } from "../rules/heuristic-support.ts";
import { absentWatchedPaths, currentDeps, factDigest, evaluateCondition, manualHoldsDigest, pathOfCodeDep } from "./predicates.ts";
import { isSuppressed, readSuppressions, type Suppression } from "./suppress.ts";

interface ImpactDigests {
  before: Digest | null;
  after: Digest | null;
}

interface Planned extends ImpactDigests {
  trigger: ChangeImpact["trigger"];
  /** For a manual condition, the candidate whose judgment this impact is (each candidate's judgment is its own). */
  candidate?: string;
  previous?: ImpactDigests[];
  reasons: string[];
  notify: boolean;
  occurrence?: number;
}

const clip = (s: string, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The recorded and current digest of what a predicate watches, for ChangeImpact.before/after. */
function digestsOf(
  p: Predicate,
  prev: Decision["deps"],
  cur: Decision["deps"],
  m: Model,
  exactPath = false,
  absent?: ReadonlySet<string>,
  obligationTests?: ReadonlySet<string>,
): ImpactDigests & Pick<Planned, "previous"> {
  if ("fact_changed" in p) return { before: prev.facts[p.fact_changed] ?? null, after: cur.facts[p.fact_changed] ?? null };
  if ("requirement_changed" in p) return { before: prev.requirements[p.requirement_changed] ?? null, after: cur.requirements[p.requirement_changed] ?? null };
  if ("code_changed" in p) {
    const normGlob = normalizeCodeGlob(p.code_changed);
    const matches = (path: string) => (exactPath ? normGlob !== null && normalizeCodePath(path) === normGlob : matchesCodeGlob(path, p.code_changed));
    const pick = (deps: Decision["deps"]) => Object.fromEntries(Object.entries(deps.code).filter(([key]) => matches(pathOfCodeDep(key))));
    const before = pick(prev);
    const after = pick(cur);
    if (!exactPath && prev.code_globs && Object.hasOwn(prev.code_globs, p.code_changed)) {
      const baseline = comparableCodeGlobBaseline(prev, p.code_changed);
      const scan = codeWatchDigest(m, p.code_changed);
      const combined = { before: digest({ scan: baseline, dependencies: before }), after: digest({ scan, dependencies: after }) };
      const edits = new Set<string>();
      const editedPaths = new Set<string>();
      const beforeByPath = new Map<string, Digest>();
      const scannedFiles = new Map(m.code.files.map((f) => [f.path, f.digest]));
      for (const [key, old] of Object.entries(before)) {
        const path = pathOfCodeDep(key);
        const normPath = normalizeCodePath(path) ?? path;
        beforeByPath.set(normPath, before[path] ?? before[normPath] ?? old);
        if (absent?.has(path) || absent?.has(normPath)) {
          edits.add(canonicalize([path, old, null]));
          editedPaths.add(normPath);
        } else if (!Object.hasOwn(after, key) && CodeKey.safeParse(key).success) {
          const scanned = scannedFiles.get(normPath);
          if (scanned !== undefined && scanned !== old) {
            edits.add(canonicalize([path, old, scanned]));
            editedPaths.add(normPath);
          }
        }
      }
      for (const [key, value] of Object.entries(after)) {
        const old = before[key];
        if (old === undefined || old === value) continue;
        const path = pathOfCodeDep(key);
        edits.add(canonicalize([path, old, value]));
        editedPaths.add(normalizeCodePath(path) ?? path);
      }
      if (baseline !== null && scan !== null) {
        // Restore the old content digests in the matching set. A remaining difference is independent evidence
        // of a membership change, and a missing dependency on an unchanged path is independent evidence too.
        const restored = Object.fromEntries(m.code.files.filter((f) => matches(f.path)).map((f) => [f.path, beforeByPath.get(f.path) ?? f.digest]));
        const missing = [...new Set([...(absent ?? [])].map((p) => normalizeCodePath(p) ?? p))].filter((path) => beforeByPath.has(path) && !Object.hasOwn(restored, path));
        const matchesBaseline = () => {
          if (digest(restored) === baseline) return true;
          if (missing.length === 0) return false;
          const withMissing = (excluded?: ReadonlySet<string>) => {
            const candidate = { ...restored };
            for (const path of missing) if (!excluded?.has(path)) candidate[path] = beforeByPath.get(path)!;
            return digest(candidate) === baseline;
          };
          if (prev.unscanned_code !== undefined) return withMissing(new Set(prev.unscanned_code.map((p) => normalizeCodePath(p) ?? p)));
          if (withMissing()) return true;
          const extra = obligationTests ? missing.filter((path) => obligationTests.has(path)) : [];
          if (extra.length > 0) {
            if (withMissing(new Set(extra))) return true;
            if (extra.length <= 8) {
              for (let mask = 1; mask < (1 << extra.length) - 1; mask++) {
                const excluded = new Set<string>();
                for (let i = 0; i < extra.length; i++) if (mask & (1 << i)) excluded.add(extra[i]!);
                if (withMissing(excluded)) return true;
              }
            }
          }
          if (missing.length <= 8) {
            for (let mask = 1; mask < (1 << missing.length) - 1; mask++) {
              const candidate = { ...restored };
              for (let i = 0; i < missing.length; i++) if (mask & (1 << i)) candidate[missing[i]!] = beforeByPath.get(missing[i]!)!;
              if (digest(candidate) === baseline) return true;
            }
          }
          return false;
        };
        const unverifiedMissing = Object.keys(before).some((key) => {
          const normPath = normalizeCodePath(pathOfCodeDep(key)) ?? pathOfCodeDep(key);
          if (Object.hasOwn(after, key) || editedPaths.has(normPath)) return false;
          return !(CodeKey.safeParse(key).success && scannedFiles.get(normPath) === before[key]);
        });
        if (!matchesBaseline() || unverifiedMissing) return combined;
      }
      const previous = [combined];
      // Older notices could include the same dependencies with no full-scan digest yet.
      if (scan !== null) previous.push({ before: combined.before, after: digest({ scan: null, dependencies: after }) });
      // Unchanged or unobserved files cannot affect the identity of an edit we already observed.
      return { before: combined.before, after: digest([...edits].sort()), previous };
    }
    return { before: digest(before), after: digest(after) };
  }
  if ("product_status" in p) {
    // The catalog status and the facts behind it: a later flip back to the same value with new evidence is a new impact.
    const product = m.catalog.products.find((x) => x.id === p.product_status.product);
    if (!product) return { before: null, after: null };
    const evidence = product.status.fact_ids.map((id) => [id, m.facts.get(id) ? factDigest(m.facts.get(id) as SourceFact) : null]);
    return { before: null, after: digest({ status: product.status.value, evidence }) };
  }
  return { before: null, after: null };
}

function sameTrigger(stored: ChangeImpact["trigger"], current: ChangeImpact["trigger"]): boolean {
  if ("rule_status_changed" in stored && stored.rule_status_changed.subject === undefined && "rule_status_changed" in current) {
    const { subject: _, ...transition } = current.rule_status_changed;
    // A subjectless record found under this subject's salted ID still identifies the same transition.
    return canonicalize(stored) === canonicalize({ rule_status_changed: transition });
  }
  return canonicalize(stored) === canonicalize(current);
}

const STATUS_FILE = "rule-status.json";
const statusKey = (rule: string, subject: string) => `${rule}\0${subject}`;
type StatusRecord = { status: CheckResult["status"]; n: number };

function parseStatusEntry(raw: unknown): StatusRecord | null {
  if (typeof raw === "string") {
    const status = Status.safeParse(raw).data;
    return status ? { status, n: 0 } : null;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { status?: unknown; n?: unknown };
    const status = Status.safeParse(obj.status).data;
    const n = typeof obj.n === "number" && Number.isSafeInteger(obj.n) && obj.n >= 0 ? obj.n : 0;
    return status ? { status, n } : null;
  }
  return null;
}

async function readStatuses(root: StateRoot): Promise<Record<string, StatusRecord> | null> {
  try {
    const raw = await readOrNull(await safePath(root.privateDir, STATUS_FILE), 4 * 1024 * 1024);
    if (raw === null) return null;
    const v: unknown = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const out: Record<string, StatusRecord> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      const parsed = parseStatusEntry(val);
      if (parsed) out[k] = parsed;
    }
    return out;
  } catch {
    // Missing or torn: this run becomes the baseline, as with the check cache. Never a reason to fail.
    return null;
  }
}

interface StatusChange { rule: string; from: CheckResult["status"]; to: CheckResult["status"]; after: Digest }

/**
 * Last status per rule and subject, kept in the private state dir so a status change can be told from "unchanged" (spec §7 step 5).
 * Reads only: the caller saves the new baseline after the impacts are written, so a failed run keeps the old one and the retry sees the change again.
 */
async function statusChanges(root: StateRoot, results: readonly CheckResult[], deferredRules?: ReadonlySet<string>): Promise<{ changed: Map<string, StatusChange[]>; save: () => Promise<void> }> {
  const prev = await readStatuses(root);
  const next: Record<string, StatusRecord> = {};
  if (prev && deferredRules && deferredRules.size > 0) {
    for (const [k, val] of Object.entries(prev)) {
      const ruleId = k.slice(0, k.indexOf("\0"));
      if (deferredRules.has(ruleId)) next[k] = val;
    }
  }
  const changed = new Map<string, StatusChange[]>();
  for (const r of results) {
    const k = statusKey(r.rule, r.subject);
    const before = prev?.[k];
    const transition = before !== undefined && before.status !== r.status;
    next[k] = { status: r.status, n: 0 };
    if (transition) {
      changed.set(r.subject, [...(changed.get(r.subject) ?? []), { rule: r.rule, from: before.status, to: r.status, after: r.inputs_digest }]);
    }
  }
  const save = async () => {
    if (JSON.stringify(prev) === JSON.stringify(next)) return;
    const path = await safePath(root.privateDir, STATUS_FILE);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFileAtomic(path, JSON.stringify(next), 0o600);
  };
  return { changed, save };
}

function verifyWith(d: Decision, p: ChangeImpact["trigger"], id: string, notify: boolean): string[] {
  const out = [`flareplan explain ${d.id}`];
  if ("fact_changed" in p) out.push(`flareplan facts show ${p.fact_changed}`);
  if ("code_changed" in p || "rule_status_changed" in p) out.push("flareplan check");
  return notify ? [...out, `flareplan change triage ${id} --verdict <still-valid|needs-redecision|dismissed>`] : out;
}

/**
 * Open impacts that should notify now. Suppressions are evaluated at read time so a suppression added after the
 * impact existed mutes it, and one that expired or whose fact changed again lets it resurface (spec §12).
 * An unreadable suppressions file is reported, never treated as "no suppressions" silently.
 */
export async function notifyingImpacts(root: StateRoot, m: Model, now: string): Promise<{ open: ChangeImpact[]; suppressionsInvalid: boolean }> {
  let list: Suppression[] = [];
  let suppressionsInvalid = false;
  try {
    list = await readSuppressions(root);
  } catch {
    suppressionsInvalid = true;
  }
  const all = await (await openLedger(root)).list("ChangeImpact");
  return { open: all.filter((i) => i.triage === "open" && i.notify && !isSuppressed(list, i.decision, i.trigger, m, now)), suppressionsInvalid };
}

/**
 * The subjects whose rule results a decision follows: a result is attached to it the way the MADR does
 * (report/madr.ts), by its own ID, its facts, requirements and code, and the code its requirements link.
 */
export function statusSubjects(d: Decision, m: Model): Set<string> {
  const reqCode = d.requirements.flatMap((id) => m.requirements.find((r) => r.id === id)?.input.links?.code ?? []);
  return new Set([d.id, ...Object.keys(d.deps.facts), ...d.requirements, ...Object.keys(d.deps.code), ...reqCode]);
}

/**
 * Compares every decision's recorded dependencies with the current ones and writes a ChangeImpact for each change
 * (spec §7 step 5, §12). A fired reconsider-when predicate notifies; a changed input that no predicate watches is
 * recorded without notifying. Predicates are re-checked on every run, whether or not a status changed. No semantic
 * judgement. Idempotent: an impact is keyed by decision, trigger and the digests, so the same change writes once.
 * Returns only the impacts written by this call.
 */
export async function computeImpacts(root: StateRoot, m: Model, now: string, results?: readonly CheckResult[], deferredRules?: ReadonlySet<string>): Promise<ChangeImpact[]> {
  const ledger = await openLedger(root);
  const existingImpacts = results ? await ledger.list("ChangeImpact") : [];
  const priorStatusExits = (decisionId: string, d: Decision, rule: string, subject: string, to: CheckResult["status"]): number => {
    let count = 0;
    for (const imp of existingImpacts) {
      if (imp.decision !== decisionId || !("rule_status_changed" in imp.trigger)) continue;
      const t = imp.trigger.rule_status_changed;
      if (t.rule !== rule || t.from !== to) continue;
      if (t.subject === subject || (t.subject === undefined && (subject === d.id || Object.hasOwn(d.deps.facts, subject)))) {
        count++;
      }
    }
    return count;
  };
  const status = results ? await statusChanges(root, results, deferredRules) : null;
  const statusChanged = status?.changed ?? new Map<string, StatusChange[]>();
  const written: ChangeImpact[] = [];
  for (const d of m.decisions) {
    if (d.status === "superseded" || d.status === "deprecated") continue;
    const cur = await currentDeps(root, d.deps, m);
    const absent = await absentWatchedPaths(root, d, cur, m);
    const obligationTests = new Set(d.obligations.flatMap((o) => (o.test?.file ? [normalizeCodeGlob(o.test.file) ?? o.test.file] : [])));
    const planned = new Map<string, Planned>();
    for (const ns of d.not_selected) {
      for (const p of ns.reconsider_when) {
        if (evaluateCondition(d, ns.candidate, p, d.deps, cur, m, absent, obligationTests) !== "fired") continue;
        // A manual condition is judged per candidate, so each candidate's judgment is its own impact.
        const key = "manual" in p ? `${canonicalize(p)}\0${ns.candidate}` : canonicalize(p);
        const hit = planned.get(key);
        if (hit) {
          if (!hit.reasons.includes(ns.reason)) hit.reasons.push(ns.reason);
        } else if ("manual" in p) {
          planned.set(key, { trigger: p, candidate: ns.candidate, before: null, after: manualHoldsDigest(d, ns.candidate, p.manual, m.now), reasons: [ns.reason], notify: true });
        } else {
          planned.set(key, { trigger: p, ...digestsOf(p, d.deps, cur, m, false, absent, obligationTests), reasons: [ns.reason], notify: true });
        }
      }
    }
    // Changed inputs that no fired predicate covers are still recorded, without notifying.
    const silent = (trigger: Predicate) => {
      const key = canonicalize(trigger);
      if (!planned.has(key)) planned.set(key, { trigger, ...digestsOf(trigger, d.deps, cur, m, true), reasons: [d.context], notify: false });
    };
    // A rule result whose status differs from the last run notifies, even when no predicate watches it (spec §7 step 5, §12).
    // Keep the old key for records written before the trigger carried its subject.
    for (const subject of statusSubjects(d, m)) {
      for (const c of statusChanged.get(subject) ?? []) {
        const transition = { rule: c.rule, from: c.from, to: c.to };
        const key = `${canonicalize({ rule_status_changed: transition })}\0${subject}`;
        const trigger = { rule_status_changed: { ...transition, subject } };
        const exits = priorStatusExits(d.id, d, c.rule, subject, c.to);
        planned.set(key, { trigger, before: null, after: c.after, reasons: [d.context], notify: true, occurrence: exits > 0 ? exits : undefined });
      }
    }
    for (const id of Object.keys(d.deps.facts)) if (d.deps.facts[id] !== cur.facts[id]) silent({ fact_changed: id });
    for (const id of Object.keys(d.deps.requirements)) if (d.deps.requirements[id] !== cur.requirements[id]) silent({ requirement_changed: id });
    const fired = [...planned.values()];
    const scannedFiles = new Map(m.code.files.map((f) => [f.path, f.digest]));
    const changedPaths = new Set(
      Object.keys(d.deps.code)
        .filter((k) => {
          if (d.deps.code[k] === cur.code[k]) return false;
          if (cur.code[k] === undefined && CodeKey.safeParse(k).success && scannedFiles.get(pathOfCodeDep(k)) === d.deps.code[k]) return false;
          return true;
        })
        .map(pathOfCodeDep),
    );
    for (const path of changedPaths) {
      const covered = fired.some((x) => "code_changed" in x.trigger && matchesCodeGlob(path, x.trigger.code_changed));
      if (!covered) silent({ code_changed: path });
    }

    impacts: for (const [key, pl] of planned) {
      // A silent record never shares an ID with the notifying one for the same change, or the notice would be skipped.
      const occurrence =
        pl.occurrence ??
        (pl.notify && "fact_changed" in pl.trigger ? m.facts.get(pl.trigger.fact_changed)?.freshness_episode?.recoveries : undefined);
      const idFromSalt = (salt: string) => makeId("IMP", sha256Hex(salt).slice(0, 12), salt);
      const saltFor = (k: string, { before, after }: ImpactDigests, silentSuffix: boolean) =>
        `${d.id}\0${k}\0${before}\0${after}${silentSuffix ? "\0silent" : ""}${occurrence ? `\0${occurrence}` : ""}`;
      const id = idFromSalt(saltFor(key, pl, !pl.notify));
      const legacyKeys = (): string[] => {
        if (!("rule_status_changed" in pl.trigger) || occurrence) return [];
        const { subject, ...transition } = pl.trigger.rule_status_changed;
        if (subject === d.id || (subject !== undefined && Object.hasOwn(d.deps.facts, subject))) {
          return [canonicalize({ rule_status_changed: transition })];
        }
        return [];
      };
      const matchesStored = (old: ChangeImpact | null, candidate: ImpactDigests) =>
        old?.decision === d.id &&
        old.before === candidate.before &&
        old.after === candidate.after &&
        old.notify === pl.notify &&
        sameTrigger(old.trigger, pl.trigger);
      for (const candidate of [pl, ...(pl.previous ?? [])]) {
        const currentId = idFromSalt(saltFor(key, candidate, !pl.notify));
        if (await ledger.read("ChangeImpact", currentId)) continue impacts;
        if (matchesStored(await ledger.read("ChangeImpact", legacyId(currentId)), candidate)) continue impacts;
        const altSalts: string[] = [];
        // Pre-a018e65 silent records did not append `\0silent`; pre-a018e65 status records omitted `\0${subject}`.
        if (!pl.notify) altSalts.push(saltFor(key, candidate, false));
        for (const oldKey of legacyKeys()) altSalts.push(saltFor(oldKey, candidate, !pl.notify));
        for (const salt of altSalts) {
          const altId = idFromSalt(salt);
          if (matchesStored(await ledger.read("ChangeImpact", altId), candidate)) continue impacts;
          if (matchesStored(await ledger.read("ChangeImpact", legacyId(altId)), candidate)) continue impacts;
        }
      }
      // The other candidates are what is left to weigh: for a manual condition, every candidate but the judged one
      // (another candidate with the same text has its own judgment and impact); otherwise those without this trigger.
      const others = d.not_selected
        .filter((ns) => (pl.candidate !== undefined ? ns.candidate !== pl.candidate : !ns.reconsider_when.some((p) => canonicalize(p) === canonicalize(pl.trigger))))
        .map((ns) => clip(`${ns.candidate}: ${ns.reason}`, 300));
      // Only a strong pass that still proves the current code is settled; a weak, stale or uncited pass is still a
      // concern, named as the report names it (report/madr.ts proofFreshness).
      const openObligations = d.obligations.flatMap((o) => {
        if (o.status === "waived") return [];
        if (o.status !== "passed") return [`${o.id}: ${o.status}`];
        if (o.strength !== "strong") return [`${o.id}: passed, ${o.strength}`];
        const fresh = obligationCurrent(m, d, o);
        if (fresh.current) return [];
        return [`${o.id}: passed, ${fresh.reason === "uncited" ? "uncited" : "stale"}`];
      });
      written.push(
        await ledger.write(
          "ChangeImpact",
          {
            id,
            decision: d.id,
            trigger: pl.trigger,
            before: pl.before,
            after: pl.after,
            previous_reason: clip(pl.reasons.join("\n")),
            remaining_concerns: [...others, ...openObligations],
            verify_with: verifyWith(d, pl.trigger, id, pl.notify),
            // Suppression is applied when impacts are listed, not here: a record is written once, a suppression can start or end later.
            notify: pl.notify,
            triage: "open",
          },
          { expectRevision: null, actor: "flareplan", now },
        ),
      );
    }
  }
  await status?.save();
  return written;
}
