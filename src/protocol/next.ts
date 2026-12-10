import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod";
import { actionsOf, makeAction, mergeActions, workKey } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import { CodeKey, type Severity } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { ChangeImpact, CheckResult, Decision } from "../core/schema/records.ts";
import { linkCodeAction, unlinkGoneAction } from "./requirements.ts";
import { citeReview, codeScanGaps, controlReview, obligationCurrent, staleCodeDeps, testChanged } from "../rules/heuristic-support.ts";
import { type ObligationKind, obligationKey, obligationTemplate } from "../rules/templates.ts";

// flareplan next (spec §13.3): every pending Action in one ranked list, split into what the agent can do now and
// what waits on the user.

const SEVERITY: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const RECORD_ID = /^(?:REQ|DEC|OBL|IMP)-/;
/** Scope tokens of Action.blocking: the account and the code snapshot (pinned for wave 2). */
const SCOPE_TOKENS: ReadonlySet<string> = new Set(["account", "code"]);
const DEAD: ReadonlySet<Decision["status"]> = new Set(["rejected", "deprecated", "superseded"]);
const OBLIGATION_KINDS: ReadonlySet<string> = new Set<ObligationKind>(["concurrent-claims", "duplicate-delivery", "batch-partial-failure", "propagation-measure"]);
/** An action handed out this many times without going away is reported as stuck. */
export const STUCK_AFTER = 3;

export interface NextOptions {
  limit?: number;
  /** Only actions about this requirement, its decisions, their obligations and impacts. */
  for?: string;
  /** Recorded change impacts; open ones need triage. */
  impacts?: readonly ChangeImpact[];
}

/**
 * Actions about the records: obligations to run (unless a rule already asks), weak passes that need a control,
 * decisions to review, impacts to triage.
 */
function recordActions(m: Model, results: readonly CheckResult[], impacts: readonly ChangeImpact[], linkActions: readonly Action[]): { actions: Action[]; blockedAttest: Set<string> } {
  const ruleActions = actionsOf(results);
  const asked = new Set(ruleActions.flatMap((a) => (a.do.argv[1] === "attest" ? [a.do.argv[2]] : [])));
  // A decision gets one review request. A rule's request to cite its code still lets next ask about the decision's
  // other uncited obligations: nextActions merges those requests into one Action, as actionsOf merges the rules'.
  const reviewOf = (a: Action, cite: boolean) =>
    a.kind === "resolve_conflict" && a.do.argv[1] === "review" && typeof a.why.params.existing === "string" && (a.why.template === "obligation_code_uncited") === cite
      ? [a.why.params.existing]
      : [];
  const reviewedDecisions = new Set(ruleActions.flatMap((a) => reviewOf(a, false)));
  const citing = new Set(ruleActions.flatMap((a) => reviewOf(a, true)));
  const citedByRules = new Set(results.flatMap((r) => r.actions).filter((a) => a.why.template === "obligation_code_uncited").map((a) => a.id));
  const scanBlockedDecisions = new Set(
    ruleActions.flatMap((a) => (a.why.template === "obligation_code_scan_incomplete" ? a.blocking : [])),
  );
  const blockedAttest = new Set<string>();
  const out: Action[] = [...linkActions];
  for (const d of m.decisions) {
    if (DEAD.has(d.status)) continue;
    // A waiver is a person's call and is not undone here; a current strong pass needs nothing more.
    const live = d.obligations.flatMap((o) => (o.candidate !== d.selected || o.status === "waived" ? [] : [{ o, fresh: obligationCurrent(m, d, o) }]));
    // Running the test again cannot make it count for code no claim cites; one review of the decision can. Asked first,
    // so which review a decision gets never depends on the order of its obligations.
    for (const { o, fresh } of live) {
      if (fresh.current || fresh.reason !== "uncited") continue;
      blockedAttest.add(o.id);
      // One review cites every subject a decision leaves uncited: a request for each obligation no rule asks about.
      const ask = citeReview(d, o, fresh.subject);
      if (!reviewedDecisions.has(d.id) && !citedByRules.has(ask.id)) {
        citing.add(d.id);
        out.push(ask);
      }
    }
    for (const { o, fresh } of live) {
      if (fresh.current || fresh.reason === "uncited") continue;
      if (m.code) {
        const depDrift = staleCodeDeps(m, d);
        const gaps = codeScanGaps(m.code);
        const hasUnexaminedDeps = depDrift.unexamined.length > 0;
        const hasStaleDeps = depDrift.missing.length > 0 || depDrift.changed.length > 0;
        if (!hasUnexaminedDeps && (hasStaleDeps || testChanged(m, o))) {
          blockedAttest.add(o.id);
          if (!reviewedDecisions.has(d.id) && !citing.has(d.id)) {
            reviewedDecisions.add(d.id);
            out.push(
              makeAction(`next:${d.id}:stale-decision`, {
                kind: "resolve_conflict",
                actor: "agent",
                blocking: [d.id],
                template: "obligation_stale_decision",
                params: { existing: d.id, expect_revision: d.revision },
                argv: ["review", "<proposal.json>"],
                doneWhen: `Update decision.existing ${d.id} with expect_revision against the current code and registered test, then attest its open obligations again.`,
              }),
            );
          }
          continue;
        }
        const effectiveGaps = gaps.length > 0 ? gaps : depDrift.unexamined;
        if (effectiveGaps.length > 0) {
          blockedAttest.add(o.id);
          if (!scanBlockedDecisions.has(d.id)) {
            scanBlockedDecisions.add(d.id);
            const uniqueGapCount = new Set(effectiveGaps).size;
            out.push(
              makeAction(`next:${d.id}:scan-incomplete`, {
                kind: "ask_user",
                actor: "user",
                blocking: [d.id],
                template: "obligation_code_scan_incomplete",
                params: { gap_count: uniqueGapCount, reason: "code_scan_incomplete" },
                argv: ["check"],
                doneWhen: `Restore readable, statically discoverable source for the ${uniqueGapCount} skipped input(s), then attest ${o.id} again.`,
              }),
            );
          }
          continue;
        }
      }
      // The rules route a weak proof through the same builder, so both ask for the same Action (one ID, listed once).
      const control = controlReview(d, o);
      if (control) {
        out.push(control);
        continue;
      }
      if (asked.has(o.id)) continue;
      out.push(
        makeAction(`next:${o.id}`, {
          kind: "run_obligation",
          actor: "agent",
          blocking: [d.id],
          template: o.status === "open" ? "obligation_not_run" : o.status === "failed" ? "obligation_failed" : o.status === "passed" && o.strength === "strong" ? "obligation_stale" : "obligation_weak",
          argv: ["attest", o.id],
          doneWhen: `${o.id} has a passing run whose negative control fails as expected`,
        }),
      );
    }
    // Asked of the user, but blocking nothing: until then the tests stay labelled agent-authored, unreviewed.
    if (d.review === "draft") {
      out.push(makeAction(`next:${d.id}:review`, { kind: "review_decision", actor: "user", template: "decision_unreviewed", argv: ["decision", "review", d.id], doneWhen: `${d.id} is reviewed by a person` }));
    }
  }
  for (const imp of impacts) {
    if (imp.triage !== "open") continue;
    const verdicts = ["still-valid", "needs-redecision", "dismissed"];
    out.push(
      makeAction(`next:${imp.id}`, {
        kind: "triage_change",
        actor: "agent",
        blocking: [imp.id, imp.decision],
        template: "change_impact_open",
        argv: ["change", "triage", imp.id, "--verdict", `<${verdicts.join("|")}>`],
        options: verdicts,
        doneWhen: `${imp.id} is triaged`,
      }),
    );
  }
  return { actions: out, blockedAttest };
}

/** Decision blockers first, then scope tokens, then fails by severity, then stale evidence, then the rest (spec §13.3). */
function ranked(actions: readonly Action[], results: readonly CheckResult[]): Action[] {
  type Meta = { severity: number; fail: boolean; stale: boolean };
  const merge = (seen: Meta | undefined, r: CheckResult): Meta => ({
    severity: Math.min(seen?.severity ?? 9, SEVERITY[r.severity]),
    fail: (seen?.fail ?? false) || r.status === "fail",
    stale: (seen?.stale ?? false) || r.freshness === "stale" || r.freshness === "conflict",
  });
  const byId = new Map<string, Meta>();
  const byWork = new Map<string, Meta>();
  for (const r of results) {
    for (const a of r.actions) {
      byId.set(a.id, merge(byId.get(a.id), r));
      const wk = workKey(a);
      byWork.set(wk, merge(byWork.get(wk), r));
    }
  }
  const metaOf = (a: Action): Meta | undefined => {
    const m1 = byId.get(a.id);
    const m2 = byWork.get(workKey(a));
    if (!m1) return m2;
    if (!m2) return m1;
    return { severity: Math.min(m1.severity, m2.severity), fail: m1.fail || m2.fail, stale: m1.stale || m2.stale };
  };
  const tier = (a: Action) => {
    const r = metaOf(a);
    if (a.blocking.some((b) => RECORD_ID.test(b))) return 0;
    if (a.blocking.some((b) => SCOPE_TOKENS.has(b))) return 1;
    return r?.fail ? 2 : r?.stale ? 3 : 4;
  };
  return actions
    .map((a, i) => ({ a, i, t: tier(a), s: metaOf(a)?.severity ?? 9 }))
    .sort((x, y) => x.t - y.t || x.s - y.s || x.i - y.i)
    .map((x) => x.a);
}

function relatedTo(m: Model, req: string, impacts: readonly ChangeImpact[]): Set<string> {
  const decisions = m.decisions.filter((d) => d.requirements.includes(req));
  const ids = new Set([req, ...decisions.map((d) => d.id), ...decisions.flatMap((d) => d.obligations.map((o) => o.id))]);
  for (const imp of impacts) if (ids.has(imp.decision)) ids.add(imp.id);
  return ids;
}

/** Obligations of live decisions that a person waived: nothing asks to run them, so what needs their test stays unproven. */
export function waivedObligations(m: Model, forReq?: string): string[] {
  return m.decisions
    .filter((d) => !DEAD.has(d.status) && (forReq === undefined || d.requirements.includes(forReq)))
    .flatMap((d) => d.obligations.filter((o) => o.candidate === d.selected && o.status === "waived").map((o) => o.id));
}

/** Every pending action, ranked; actions for the user are listed apart from those the agent can do now. */
export function nextActions(m: Model, results: readonly CheckResult[], opts: NextOptions = {}): { agent: Action[]; waiting_on_user: Action[] } {
  const impacts = opts.impacts ?? [];
  // attest refuses a waived obligation, so a rule's request to run one would be a dead end: a person's waiver stands.
  const waived = new Set(m.decisions.flatMap((d) => d.obligations.filter((o) => o.status === "waived").map((o) => o.id)));
  // Compute each requirement's link_code action once; its blocking ID also identifies narrower rule link_code actions to drop.
  const linkActions = m.requirements.flatMap((r) => [linkCodeAction(r, m.code), unlinkGoneAction(r, m.code)].filter((a): a is Action => a !== null));
  const { actions: recActions, blockedAttest } = recordActions(m, results, impacts, linkActions);
  const linking = new Set(linkActions.flatMap((a) => a.blocking));
  const refused = (a: Action) =>
    (a.do.argv[1] === "attest" && (waived.has(a.do.argv[2] ?? "") || blockedAttest.has(a.do.argv[2] ?? ""))) || (a.kind === "link_code" && a.blocking.length === 0 && a.do.argv[1] === "req" && a.do.argv[2] === "link" && linking.has(a.do.argv[3] ?? ""));
  // Requests for the same work merge, as actionsOf merges the rules': a decision's cite requests become one Action.
  const all = ranked(mergeActions([...actionsOf(results), ...recActions]), results).filter((a) => !refused(a));
  const related = opts.for === undefined ? null : relatedTo(m, opts.for, impacts);
  const kept = related === null ? all : all.filter((a) => a.blocking.some((b) => related.has(b)) || a.do.argv.some((x) => related.has(x)));
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  return {
    agent: kept.filter((a) => a.actor !== "user").slice(0, limit),
    waiting_on_user: kept.filter((a) => a.actor === "user").slice(0, limit),
  };
}

export interface ObligationTemplateOut {
  kind: ObligationKind;
  subject: string;
  /** Name the obligation with this key, or keep the file path, so the rule recognizes the proof. */
  obligation_key: string;
  file: string;
  content: string;
}

/**
 * The test skeletons that "obligation_missing" actions send the agent here for: those whose argv is this very
 * invocation (`next`, or `next --for <REQ>`). Each fails until it is filled in (rules/templates.ts).
 */
export function templatesFor(m: Model, results: readonly CheckResult[], shown: readonly Action[], invocation: readonly string[]): ObligationTemplateOut[] {
  const ids = new Set(shown.map((a) => a.id));
  const shownWork = new Set(shown.map(workKey));
  const want = JSON.stringify(["flareplan", ...invocation]);
  const forReq = invocation[1] === "--for" ? invocation[2] : undefined;
  const out = new Map<string, ObligationTemplateOut>();
  for (const r of results) {
    for (const a of r.actions) {
      const kind = a.why.params.kind;
      if (!(ids.has(a.id) || shownWork.has(workKey(a))) || a.why.template !== "obligation_missing" || JSON.stringify(a.do.argv) !== want) continue;
      if (typeof kind !== "string" || !OBLIGATION_KINDS.has(kind) || !CodeKey.safeParse(r.subject).success) continue;
      const k = kind as ObligationKind;
      const max = m.requirements.find((x) => x.id === forReq)?.input.semantics.max_propagation_seconds ?? null;
      const t = obligationTemplate(k, { subject: r.subject, ...(k === "propagation-measure" ? { maxSeconds: max } : {}) });
      out.set(t.file, { kind: k, subject: r.subject, obligation_key: obligationKey(k, r.subject), file: t.file, content: t.content });
    }
  }
  return [...out.values()];
}

// --- attempts (spec §13.3) ----------------------------------------------------------------------------------------

const ATTEMPTS = "next/attempts.json";
/** Per action: the attempts so far and the trace its verb had left when `next` last listed it. */
const Attempts = z.record(z.string(), z.object({ n: z.int().min(0), trace: z.string().nullable() }));

/**
 * What the agent running this action's verb leaves behind, as it stands now: the obligation's last run for
 * `attest`, the decision's inputs for `review` of a recorded decision (an attest run or a person's review changes
 * only its revision), the requirement for `req`, the account snapshot for `inspect --account`. null for a verb that
 * leaves nothing FlarePlan can tell apart from other changes.
 */
function traceOf(m: Model, a: Action): string | null {
  const [, verb, sub, id] = a.do.argv;
  if (verb === "attest") return m.decisions.flatMap((d) => d.obligations).find((o) => o.id === sub)?.last_run?.run ?? null;
  if (verb === "review") return m.decisions.find((d) => d.id === a.why.params.existing)?.inputs_digest ?? null;
  // A link or an unlink is attempted by changing the links, not by any other edit of the requirement.
  if (verb === "req") {
    const req = m.requirements.find((r) => r.id === id);
    return req === undefined ? null : sub === "link" || sub === "unlink" ? JSON.stringify(req.input.links?.code ?? []) : req.digest;
  }
  return verb === "inspect" && sub === "--account" ? (m.account?.id ?? null) : null;
}

/**
 * Counts, per action, the attempts that left it pending: its verb's trace changed since `next` last listed it, so
 * the agent acted and the action is still there (spec §13.3). Listing an action again is no attempt. A verb that
 * leaves no trace, a run that failed before writing anything, and an action for the user (not the agent's to retry)
 * stay at 0. Counts of actions that are no longer pending are dropped, so a resolved action starts over. Kept in
 * privateDir, outside the repository. Actions beyond the display limit report their saved counts and keep their
 * previous traces.
 */
// shortcut: two attempts between two listings count once; read the runs under privateDir/attest if that hides a loop.
export async function countAttempts(
  root: StateRoot,
  m: Model,
  ordered: readonly Action[],
  pending: ReadonlySet<string>,
  displayLimit = Number.POSITIVE_INFINITY,
): Promise<Action[]> {
  const path = await safePath(root.privateDir, ATTEMPTS);
  let text: string | null = null;
  try {
    text = await readFileCapped(path, 1024 * 1024);
  } catch (e) {
    if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
  }
  let prev: z.infer<typeof Attempts> = {};
  try {
    const r = Attempts.safeParse(JSON.parse(text ?? "{}"));
    if (r.success) prev = r.data;
  } catch {
    // A torn counter starts over: it is a hint, not evidence.
  }
  const counts: z.infer<typeof Attempts> = {};
  for (const [id, c] of Object.entries(prev)) if (pending.has(id)) counts[id] = c;
  const out = ordered.map((a, index) => {
    if (a.actor === "user") return a;
    const before = prev[a.id];
    if (index >= displayLimit) return { ...a, attempts: before?.n ?? 0 };
    const trace = traceOf(m, a);
    const n = before === undefined ? 0 : before.n + (trace !== null && trace !== before.trace ? 1 : 0);
    counts[a.id] = { n, trace };
    return { ...a, attempts: n };
  });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(counts)}\n`, 0o600);
  return out;
}
