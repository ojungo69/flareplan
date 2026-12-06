import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import * as z from "zod";
import { actionsOf, makeAction } from "../core/actions.ts";
import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action } from "../core/schema/actions.ts";
import { CodeKey, type Severity } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { ChangeImpact, CheckResult, Decision } from "../core/schema/records.ts";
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

/** Actions about the records that no rule asks for: obligations to run, decisions to review, impacts to triage. */
function recordActions(m: Model, results: readonly CheckResult[], impacts: readonly ChangeImpact[]): Action[] {
  const asked = new Set(actionsOf(results).flatMap((a) => (a.do.argv[1] === "attest" ? [a.do.argv[2]] : [])));
  const out: Action[] = [];
  for (const d of m.decisions) {
    if (DEAD.has(d.status)) continue;
    for (const o of d.obligations) {
      // A waiver is a person's call and is not undone here; a strong pass needs nothing more.
      if (o.candidate !== d.selected || o.status === "waived" || (o.status === "passed" && o.strength === "strong") || asked.has(o.id)) continue;
      out.push(
        makeAction(`next:${o.id}`, {
          kind: "run_obligation",
          actor: "agent",
          blocking: [d.id],
          template: o.status === "open" ? "obligation_not_run" : o.status === "failed" ? "obligation_failed" : "obligation_weak",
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
  return out;
}

/** Decision blockers first, then scope tokens, then fails by severity, then stale evidence, then the rest (spec §13.3). */
function ranked(actions: readonly Action[], results: readonly CheckResult[]): Action[] {
  const from = new Map<string, { severity: number; fail: boolean; stale: boolean }>();
  for (const r of results) {
    for (const a of r.actions) {
      const seen = from.get(a.id);
      from.set(a.id, {
        severity: Math.min(seen?.severity ?? 9, SEVERITY[r.severity]),
        fail: (seen?.fail ?? false) || r.status === "fail",
        stale: (seen?.stale ?? false) || r.freshness === "stale" || r.freshness === "conflict",
      });
    }
  }
  const tier = (a: Action) => {
    const r = from.get(a.id);
    if (a.blocking.some((b) => RECORD_ID.test(b))) return 0;
    if (a.blocking.some((b) => SCOPE_TOKENS.has(b))) return 1;
    return r?.fail ? 2 : r?.stale ? 3 : 4;
  };
  return actions
    .map((a, i) => ({ a, i, t: tier(a), s: from.get(a.id)?.severity ?? 9 }))
    .sort((x, y) => x.t - y.t || x.s - y.s || x.i - y.i)
    .map((x) => x.a);
}

function relatedTo(m: Model, req: string, impacts: readonly ChangeImpact[]): Set<string> {
  const decisions = m.decisions.filter((d) => d.requirements.includes(req));
  const ids = new Set([req, ...decisions.map((d) => d.id), ...decisions.flatMap((d) => d.obligations.map((o) => o.id))]);
  for (const imp of impacts) if (ids.has(imp.decision)) ids.add(imp.id);
  return ids;
}

/** Every pending action, ranked; actions for the user are listed apart from those the agent can do now. */
export function nextActions(m: Model, results: readonly CheckResult[], opts: NextOptions = {}): { agent: Action[]; waiting_on_user: Action[] } {
  const impacts = opts.impacts ?? [];
  const seen = new Set<string>();
  const all = ranked([...actionsOf(results), ...recordActions(m, results, impacts)], results).filter((a) => !seen.has(a.id) && seen.add(a.id));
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
  const want = JSON.stringify(["flareplan", ...invocation]);
  const forReq = invocation[1] === "--for" ? invocation[2] : undefined;
  const out = new Map<string, ObligationTemplateOut>();
  for (const r of results) {
    for (const a of r.actions) {
      const kind = a.why.params.kind;
      if (!ids.has(a.id) || a.why.template !== "obligation_missing" || JSON.stringify(a.do.argv) !== want) continue;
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
const Attempts = z.record(z.string(), z.int().min(0));

/**
 * Counts, per action, how many times `next` handed it out before: 0 the first time. Counts of actions that are no
 * longer pending are dropped, so a resolved action starts over. Kept in privateDir, outside the repository.
 */
export async function countAttempts(root: StateRoot, shown: readonly Action[], pending: ReadonlySet<string>): Promise<Action[]> {
  const path = await safePath(root.privateDir, ATTEMPTS);
  let text: string | null = null;
  try {
    text = await readFileCapped(path, 1024 * 1024);
  } catch (e) {
    if (!(e instanceof FlareplanError && e.code === "E_NOT_FOUND")) throw e;
  }
  let prev: Record<string, number> = {};
  try {
    const r = Attempts.safeParse(JSON.parse(text ?? "{}"));
    if (r.success) prev = r.data;
  } catch {
    // A torn counter starts over: it is a hint, not evidence.
  }
  const counts: Record<string, number> = {};
  for (const [id, n] of Object.entries(prev)) if (pending.has(id)) counts[id] = n;
  const out = shown.map((a) => {
    const n = prev[a.id] === undefined ? 0 : prev[a.id]! + 1;
    counts[a.id] = n;
    return { ...a, attempts: n };
  });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify(counts)}\n`, 0o600);
  return out;
}
