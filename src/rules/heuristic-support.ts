import { isFileNotExamined } from "../collect/code/walk.ts";
import { makeAction } from "../core/actions.ts";
import { type Digest, digest } from "../core/canonical.ts";
import { containsHomePath } from "../core/paths.ts";
import type { Action, Untrusted } from "../core/schema/actions.ts";
import type { CodeFact, CodeSnapshot } from "../core/schema/code.ts";
import type { EnvConfig } from "../core/schema/config.ts";
import { CodeKey, type EvidenceRef, type Scope } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision, Obligation } from "../core/schema/records.ts";
import {
  OBLIGATION_KINDS,
  type ObligationKind,
  obligationFileFromParts,
  obligationKey,
  obligationKeyFromTag,
  subjectTemplateParts,
} from "./templates.ts";
import { result, type Rule } from "./types.ts";

/** Capability IDs that mean "exactly one writer wins" (catalog/capabilities.json). */
export const ATOMIC_CAPS: ReadonlySet<string> = new Set(["single-winner", "atomic-conditional-write"]);

export const MAX_REFS = 5;

export const factRefs = (...ids: string[]): EvidenceRef[] => ids.map((id) => ({ type: "fact", id }) as EvidenceRef);

/** The file part of a code fact key (`<kind>:<path>#<fn>`). */
export const fileOfKey = (key: string): string => key.slice(key.indexOf(":") + 1, key.lastIndexOf("#"));

/** The file of a code key when the code scan skipped it, a directory above it, a walk cap, or an in-file gap: absence says nothing then. */
export function notExaminedFile(m: Model, key: string): string | null {
  const file = fileOfKey(key);
  return isFileNotExamined(m.code, file, { includeInFile: true }) ? file : null;
}

/**
 * Code keys only the claims of candidates not selected cite: neither the selected candidate's claims nor the judgments
 * about it. Implementing a decision removes such code (decision 13). A judgment's key is not one of them: review
 * --judgments records no digest for it, so nothing shows it resolved when it was cited.
 */
function notSelectedCode(d: Decision): Set<string> {
  const code = (refs: readonly ({ fact: string } | { code: string } | { observation: string })[]) => refs.flatMap((r) => ("code" in r ? [r.code] : []));
  const claims = (selected: boolean) => d.candidates.filter((c) => (c.key === d.selected) === selected).flatMap((c) => c.claims.flatMap((cl) => code(cl.evidence)));
  const kept = new Set([...claims(true), ...d.judgments.filter((j) => j.about.candidate === d.selected).flatMap((j) => code(j.evidence))]);
  return new Set(claims(false).filter((k) => !kept.has(k)));
}

/**
 * The keys of notSelectedCode that resolved when the decision was recorded (its deps.code holds their digest) and that
 * the code scan no longer finds, in a file it has not recorded as skipped. That includes a file the scan no longer
 * reaches from the entrypoint: the snapshot cannot tell it from a deleted one, so code still bundled through an import
 * the scan does not follow (a bare-specifier alias) counts as gone too. review keeps their digest as history
 * (decision 13), so evidence.integrity does not count them missing and the staleness checks do not count them as
 * dependencies.
 */
export function goneNotSelectedCode(m: Model, d: Decision): Set<string> {
  if (!m.code) return new Set();
  return new Set(getDecisionDepState(m.code, d).gone);
}

export function codeScope(m: Model): Scope {
  return { examined: [`code snapshot ${m.code.id}`], not_examined: m.code.scope.not_examined };
}

/**
 * Another environment has this one's name: the top level and a named environment called default. A settings key made
 * of the environment's name would then name both, maybe in two accounts.
 */
export function sharesEnvName(environments: readonly EnvConfig[], env: EnvConfig): boolean {
  return environments.filter((e) => e.name === env.name).length > 1;
}

/**
 * Keys of `kind` that a requirement links but the scan did not produce because it skipped their file. The rule judges
 * every fact of its kind, so each such key is unknown, never absent, until the scan examines the file.
 */
export function linkedButNotExamined(rule: Rule, m: Model, kind: CodeFact["kind"], severity: CheckResult["severity"], message: string): CheckResult[] {
  const known = new Set(m.code.facts.map((f) => f.key));
  const reqsOf = new Map<string, string[]>();
  for (const req of m.requirements) {
    for (const key of req.input.links?.code ?? []) {
      if (key.startsWith(`${kind}:`) && !known.has(key) && notExaminedFile(m, key) !== null) reqsOf.set(key, [...(reqsOf.get(key) ?? []), req.id]);
    }
  }
  return [...reqsOf].map(([key, reqs]) =>
    result(rule, {
      subject: key,
      status: "unknown",
      freshness: "current",
      provenance: "inferred",
      severity,
      message,
      evidence: [],
      scope: codeScope(m),
      actions: [
        makeAction(`${rule.id}:${key}:unexamined`, {
          kind: "ask_user",
          actor: "user",
          blocking: reqs,
          template: "code_not_examined",
          params: { requirement: reqs[0]!, count: 1 },
          argv: ["check"],
          doneWhen: `${fileOfKey(key)} is examined by the code scan`.slice(0, 300),
        }),
      ],
    }),
  );
}

/** A pass stays weak without a control that fails, however often it runs: only a review of the test changes it. */
export function controlReview(d: Decision, o: Obligation): Action | null {
  const noControl = o.negative_control === null;
  if (o.status !== "passed" || !(noControl || o.last_run?.negative_control === "passed_unexpectedly")) return null;
  // next's ID, kept for the rules too: next lists a rule's request and its own as one Action.
  return makeAction(`next:${o.id}:control`, {
    // As in protocol/attest.ts, an Action that sends the agent back to `review` is a resolve_conflict.
    kind: "resolve_conflict",
    actor: "agent",
    blocking: [d.id],
    template: noControl ? "obligation_control_missing" : "obligation_control_passed",
    // An update of a recorded decision names it and the revision it is based on (spec §6.7).
    params: { existing: d.id, expect_revision: d.revision },
    argv: ["review", "<proposal.json>"],
    doneWhen: `${o.id} has a negative control under which its test fails`,
  });
}

/**
 * A run cannot count for code no claim of the decision cites, and running it again changes nothing: a review that
 * cites it does. One request per obligation, the same from the rules, next and explain. A decision's requests ask for
 * one review, so actionsOf (and next, with mergeActions) merge them into one Action that names each subject.
 */
export function citeReview(d: Decision, o: Obligation, subject: string): Action {
  // One ID for the rules, next and explain, as controlReview: a list shows the request once.
  return makeAction(`next:${o.id}:cite`, {
    kind: "resolve_conflict",
    actor: "agent",
    blocking: [d.id],
    template: "obligation_code_uncited",
    params: { existing: d.id, expect_revision: d.revision },
    argv: ["review", "<proposal.json>"],
    doneWhen: `Update decision.existing ${d.id} with expect_revision so that a claim cites ${subject} as evidence. Then attest ${o.id} again.`,
  });
}

/** A non-literal part of the config was not read, so a rule must not treat it as absent. */
export function configScope(m: Model): Scope {
  return {
    examined: m.config ? [m.config.file] : [],
    not_examined: (m.config?.dynamic ?? []).map((d) => ({ item: d.path.slice(0, 300), reason: "unsupported_syntax" as const })),
  };
}

type Proof =
  | { s: "none" }
  | { s: "open" | "weak"; d: Decision; o: Obligation }
  | { s: "scan_incomplete"; d: Decision; o: Obligation; gaps: string[] }
  /** `lastOutcome`: how the run on the earlier code ended, so the note never calls a failure or inconclusive run a pass. */
  | { s: "stale"; d: Decision; o: Obligation; lastOutcome: "none" | "passed" | "failed" | "inconclusive"; /** the decision no longer records the code or test as they are: attest cannot clear it, a review can */ rereview: boolean }
  /** No claim cites the subject's file, so a run cannot count for it. Nothing changed: a review that cites it clears this. */
  | { s: "uncited"; d: Decision; o: Obligation; lastOutcome: "none" | "passed" | "failed" | "inconclusive" }
  | { s: "passed" | "failed"; d: Decision; o: Obligation; run: NonNullable<Obligation["last_run"]> };

const DEAD: ReadonlySet<Decision["status"]> = new Set(["rejected", "deprecated", "superseded"]);
// A current failure outranks any pass: two live obligations for one subject must not hide the failing one.
const ORDER = ["failed", "passed", "weak", "stale", "uncited", "scan_incomplete", "open"] as const;

const citedCodeKey = (key: string, registeredTests: ReadonlySet<string>): boolean =>
  !registeredTests.has(key) && CodeKey.safeParse(key).success;

// review records each cited code key with the digest of the file that holds it (protocol/review.ts depsOf), and a
// plain path may be recorded too. Any of them names the file content the decision was made on, except a gone key the
// decision keeps as history (goneNotSelectedCode): no review records it again, so it never names the file as it is.
function recordedFileDigest(d: Decision, subject: string, codeFile: string, fileDigests: ReadonlyMap<string, Digest>): string | undefined {
  const code = d.deps.code;
  if (code[subject] !== undefined) return code[subject];
  if (code[codeFile] !== undefined) return code[codeFile];
  return fileDigests.get(codeFile);
}

/** The scan has the subject's file but the decision records no digest of it: nothing changed, yet no run counts for it. */
function uncitedSubject(m: Model, d: Decision, subject: string): boolean {
  const file = fileOfKey(subject);
  if (!fingerprint(m.code).files.has(file)) return false;
  const { fileDigests } = getDecisionDepDetails(m.code, d);
  return recordedFileDigest(d, subject, file, fileDigests) === undefined;
}

const OBL_TEMPLATE_PREFIX_RE = /^OBL-(?:concurrent-claims|duplicate-delivery|batch-partial-failure|propagation-measure)-[0-9a-f]{8}-/;
const isTemplateFile = (file: string): boolean => file.startsWith("flareplan-tests/") && file.endsWith(".test.ts");

/** Merges two sorted, deduplicated lists in order, removing duplicates where `cmp(x, y) === 0`. */
function mergeOrdered<T>(a: readonly T[] | undefined, b: readonly T[] | undefined, cmp: (x: T, y: T) => number): readonly T[] {
  if (!a?.length) return b ?? [];
  if (!b?.length) return a;
  if (a.length === 1 && b.length === 1 && cmp(a[0]!, b[0]!) === 0) return a;
  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const c = cmp(a[i]!, b[j]!);
    if (c < 0) {
      out.push(a[i++]!);
    } else if (c > 0) {
      out.push(b[j++]!);
    } else {
      out.push(a[i++]!);
      j++;
    }
  }
  while (i < a.length) out.push(a[i++]!);
  while (j < b.length) out.push(b[j++]!);
  return out;
}

type TemplateMatch = { prefix: string; file: string };
const templateMatch = (kind: ObligationKind, subject: string): TemplateMatch => {
  const parts = subjectTemplateParts(subject);
  return { prefix: `OBL-${obligationKeyFromTag(kind, parts.tag)}-`, file: obligationFileFromParts(kind, parts) };
};

type IndexedSubject = { index: number; subject: string };
type TemplateIndex = {
  byPrefix: Map<string, IndexedSubject[]>;
  byFile: Map<string, IndexedSubject[]>;
};

// Per snapshot: indexed template matches of every scanned fact for every proof kind, since an obligation does not record its subject.
const templateIndexes = new WeakMap<CodeSnapshot, TemplateIndex>();

function getTemplateIndex(code: CodeSnapshot): TemplateIndex {
  let idx = templateIndexes.get(code);
  if (idx) return idx;
  const byPrefix = new Map<string, IndexedSubject[]>();
  const byFile = new Map<string, IndexedSubject[]>();
  for (let index = 0; index < code.facts.length; index++) {
    const subject = code.facts[index]!.key;
    const parts = subjectTemplateParts(subject);
    const entry: IndexedSubject = { index, subject };
    for (const kind of OBLIGATION_KINDS) {
      const prefix = `OBL-${obligationKeyFromTag(kind, parts.tag)}-`;
      const pList = byPrefix.get(prefix);
      if (pList) pList.push(entry);
      else byPrefix.set(prefix, [entry]);

      const file = obligationFileFromParts(kind, parts);
      const fList = byFile.get(file);
      if (fList) fList.push(entry);
      else byFile.set(file, [entry]);
    }
  }
  idx = { byPrefix, byFile };
  templateIndexes.set(code, idx);
  return idx;
}

/** The scanned code facts `o` is the proof of, by findProof's match. */
function provenSubjects(code: CodeSnapshot, o: Obligation): string[] {
  const prefix = OBL_TEMPLATE_PREFIX_RE.exec(o.id)?.[0];
  const hasFile = isTemplateFile(o.test.file);
  if (!prefix && !hasFile) return [];
  const index = getTemplateIndex(code);
  const pHits = prefix ? index.byPrefix.get(prefix) : undefined;
  const fHits = hasFile ? index.byFile.get(o.test.file) : undefined;
  return mergeOrdered(pHits, fHits, (a, b) => a.index - b.index).map((h) => h.subject);
}

type IndexedObligation = {
  decisionIndex: number;
  obligationIndex: number;
  d: Decision;
  o: Obligation;
};

type LiveObligationIndex = {
  byPrefix: Map<string, IndexedObligation[]>;
  byFile: Map<string, IndexedObligation[]>;
};

const liveObligationIndexes = new WeakMap<readonly Decision[], LiveObligationIndex>();

function getLiveObligationIndex(decisions: readonly Decision[]): LiveObligationIndex {
  let idx = liveObligationIndexes.get(decisions);
  if (idx) return idx;
  const byPrefix = new Map<string, IndexedObligation[]>();
  const byFile = new Map<string, IndexedObligation[]>();
  for (let decisionIndex = 0; decisionIndex < decisions.length; decisionIndex++) {
    const d = decisions[decisionIndex]!;
    if (DEAD.has(d.status)) continue;
    for (let obligationIndex = 0; obligationIndex < d.obligations.length; obligationIndex++) {
      const o = d.obligations[obligationIndex]!;
      if (o.candidate !== d.selected || o.status === "waived") continue;
      const entry: IndexedObligation = { decisionIndex, obligationIndex, d, o };
      const prefix = OBL_TEMPLATE_PREFIX_RE.exec(o.id)?.[0];
      if (prefix) {
        const pList = byPrefix.get(prefix);
        if (pList) pList.push(entry);
        else byPrefix.set(prefix, [entry]);
      }
      if (isTemplateFile(o.test.file)) {
        const fList = byFile.get(o.test.file);
        if (fList) fList.push(entry);
        else byFile.set(o.test.file, [entry]);
      }
    }
  }
  idx = { byPrefix, byFile };
  liveObligationIndexes.set(decisions, idx);
  return idx;
}

// Snapshots are immutable after collection. Every candidate on the same scan uses one file index, key set and digest.
const fingerprints = new WeakMap<CodeSnapshot, {
  files: Map<string, Digest>;
  keys: Set<string>;
  gaps: string[];
  digest: Digest | undefined;
}>();

const IN_FILE_EXPORT_DIAG =
  /^(.+): (?:(?:environments\[\d+\]\.)?durable_objects\.bindings\[\d+\] \((?:opaque|ambiguous) export\)|export graph cap reached)$/;

function fingerprint(code: CodeSnapshot) {
  const cached = fingerprints.get(code);
  if (cached) return cached;
  const files = new Map(code.files.map((f) => [f.path, f.digest]));
  const examined = new Set(code.scope.examined);
  const configPrefix = code.config ? `${code.config.file}#` : null;
  const gaps = code.scope.not_examined.flatMap(({ item, reason }) => {
    // A limitation of static analysis within a file whose bytes were read need not block a test.
    // An unresolved dynamic import can hide more files, even if the importing file was read.
    const inFile = item.replace(/#.*$|:\d+$/, "");
    const configPosition = configPrefix !== null && item.startsWith(configPrefix) ? item.slice(configPrefix.length) : null;
    // A clipped config label may omit the field that leaves files unread.
    const clippedConfigGap = reason === "other" && item.length === 300 &&
      (configPosition !== null || configPrefix?.startsWith(item));
    // Positions the code scan writes itself, always as `other` (decision 22): a D1 entry whose migrations it did not
    // read, and a D1 list the config reader could not read whole, which may declare any binding. The reason keeps out
    // the reader's other notes at the same text (an unknown key named `d1_databases[0]`, a D1 list left out for a home
    // path), and its labels carry environment names, so they never match.
    const isConfigScanGap = clippedConfigGap || (configPosition !== null &&
      (/^(?:environments\[\d+\]\.)?main$/.test(configPosition) || (configPosition === "env" && reason === "other") ||
        (reason === "other" && /^(?:environments\[\d+\]\.)?d1_databases(?:\[\d+\](?:\.migrations_(?:pattern|dir))?)?$/.test(configPosition))));
    if (!isConfigScanGap && reason !== "dynamic_import" && reason !== "outside_root" && examined.has(inFile) && files.has(inFile)) return [];
    // An in-file DO export diagnostic on an already-examined entrypoint does not mean any dependency file went unread;
    // unread re-export targets emit their own `unresolved re-export` note which remains a gap below.
    if (reason === "other") {
      const exportDiag = IN_FILE_EXPORT_DIAG.exec(item);
      if (exportDiag && examined.has(exportDiag[1]!) && files.has(exportDiag[1]!)) return [];
    }
    // Unresolved import notes include the raw specifier after the importing file.
    return [item.split(": ", 1)[0]!];
  });
  const fingerprint = {
    files,
    keys: new Set(code.facts.map((f) => f.key)),
    gaps,
    // The object form invalidates old attestations that did not check scan coverage.
    digest: gaps.length ? undefined : digest({ files: [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) }),
  };
  fingerprints.set(code, fingerprint);
  return fingerprint;
}

type StaleDeps = { missing: string[]; changed: string[]; unexamined: string[] };

interface DecisionDepDetails {
  staleDeps: { readonly missing: readonly string[]; readonly changed: readonly string[]; readonly unexamined: readonly string[] };
  fileDigests: ReadonlyMap<string, Digest>;
}

interface DecisionDepState {
  gone: ReadonlySet<string>;
  registeredTests: ReadonlySet<string>;
  details?: DecisionDepDetails;
}

const decisionDepStates = new WeakMap<CodeSnapshot, WeakMap<Decision, DecisionDepState>>();

function getDecisionDepState(code: CodeSnapshot, d: Decision): DecisionDepState {
  let byDecision = decisionDepStates.get(code);
  if (!byDecision) {
    byDecision = new WeakMap<Decision, DecisionDepState>();
    decisionDepStates.set(code, byDecision);
  }
  let state = byDecision.get(d);
  if (state) return state;
  const { keys } = fingerprint(code);
  const gone = new Set(
    [...notSelectedCode(d)].filter((k) => Object.hasOwn(d.deps.code, k) && !keys.has(k) && !isFileNotExamined(code, fileOfKey(k), { includeInFile: true })),
  );
  const registeredTests = new Set(d.obligations.map((o) => o.test.file));
  state = { gone, registeredTests };
  byDecision.set(d, state);
  return state;
}

function computeStaleDeps(code: CodeSnapshot, d: Decision, registeredTests: ReadonlySet<string>, gone: ReadonlySet<string>, fileDigests?: Map<string, Digest>): StaleDeps {
  const { files } = fingerprint(code);
  const missing = new Set<string>();
  const changed = new Set<string>();
  const unexamined = new Set<string>();
  // Plain watched paths and registered tests have their own meaning. A claim's code key cites a source file; a gone key
  // the decision keeps as history depends on no file.
  for (const [k, recorded] of Object.entries(d.deps.code)) {
    if (!citedCodeKey(k, registeredTests) || gone.has(k)) continue;
    const file = fileOfKey(k);
    if (fileDigests && !fileDigests.has(file)) fileDigests.set(file, recorded);
    const now = files.get(file);
    if (now === undefined) {
      const skipped = isFileNotExamined(code, file, { skipNotConfigured: true });
      (skipped ? unexamined : missing).add(file);
    } else if (now !== recorded) changed.add(file);
  }
  return { missing: [...missing], changed: [...changed], unexamined: [...unexamined] };
}

function getDecisionDepDetails(code: CodeSnapshot, d: Decision): DecisionDepDetails {
  const state = getDecisionDepState(code, d);
  if (!state.details) {
    const fileDigests = new Map<string, Digest>();
    const staleDeps = computeStaleDeps(code, d, state.registeredTests, state.gone, fileDigests);
    state.details = { staleDeps, fileDigests };
  }
  return state.details;
}

/** `gone`: goneNotSelectedCode(m, d), when the caller has it already. */
export function staleCodeDeps(m: Model, d: Decision, gone?: ReadonlySet<string>): { missing: string[]; changed: string[]; unexamined: string[] } {
  if (!m.code) return { missing: [], changed: [], unexamined: [] };
  if (gone !== undefined) {
    const state = getDecisionDepState(m.code, d);
    return computeStaleDeps(m.code, d, state.registeredTests, gone);
  }
  const { staleDeps } = getDecisionDepDetails(m.code, d);
  return { missing: [...staleDeps.missing], changed: [...staleDeps.changed], unexamined: [...staleDeps.unexamined] };
}

export function codeScanGaps(code: CodeSnapshot): string[] {
  return fingerprint(code).gaps;
}

/** Config/code-derived scan gap strings separated from `obligation_code_scan_incomplete` actions (spec §13.2). */
export function scanGapUntrusted(model: Model | null, actions: readonly Action[]): Untrusted[] {
  const code = model?.code;
  if (!code || !actions.some((a) => a.why.template === "obligation_code_scan_incomplete")) return [];
  return [...new Set(codeScanGaps(code))].flatMap((g, i) =>
    containsHomePath(g)
      ? []
      : [{ source: `code snapshot ${code.id}#scan_gaps[${i}]`, provenance: "observed" as const, text: g.slice(0, 300) }],
  );
}

/** Cited code dependency and registered test file names separated from `obligation_stale_decision` actions (spec §13.2). */
export function staleDepsUntrusted(model: Model | null, actions: readonly Action[]): Untrusted[] {
  if (!model?.code) return [];
  const decisionIds = new Set<string>();
  for (const a of actions) {
    if (a.why.template !== "obligation_stale_decision") continue;
    for (const id of a.blocking) decisionIds.add(id);
    if (typeof a.why.params.existing === "string") decisionIds.add(a.why.params.existing);
  }
  if (decisionIds.size === 0) return [];
  const out: Untrusted[] = [];
  for (const d of model.decisions) {
    if (DEAD.has(d.status) || !decisionIds.has(d.id)) continue;
    const depDrift = staleCodeDeps(model, d);
    const missing = [...new Set(depDrift.missing)];
    const changed = [...new Set(depDrift.changed)];
    for (const [i, p] of missing.entries()) {
      if (!containsHomePath(p)) out.push({ source: `${d.id}#stale_deps.missing[${i}]`, provenance: "observed", text: p.slice(0, 300) });
    }
    for (const [i, p] of changed.entries()) {
      if (!containsHomePath(p)) out.push({ source: `${d.id}#stale_deps.changed[${i}]`, provenance: "observed", text: p.slice(0, 300) });
    }
    const liveObls = d.obligations.filter((o) => o.candidate === d.selected && o.status !== "waived");
    for (const [idx, o] of liveObls.entries()) {
      if (testChanged(model, o) && !containsHomePath(o.test.file)) {
        out.push({ source: `${d.id}#obligations[${idx}].test`, provenance: "observed", text: o.test.file.slice(0, 300) });
      }
    }
  }
  return out;
}

export function depsDigest(m: Model, d: Decision): Digest | undefined {
  const { missing, changed, unexamined } = m.code ? getDecisionDepDetails(m.code, d).staleDeps : { missing: [], changed: [], unexamined: [] };
  return missing.length || changed.length || unexamined.length ? undefined : fingerprint(m.code).digest;
}

/** A proof requires the test as registered, even when the Worker source scan does not include it. */
export const testChanged = (m: Model, o: Obligation, files?: ReadonlyMap<string, Digest>) => {
  const now = m.obligationTests ? m.obligationTests.get(o.test.file) : (files?.get(o.test.file) ?? fingerprint(m.code).files.get(o.test.file));
  return now !== o.test.file_digest;
};

export type ObligationFreshness =
  | { current: true }
  /** findProof's `uncited`: no claim cites the code fact `subject` the obligation proves. Only a review that cites it helps. */
  | { current: false; reason: "uncited"; subject: string }
  | {
      current: false;
      reason: "not_passed" | "stale_deps" | "test_changed" | "scan_incomplete" | "stale_code";
      missing?: string[];
      changed?: string[];
      gaps?: string[];
    };

/** Whether a strong passing obligation still holds against the current decision code deps, test file and complete scan. */
export function obligationCurrent(m: Model, d: Decision, o: Obligation, files?: ReadonlyMap<string, Digest>): ObligationFreshness {
  if (o.status !== "passed" || o.strength !== "strong") return { current: false, reason: "not_passed" };
  if (!m.code) return { current: true };
  if (!o.last_run) return { current: false, reason: "not_passed" };
  const { staleDeps: depDrift } = getDecisionDepDetails(m.code, d);
  const gaps = codeScanGaps(m.code);
  if (depDrift.unexamined.length > 0) {
    return { current: false, reason: "scan_incomplete", gaps: gaps.length > 0 ? gaps : [...depDrift.unexamined] };
  }
  if (depDrift.missing.length > 0 || depDrift.changed.length > 0) {
    return { current: false, reason: "stale_deps", missing: [...depDrift.missing], changed: [...depDrift.changed] };
  }
  if (testChanged(m, o, files)) return { current: false, reason: "test_changed" };
  // In findProof's order: the rule refuses a run on code no claim cites, so it does not prove that code.
  const uncited = provenSubjects(m.code, o).find((subject) => uncitedSubject(m, d, subject));
  if (uncited !== undefined) return { current: false, reason: "uncited", subject: uncited };
  if (gaps.length > 0) return { current: false, reason: "scan_incomplete", gaps };
  const currentDigest = fingerprint(m.code).digest;
  if (o.last_run.code_digest === undefined || o.last_run.code_digest !== currentDigest) {
    return { current: false, reason: "stale_code" };
  }
  return { current: true };
}

// A test written for a longer limit than the requirement's says nothing about the requirement's, and a declared limit
// counts only when attest found the test enforcing it with the template's native comparison.
const coversLimit = (run: NonNullable<Obligation["last_run"]>, limit?: number) =>
  limit === undefined || (run.bound_checked === true && run.bound_check === "immutable_native_comparison" && typeof run.max_seconds === "number" && run.max_seconds <= limit);

/** The state of the proof obligation for (kind, subject): the most telling one among the selected candidates' obligations. */
function findProof(m: Model, kind: ObligationKind, subject: string, maxSeconds?: number): Proof {
  const match = templateMatch(kind, subject);
  const codeFile = fileOfKey(subject);
  const { files, gaps, digest: currentDigest } = fingerprint(m.code);
  const now = files.get(codeFile);
  const subjectUnexamined = now === undefined && isFileNotExamined(m.code, codeFile, { skipNotConfigured: true });
  const found: Proof[] = [];
  const index = getLiveObligationIndex(m.decisions);
  const matching = mergeOrdered(
    index.byPrefix.get(match.prefix),
    index.byFile.get(match.file),
    (a, b) => a.decisionIndex - b.decisionIndex || a.obligationIndex - b.obligationIndex,
  );
  for (const { d, o } of matching) {
    const { staleDeps: depDrift, fileDigests } = getDecisionDepDetails(m.code, d);
    const run = o.last_run;
    const failed = o.status === "failed" && run && run.exit_code !== 0 && run.tests_counted >= 1;
    const passed = o.status === "passed" && run && run.exit_code === 0 && run.tests_counted >= 1;
    const hasUnexaminedDeps = depDrift.unexamined.length > 0 || subjectUnexamined;
    const hasStaleDeps = depDrift.missing.length > 0 || depDrift.changed.length > 0;
    const effectiveGaps = gaps.length > 0 ? gaps : (depDrift.unexamined.length > 0 ? [...depDrift.unexamined] : [codeFile]);
    const recorded = recordedFileDigest(d, subject, codeFile, fileDigests);
    // The file is there, but the decision records no digest of it: not stale, since nothing it recorded has changed.
    const uncited = now !== undefined && recorded === undefined;
    const hasPassingRun = Boolean(run && (o.status === "passed" || o.status === "open") && run.exit_code === 0 && run.tests_counted >= 1);
    const lastOutcome: "none" | "passed" | "failed" | "inconclusive" =
      !run ? "none"
      : failed ? "failed"
      : hasPassingRun ? "passed"
      : "inconclusive";
    const recordedDrift = hasPassingRun
      ? now === undefined || (!uncited && recorded !== now)
      : recorded !== undefined && (now === undefined || recorded !== now);
    if (hasUnexaminedDeps) {
      found.push({ s: "scan_incomplete", d, o, gaps: effectiveGaps });
    } else if (!run || !(failed || passed)) {
      if (recordedDrift || testChanged(m, o) || hasStaleDeps) {
        found.push({ s: "stale", d, o, lastOutcome, rereview: true });
      } else if (uncited && hasPassingRun) {
        found.push({ s: "uncited", d, o, lastOutcome });
      } else if (gaps.length > 0) {
        found.push({ s: "scan_incomplete", d, o, gaps });
      } else {
        found.push({ s: "open", d, o });
      }
    }
    // A run counts only for the code it ran on: the decision must record this file's digest and it must still match,
    // every cited code dependency must match its recorded digest, and the registered test must be the one now in the repository.
    else if (now === undefined || (!uncited && recorded !== now) || testChanged(m, o)) found.push({ s: "stale", d, o, lastOutcome, rereview: true });
    else if (hasStaleDeps) found.push({ s: "stale", d, o, lastOutcome, rereview: true });
    else if (uncited) found.push({ s: "uncited", d, o, lastOutcome });
    else if (gaps.length) found.push({ s: "scan_incomplete", d, o, gaps });
    else if (run.code_digest === undefined || run.code_digest !== currentDigest) found.push({ s: "stale", d, o, lastOutcome, rereview: false });
    else if (failed) found.push({ s: "failed", d, o, run });
    else if (o.strength === "strong" && run.negative_control === "failed_as_expected") found.push({ s: "passed", d, o, run });
    else found.push({ s: "weak", d, o });
  }
  if (kind === "propagation-measure") {
    const failed = found.find((p) => p.s === "failed");
    if (failed) return failed;
    const best = found.find((p) => p.s === "passed" && coversLimit(p.run, maxSeconds) && p.o.reviewed_by_human)
      ?? found.find((p) => p.s === "passed" && coversLimit(p.run, maxSeconds));
    if (best) return best;
  }
  return ORDER.map((s) => found.find((p) => p.s === s)).find((p) => p !== undefined) ?? { s: "none" };
}

/** What a passing obligation of each kind showed, for the pass message (never the hazard the rule looks for). */
const SHOWN: Record<ObligationKind, string> = {
  "concurrent-claims": "exactly one of many concurrent claims for the same thing wins",
  "duplicate-delivery": "a message delivered twice has the effect of one",
  "batch-partial-failure": "a failing message makes only that message be delivered again",
  "propagation-measure": "a flag change was seen from another location within the time the test allows",
};

export interface Finding {
  kind: ObligationKind;
  /** A code fact key; it names the obligation file. */
  subject: string;
  /** `next --for <REQ>` fetches the template for this requirement. */
  forReq?: string;
  /** Static-match outcome. It is `unknown` or `fail`, never `pass`. */
  status: "unknown" | "fail";
  severity: CheckResult["severity"];
  message: string;
  evidence: EvidenceRef[];
  scope: Scope;
  /** Actions that belong to the finding itself, e.g. link_code. */
  actions?: Action[];
  /** The tightest requirement limit in seconds; a test passes it only when it declares a limit at most this long. */
  maxSeconds?: number;
  /** false: a passing test cannot overturn this finding (it rests on a documented limit, not on a pattern). */
  canPass?: boolean;
}

/** The sentence withProof adds to a finding's message: why the registered run does not count as proof yet. */
function proofNote(proof: Proof, limitNotCovered: boolean, unreviewedMeasurement: boolean): string {
  if (limitNotCovered) return " A test passed, but the run did not establish an assertion with a limit as short as the requirement's, so it does not show the requirement is met.";
  if (unreviewedMeasurement) return " The run passed, but its measurement and limit assertion have not been reviewed.";
  switch (proof.s) {
    case "scan_incomplete":
      return proof.o.last_run === null
        ? " The code scan left inputs unexamined, so attesting this obligation cannot establish proof until the skipped inputs are resolved."
        : " The code scan left inputs unexamined, so the registered run cannot verify the current code.";
    case "weak":
      return proof.o.negative_control === null
        ? " A test passed, but the obligation registers no negative control, so it proves nothing."
        : " A test passed but its negative control did not fail as expected, so it proves nothing.";
    case "uncited":
      return proof.lastOutcome === "failed"
        ? " A registered test failed, but the decision's claims do not cite this code, so the run cannot count for or against it."
        : " The decision's claims do not cite this code, so a run of its test cannot count as proof for it.";
    case "stale":
      return staleNote(proof);
    default:
      return "";
  }
}

/** proofNote for a stale proof: what the last run showed, never calling a failure or an inconclusive run a pass. */
function staleNote(proof: Extract<Proof, { s: "stale" }>): string {
  if (proof.lastOutcome === "none") return " The decision cites an earlier version of the code or test, so re-review is required before attesting can count as proof.";
  if (proof.lastOutcome === "inconclusive") {
    return proof.rereview
      ? " An earlier run did not establish a verdict, and the decision cites an earlier version of the code or test, so re-review is required before attesting can count as proof."
      : " An earlier run did not establish a verdict on an earlier version of this code.";
  }
  if (proof.lastOutcome === "passed" && proof.o.status === "open" && proof.rereview) {
    return " A test passed, but the decision cites an earlier version of the code, so re-review is required before it can count as proof.";
  }
  return proof.lastOutcome === "failed" ? " A test failed on an earlier version of this code." : " A test passed on an earlier version of this code.";
}

/**
 * Turns a static finding into a result. The only way to `pass` is a strong, current, passing obligation run
 * (provenance tested); a failed run is a tested fail; anything weaker stays at the static status with an action.
 */
export function withProof(rule: Rule, m: Model, f: Finding): CheckResult {
  const proof = findProof(m, f.kind, f.subject, f.maxSeconds);
  const base = { subject: f.subject, freshness: "current" as const, scope: f.scope };
  const attest = (p: Exclude<Proof, { s: "none" }>, template: string) =>
    makeAction(`${rule.id}:${f.subject}`, {
      kind: "run_obligation",
      actor: "agent",
      blocking: [p.d.id],
      template,
      params: { kind: f.kind },
      argv: ["attest", p.o.id],
      doneWhen: `${p.o.id} has a current passing run whose negative control fails as expected`,
    });
  // A stale proof whose decision records other code or another test is cleared by a review that records the current
  // ones; running the test again would only be stale again.
  const rereview = (p: Extract<Proof, { s: "stale" }>) => {
    const { missing, changed } = m.code ? getDecisionDepDetails(m.code, p.d).staleDeps : { missing: [], changed: [] };
    const missingCount = new Set(missing).size;
    const changedCount = new Set(changed).size;
    const testStale = testChanged(m, p.o);
    const detail: string[] = [];
    if (missingCount > 0) detail.push(`${missingCount} missing`);
    if (changedCount > 0) detail.push(`${changedCount} changed`);
    const depsNote = detail.length > 0 ? ` (${detail.join(", ")} cited dependency file(s))` : "";
    const testNote = testStale ? " and register the current test" : "";
    return makeAction(`${rule.id}:${f.subject}`, {
      kind: "resolve_conflict",
      actor: "agent",
      blocking: [p.d.id],
      template: "obligation_stale_decision",
      params: { existing: p.d.id, expect_revision: p.d.revision },
      argv: ["review", "<proposal.json>"],
      doneWhen: `Update decision.existing ${p.d.id} with expect_revision against the current code${depsNote}${testNote}. Then attest ${p.o.id} again.`.slice(0, 300),
    });
  };
  // A declared threshold does not establish what a test actually measured or asserted.
  const limitNotCovered = proof.s === "passed" && !coversLimit(proof.run, f.maxSeconds);
  const unreviewedMeasurement = proof.s === "passed" && f.kind === "propagation-measure" && !proof.o.reviewed_by_human && !limitNotCovered;
  if (proof.s === "passed" && f.canPass !== false && !limitNotCovered && !unreviewedMeasurement) {
    return result(rule, {
      ...base,
      status: "pass",
      provenance: "tested",
      severity: "info",
      message: `A registered test showed that ${SHOWN[f.kind]}, and its negative control failed as expected.`,
      evidence: [...f.evidence, { type: "test", obligation: proof.o.id, run: proof.run.run }],
      actions: [],
    });
  }
  if (proof.s === "failed") {
    return result(rule, {
      ...base,
      status: "fail",
      provenance: "tested",
      severity: f.severity,
      message: `${f.message} A registered test of this code failed.`,
      evidence: [...f.evidence, { type: "test", obligation: proof.o.id, run: proof.run.run }],
      // The finding's own questions (an unstated limit) stay: a failed run answers none of them.
      actions: [...(f.actions ?? []), attest(proof, "obligation_failed")],
    });
  }
  let proofAction: Action[];
  if (proof.s === "scan_incomplete") {
    const uniqueGapCount = new Set(proof.gaps).size;
    proofAction = [makeAction(`${rule.id}:${f.subject}:scan`, {
      kind: "ask_user",
      actor: "user",
      blocking: [proof.d.id],
      template: "obligation_code_scan_incomplete",
      params: { gap_count: uniqueGapCount, reason: "code_scan_incomplete" },
      argv: ["check"],
      doneWhen: `Restore readable, statically discoverable source for the ${uniqueGapCount} skipped input(s), then attest ${proof.o.id} again.`,
    })];
  } else if (unreviewedMeasurement) {
    proofAction = [makeAction(`${rule.id}:${f.subject}:measurement-review`, {
      kind: "review_decision",
      actor: "user",
      blocking: [proof.d.id],
      template: "propagation_measurement_review",
      argv: ["decision", "review", proof.d.id],
      doneWhen: `A person verifies that ${proof.o.id} measures the real flag propagation from another location, asserts the declared limit when required, and fails its negative control for that behavior, then records the review.`,
    })];
  } else if (proof.s === "none" || limitNotCovered) {
    const limit = f.maxSeconds === undefined ? "" : ` and asserts an upper limit of ${f.maxSeconds} seconds or less`;
    proofAction = [makeAction(`${rule.id}:${f.subject}`, {
      kind: "run_obligation",
      actor: "agent",
      template: "obligation_missing",
      params: { kind: f.kind, obligation_key: obligationKey(f.kind, f.subject) },
      argv: f.forReq ? ["next", "--for", f.forReq] : ["next"],
      doneWhen: `an obligation of kind ${f.kind} for this code has a current passing run with a failing negative control${limit}`,
    })];
  } else if (proof.s === "passed") {
    proofAction = []; // The documented finding stands.
  } else if (proof.s === "stale" && proof.rereview) {
    proofAction = [rereview(proof)];
  } else if (proof.s === "uncited") {
    proofAction = [citeReview(proof.d, proof.o, f.subject)];
  } else {
    // Without a control, or with one that passed, a weak pass needs the test or its control changed, which only a
    // review records: attest never runs a control the obligation does not register, and the same control passes again.
    const control = proof.s === "weak" ? controlReview(proof.d, proof.o) : null;
    const template = { open: "obligation_not_run", weak: "obligation_weak", stale: "obligation_stale" }[proof.s];
    proofAction = [control ?? attest(proof, template)];
  }
  const note = proofNote(proof, limitNotCovered, unreviewedMeasurement);
  const actions = [...(f.actions ?? []), ...proofAction];
  return result(rule, {
    ...base,
    status: f.status,
    freshness: proof.s === "stale" ? "stale" : "current",
    provenance: "inferred",
    severity: f.severity,
    message: f.message + note,
    evidence: f.evidence,
    actions,
  });
}
