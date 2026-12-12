import { lstat } from "node:fs/promises";
import { isFileNotExamined } from "../collect/code/walk.ts";
import { makeAction, reviewSourceAction } from "../core/actions.ts";
import { type Digest, digest, digestText } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot } from "../core/paths.ts";
import { CodeKey } from "../core/schema/common.ts";
import type { Predicate } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision, DecisionDeps, SourceFact } from "../core/schema/records.ts";
import { currentEvidence } from "../discover/catalog.ts";
import { allowedCodeGlob, codeWatchDigest, comparableCodeGlobBaseline, entrypointLimitsWatch, inventoryLimitsWatch, matchesCodeGlob, normalizeCodeGlob, normalizeCodePath } from "../protocol/code-watch.ts";

// The signature is the contract that explain and check --full call (spec §7.1).
export type PredicateStatus = "fired" | "not_fired" | "not_evaluated";

/** A fact "changes" when its quote or context changes, not when its review state does (same formula as review.ts). */
export const factDigest = (f: SourceFact): Digest => digest({ quote: f.quote_digest, context: f.context_digest });

/** The file path a code dependency names: a code key `kind:path#fn` or a plain relative path. */
export const pathOfCodeDep = (key: string): string => (CodeKey.safeParse(key).success ? key.slice(key.indexOf(":") + 1, key.lastIndexOf("#")) : key);

// An input that cannot be compared is never "unchanged": a missing baseline is not_evaluated, a missing current value is a change.
const compare = (before: Digest | undefined, after: Digest | undefined): PredicateStatus =>
  before === undefined ? "not_evaluated" : before === after ? "not_fired" : "fired";

function codeMatches(glob: string, deps: DecisionDeps): string[] {
  try {
    return Object.keys(deps.code).filter((k) => matchesCodeGlob(pathOfCodeDep(k), glob));
  } catch {
    return [];
  }
}

/** The digest a person's judgment of a manual condition is keyed by: its text, so an edited condition is judged again. */
export const conditionDigest = (text: string): Digest => digest({ manual: text });

/**
 * A manual reconsider-when condition, as a person judged it with `decision judge` (decision 1 of
 * docs/superpowers/specs/2026-12-10-decisions.md): fired while a "holds" judgment of this candidate and this exact text
 * is valid, not_fired while a "does_not_hold" one is, and not_evaluated otherwise.
 */
export function manualConditionStatus(d: Pick<Decision, "condition_reviews">, candidate: string, text: string, now: string): PredicateStatus {
  const want = conditionDigest(text);
  const r = (d.condition_reviews ?? []).find((c) => c.candidate === candidate && c.condition_digest === want);
  if (!r || now.slice(0, 10) > r.valid_until) return "not_evaluated";
  return r.verdict === "holds" ? "fired" : "not_fired";
}

/**
 * The valid "holds" judgment of one candidate's manual condition, as a digest for change impacts, or null when there is
 * none. Each candidate's judgment is its own impact, and a new holds judgment gives a new digest, so it is recorded as a
 * new impact even after an earlier one was triaged.
 */
export function manualHoldsDigest(d: Pick<Decision, "condition_reviews">, candidate: string, text: string, now: string): Digest | null {
  const want = conditionDigest(text);
  const r = (d.condition_reviews ?? []).find((c) => c.candidate === candidate && c.condition_digest === want);
  return r?.verdict === "holds" && now.slice(0, 10) <= r.valid_until ? digest({ candidate, judged_at: r.judged_at }) : null;
}

/**
 * The judgments still worth keeping when a decision is written again: one per condition the decision still has (same
 * candidate, same text), and only those valid today. `decision judge` and `review` both keep exactly these.
 */
export function keptConditionReviews(d: Pick<Decision, "condition_reviews">, notSelected: Decision["not_selected"], now: string): NonNullable<Decision["condition_reviews"]> {
  const today = now.slice(0, 10);
  const current = new Set(notSelected.flatMap((n) => n.reconsider_when.flatMap((p) => ("manual" in p ? [`${n.candidate}\0${conditionDigest(p.manual)}`] : []))));
  return (d.condition_reviews ?? []).filter((r) => current.has(`${r.candidate}\0${r.condition_digest}`) && today <= r.valid_until);
}

/** evaluatePredicate for a reconsider-when condition of `candidate` in `d`, with manual conditions read from its judgments. */
export function evaluateCondition(
  d: Decision,
  candidate: string,
  p: Predicate,
  prev: DecisionDeps,
  cur: DecisionDeps,
  m: Model,
  absent?: ReadonlySet<string>,
  obligationTests?: ReadonlySet<string>,
): PredicateStatus {
  return "manual" in p ? manualConditionStatus(d, candidate, p.manual, m.now) : evaluatePredicate(p, prev, cur, m, absent, obligationTests);
}

export function evaluatePredicate(
  p: Predicate,
  prev: DecisionDeps,
  cur: DecisionDeps,
  m: Model,
  absent?: ReadonlySet<string>,
  obligationTests?: ReadonlySet<string>,
): PredicateStatus {
  if ("fact_changed" in p) {
    const s = compare(prev.facts[p.fact_changed], cur.facts[p.fact_changed]);
    if (s === "not_evaluated") return s;
    // A fact ID binds its URL and quote (src/collect/sources/facts.ts), so a changed digest under one ID means the
    // context around the quote moved or the quote left the page. Spec §8.3: a context-only change keeps the fact
    // current with needs_review and does not notify (impact.ts still records it silently). Freshness comes first,
    // because a fact that went stale or into conflict keeps its digests: an unreachable page proves nothing either
    // way, and a stale or conflicting fact fires.
    const f = m.facts.get(p.fact_changed);
    if (f?.freshness === "unavailable") return "not_evaluated";
    if (f && f.freshness !== "current") return "fired";
    return f ? "not_fired" : s;
  }
  if ("requirement_changed" in p) return compare(prev.requirements[p.requirement_changed], cur.requirements[p.requirement_changed]);
  if ("code_changed" in p) {
    const norm = normalizeCodeGlob(p.code_changed);
    if (norm === null || !allowedCodeGlob(norm)) return "not_evaluated";
    const keys = codeMatches(p.code_changed, prev);
    const scannedFiles = new Map(m.code.files.map((f) => [f.path, f.digest]));
    // A CodeKey that disappeared from a file whose digest changed is an observed file change, even under a partial scan.
    // A CodeKey that disappeared only because config stopped declaring a binding keeps the same file digest and is not a code edit.
    const observedCodeFileChanged = (key: string): boolean => {
      if (cur.code[key] !== undefined || !CodeKey.safeParse(key).success) return false;
      const scanned = scannedFiles.get(pathOfCodeDep(key));
      return scanned !== undefined && scanned !== prev.code[key];
    };
    const observedCodeFileUnchanged = (key: string): boolean => {
      if (cur.code[key] !== undefined || !CodeKey.safeParse(key).success) return false;
      const scanned = scannedFiles.get(pathOfCodeDep(key));
      return scanned !== undefined && scanned === prev.code[key];
    };
    const observedChange = () =>
      keys.some((key) => {
        if (cur.code[key] !== undefined) return prev.code[key] !== cur.code[key];
        return Boolean(absent?.has(pathOfCodeDep(key))) || observedCodeFileChanged(key);
      });
    // Missing current digest without confirmed ENOENT or scanned file observation leaves the file's state unknown.
    const hasUnverified = () =>
      keys.some((key) => cur.code[key] === undefined && !absent?.has(pathOfCodeDep(key)) && !observedCodeFileChanged(key) && !observedCodeFileUnchanged(key));
    const exactPath = !/[*?[\\]/.test(norm);
    if (observedChange()) return "fired";
    const scannedBaseline =
      prev.code_globs !== undefined &&
      Object.hasOwn(prev.code_globs, p.code_changed) &&
      prev.code_globs[p.code_changed] !== null &&
      prev.code_globs[p.code_changed] !== digest({});
    const individuallyTracked = !scannedBaseline || Boolean(obligationTests?.has(norm));
    if (exactPath && keys.length > 0 && (!entrypointLimitsWatch(m, p.code_changed) || individuallyTracked)) {
      return hasUnverified() ? "not_evaluated" : "not_fired";
    }
    if (prev.code_globs && Object.hasOwn(prev.code_globs, p.code_changed)) {
      const before = comparableCodeGlobBaseline(prev, p.code_changed);
      const after = codeWatchDigest(m, p.code_changed);
      // Recorded dependencies also include files outside the source scan, such as a registered test.
      if (before == null || after === null) return "not_evaluated";
      if (before !== after) return "fired";
      return hasUnverified() ? "not_evaluated" : "not_fired";
    }
    // Older records can compare recorded files. A new matching path has no known baseline.
    if (entrypointLimitsWatch(m, p.code_changed) || inventoryLimitsWatch(m, p.code_changed)) return "not_evaluated";
    if (m.code.scope.not_examined.length > 0 || hasUnverified()) return "not_evaluated";
    const known = new Set(keys.map((k) => normalizeCodePath(pathOfCodeDep(k)) ?? pathOfCodeDep(k)));
    return keys.length === 0 || m.code.files.some((f) => !known.has(f.path) && matchesCodeGlob(f.path, p.code_changed)) ? "not_evaluated" : "not_fired";
  }
  if ("after" in p) return m.now.slice(0, 10) > p.after ? "fired" : "not_fired";
  if ("product_status" in p) {
    const product = m.catalog.products.find((x) => x.id === p.product_status.product);
    // The catalog has no "deprecated" state and "unknown" is no evidence: neither may read as "not fired".
    if (!product || product.status.value === "unknown" || p.product_status.is === "deprecated" || !currentEvidence(product.status, m.facts)) return "not_evaluated";
    return product.status.value === p.product_status.is ? "fired" : "not_fired";
  }
  // usage_over and plan_is are accepted but never judged (spec §7.1); manual is judged by a person (evaluateCondition).
  return "not_evaluated";
}

function stageFactActions(d: Decision, f: SourceFact): CheckResult["actions"] {
  const blocking = [d.id, f.id];
  if (f.freshness === "conflict") {
    return [makeAction(`stage-conflict:${f.id}`, {
      kind: "resolve_conflict", actor: "user", blocking, template: "product_status_conflict", params: { fact: f.id },
      argv: ["facts", "resolve", "<fact to keep>", "--reason", "<why>"],
      doneWhen: `A person resolves the conflicting sources for ${f.id}. If the stage citation is set aside, revise the condition.`,
    })];
  }
  if (f.freshness !== "current") {
    return [makeAction(`changes.refresh:${f.id}`, {
      kind: "fetch_source", actor: "either", blocking, template: "fact_not_current", params: { fact: f.id },
      argv: ["changes", "--refresh-sources"],
      doneWhen: `The stage citation ${f.id} is current or the decision replaces this watch with a manual condition.`,
    })];
  }
  return f.needs_review ? [reviewSourceAction(f.id, blocking)] : [];
}

/** A condition can rely on a catalog citation that no claim in this decision cites (decision 42). */
export function productStatusGaps(d: Decision, m: Model): CheckResult[] {
  if (d.status === "superseded" || d.status === "deprecated") return [];
  const gaps: CheckResult[] = [];
  for (const [index, p] of d.not_selected.flatMap(n => n.reconsider_when).entries()) {
    if (!("product_status" in p) || evaluatePredicate(p, d.deps, d.deps, m) !== "not_evaluated") continue;
    const status = m.catalog.products.find(x => x.id === p.product_status.product)?.status;
    const ids = status?.fact_ids ?? [];
    const facts = ids.map(id => m.facts.get(id));
    const subject = `${d.id}#reconsider_when[${index}]`;
    const actions: CheckResult["actions"] = [];
    if (p.product_status.is === "deprecated" || status?.value === "unknown" || !ids.length || facts.some(f => !f || f.retired || f.set_aside)) {
      actions.push(makeAction(subject, {
        kind: "resolve_conflict", actor: "agent", blocking: [d.id], template: "product_status_unsupported",
        params: { existing: d.id, expect_revision: d.revision, watch_index: index },
        argv: ["review", "<proposal.json>"],
        doneWhen: `Update ${d.id} and review the proposal with this product_status condition replaced by a supported stage with active evidence or a manual condition.`,
      }));
    } else {
      actions.push(...facts.flatMap(f => f ? stageFactActions(d, f) : []));
    }
    gaps.push({
      rule: "check.product-status", rule_version: 1, rule_kind: "deterministic", subject, status: "unknown",
      freshness: !ids.length || facts.includes(undefined) ? "unavailable" : facts.find(f => f?.freshness !== "current")?.freshness ?? "current",
      provenance: "documented", severity: "medium", message: "This product_status condition has no supported stage with current, active and reviewed evidence.",
      evidence: ids.map(id => ({ type: "fact", id })), scope: { examined: [subject, ...ids], not_examined: [] },
      inputs_digest: digest({ condition: p, status, facts: facts.map(f => f?.revision ?? null) }), reused: false, actions,
    });
  }
  return gaps;
}

/** Paths among `paths` confirmed deleted on disk (ENOENT), never treating unreadable/unscanned files as deleted. */
export async function confirmedAbsentPaths(root: StateRoot, m: Model, paths: Iterable<string>): Promise<Set<string>> {
  const absent = new Set<string>();
  const unique = new Set(paths);
  if (unique.size === 0) return absent;
  const scanned = new Set(m.code.files.map((f) => f.path));
  const skipped = (path: string) =>
    scanned.has(normalizeCodePath(path) ?? path) || isFileNotExamined(m.code, path, { skipNotConfigured: true, skipWalkCap: true, skipUnresolvedEntrypoint: true });
  for (const path of unique) {
    if (skipped(path)) continue;
    try {
      await lstat(await safePath(root.repo, path));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") absent.add(path);
    }
  }
  return absent;
}

/** Check missing watched dependencies without treating an unreadable or unscanned file as deleted. */
export async function absentWatchedPaths(root: StateRoot, d: Decision, cur: DecisionDeps, m: Model): Promise<Set<string>> {
  const paths = new Set<string>();
  for (const { reconsider_when } of d.not_selected) {
    for (const p of reconsider_when) {
      if (!("code_changed" in p)) continue;
      for (const key of codeMatches(p.code_changed, d.deps)) {
        if (cur.code[key] === undefined) paths.add(pathOfCodeDep(key));
      }
    }
  }
  return confirmedAbsentPaths(root, m, paths);
}

/** Recomputes a decision's recorded dependencies from the current model; a dependency that is gone is left out. */
export async function currentDeps(root: StateRoot, prev: DecisionDeps, m: Model): Promise<DecisionDeps> {
  const requirements: Record<string, Digest> = {};
  for (const id of Object.keys(prev.requirements)) {
    const r = m.requirements.find((x) => x.id === id);
    if (r) requirements[id] = r.digest;
  }
  const facts: Record<string, Digest> = {};
  for (const id of Object.keys(prev.facts)) {
    const f = m.facts.get(id);
    if (f) facts[id] = factDigest(f);
  }
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const codeKeys = new Set(m.code.facts.map((f) => f.key));
  const code: Record<string, Digest> = {};
  for (const key of Object.keys(prev.code)) {
    const path = pathOfCodeDep(key);
    if (CodeKey.safeParse(key).success) {
      const d = codeKeys.has(key) ? files.get(path) : undefined;
      if (d) code[key] = d;
      continue;
    }
    // A registered test file is not part of the code scan; read it the way review did.
    const known = files.get(path) ?? files.get(normalizeCodePath(path) ?? path);
    if (known) {
      code[key] = known;
      continue;
    }
    try {
      code[key] = digestText(await readFileCapped(await safePath(root.repo, path), 1024 * 1024));
    } catch (e) {
      if (!(e instanceof FlareplanError) && typeof (e as NodeJS.ErrnoException | null)?.code !== "string") throw e;
      // Unreadable or absent: omitted here so evaluatePredicate checks absentWatchedPaths before firing.
    }
  }
  return { requirements, facts, code, snapshot: m.account?.id ?? null, rules: prev.rules };
}
