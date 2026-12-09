import { codeSnapshotUntrusted } from "../collect/code/snapshot.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { openLedger } from "../core/ledger.ts";
import type { StateRoot } from "../core/paths.ts";
import { redactOutput } from "../core/redact.ts";
import type { Action } from "../core/schema/actions.ts";
import { AnyId, UNSAFE_CHARS } from "../core/schema/common.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { countAttempts, nextActions, type ObligationTemplateOut, STUCK_AFTER, templatesFor, waivedObligations } from "../protocol/next.ts";
import { ALL_RULES } from "../rules/index.ts";
import { configMainUntrusted } from "../rules/binding-declared-vs-used.ts";
import { doClassUntrusted } from "../rules/do-class-declaration.ts";
import { scanGapUntrusted, staleDepsUntrusted } from "../rules/heuristic-support.ts";
import { configQueueUntrusted } from "../rules/queues-consumer-dlq.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/** At most this many actions in the brief form: `next --brief` and the SessionStart hook (spec §13.6). */
export const BRIEF_ACTIONS = 5;
/** Record IDs named after "blocks" in one brief line. */
export const BRIEF_BLOCKS = 5;
const TEMPLATE = /^[a-z0-9_.-]{1,80}$/;
const UNSAFE = new RegExp(`[${UNSAFE_CHARS}]`, "u");

export interface NextPlan {
  m: Model;
  results: CheckResult[];
  /** Every pending action, before --for and --limit. */
  pending: { agent: Action[]; waiting_on_user: Action[] };
  /** The actions to list, after --for and --limit. */
  plan: { agent: Action[]; waiting_on_user: Action[] };
  waived: string[];
}

/** next's lists before attempts are counted. The SessionStart hook stops here, so it never moves the attempt counter. */
export async function planNext(root: StateRoot, now: string, opts: { limit?: number; for?: string } = {}): Promise<NextPlan> {
  const m = await loadModel(root, { now });
  const forReq = opts.for;
  if (forReq !== undefined && !m.requirements.some((r) => r.id === forReq)) {
    const known = m.requirements.map((r) => r.id);
    throw new FlareplanError("E_NOT_FOUND", { path: "argv", expected: "an existing requirement ID", got: forReq, allowed: known, did_you_mean: didYouMean(forReq, known) });
  }
  const results = await runChecks(m, ALL_RULES, fileCheckCache(root));
  const impacts = await (await openLedger(root)).list("ChangeImpact");
  // Nothing asks to run waived obligations, so they are named apart: what needs their test stays unproven.
  return { m, results, pending: nextActions(m, results, { impacts }), plan: nextActions(m, results, { impacts, ...opts }), waived: waivedObligations(m, forReq) };
}

/** The counts that open next's summary and its brief form. */
export function countsOf(p: { agent: readonly Action[]; user: readonly Action[]; stuck: readonly string[]; templates: readonly ObligationTemplateOut[]; waived: readonly string[] }): string[] {
  const counts = [`${p.agent.length} for the agent`, `${p.user.length} waiting on the user`];
  if (p.stuck.length > 0) counts.push(`${p.stuck.length} stuck after ${STUCK_AFTER}+ attempts`);
  if (p.templates.length > 0) counts.push(`${p.templates.length} test templates`);
  if (p.waived.length > 0) counts.push(`${p.waived.length} waived by a person, not proven`);
  return counts;
}

/**
 * The brief form of next (spec §13.6): the counts, then up to BRIEF_ACTIONS actions, the agent's first, each as its
 * ID, kind, actor, template and the record IDs it blocks. Never argv, params, options or done_when: they carry code
 * keys, config names and other text from the repository, which `trust` (it pins only flareplan.yaml) does not vouch for.
 */
export function briefText(p: { agent: readonly Action[]; user: readonly Action[]; counts: readonly string[]; repoArg?: string; repeatFlags?: readonly string[] }): string {
  const all = [...p.agent, ...p.user];
  const lines = all.slice(0, BRIEF_ACTIONS).map((a) => {
    const blocks = a.blocking.filter((b) => AnyId.safeParse(b).success);
    // A large project can block hundreds of records: name a few, so the brief stays under Claude Code's context cap.
    const named = blocks.length > BRIEF_BLOCKS ? `${blocks.slice(0, BRIEF_BLOCKS).join(" ")} and ${blocks.length - BRIEF_BLOCKS} more` : blocks.join(" ");
    return `- ${a.id} ${a.kind} (${a.actor}): ${TEMPLATE.test(a.why.template) ? a.why.template : "unnamed"}${blocks.length > 0 ? ` blocks ${named}` : ""}`;
  });
  if (all.length > 0) {
    const same = p.repeatFlags?.length ? ` (reuse the original ${p.repeatFlags.join(" and ")} values)` : "";
    lines.push(`${all.length > BRIEF_ACTIONS ? `Showing ${BRIEF_ACTIONS} of ${all.length}. ` : ""}flareplan next --json${p.repoArg ?? ""}${same} gives the command for each.`);
  }
  return [`FlarePlan next: ${p.counts.join(", ")}`, ...lines].join("\n");
}

/** flareplan next [--limit n] [--for REQ] [--brief]: what to do next, ranked; questions for the user are listed apart (spec §13.3). */
export const next: Command = (argv, ctx) =>
  runCommand(ctx, "next", argv, { limit: "string", for: "string", brief: "boolean" }, async ({ flags, positionals, known }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan next [--limit <n>] [--for <REQ-…>] [--brief]", got: positionals.join(" ") });
    let limit: number | undefined;
    if (typeof flags.limit === "string") {
      limit = Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "--limit <a positive integer>", got: flags.limit });
    }
    const root = await stateRootFor(flags, ctx);
    const forReq = typeof flags.for === "string" ? flags.for : undefined;
    const { m, results, pending, plan, waived } = await planNext(root, ctx.now, { ...(limit === undefined ? {} : { limit }), ...(forReq === undefined ? {} : { for: forReq }) });
    const brief = flags.brief === true && flags.json !== true;
    const ordered = [...plan.agent, ...plan.waiting_on_user];
    const pendingIds = new Set([...pending.agent, ...pending.waiting_on_user].map((a) => a.id));
    const actions = await countAttempts(root, m, ordered, pendingIds, brief ? BRIEF_ACTIONS : undefined);
    const agent = actions.filter((a) => a.actor !== "user");
    const user = actions.filter((a) => a.actor === "user");
    const stuck = actions.filter((a) => a.attempts >= STUCK_AFTER).map((a) => a.id);
    const templates = templatesFor(m, results, actions, forReq === undefined ? ["next"] : ["next", "--for", forReq]);
    const counts = countsOf({ agent, user, stuck, templates, waived });
    const repeatFlags: string[] = [];
    let repoArg = "";
    if (brief) for (const name of ["repo", "state-dir", "for", "limit"]) {
      const value = flags[name];
      if (typeof value !== "string") continue;
      const arg = ` --${name}='${value.replaceAll("'", "'\\''")}'`;
      if (UNSAFE.test(value) || redactOutput(value, known) !== value || redactOutput(arg, known) !== arg) {
        repeatFlags.push(`--${name}`);
      } else repoArg += arg;
    }
    return {
      parts: {
        results: [{ agent: agent.map((a) => a.id), waiting_on_user: user.map((a) => a.id), stuck, templates, waived }],
        actions,
        errors: [],
        untrusted: [...configQueueUntrusted(m, actions), ...configMainUntrusted(m, actions), ...doClassUntrusted(m, actions), ...scanGapUntrusted(m, actions), ...staleDepsUntrusted(m, actions), ...codeSnapshotUntrusted(m.code)],
        summary: counts.join(", "),
      },
      ...(brief ? { render: () => briefText({ agent, user, counts, repoArg, repeatFlags }) } : {}),
    };
  });
