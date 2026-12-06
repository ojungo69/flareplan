import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { openLedger } from "../core/ledger.ts";
import { countAttempts, nextActions, STUCK_AFTER, templatesFor, waivedObligations } from "../protocol/next.ts";
import { ALL_RULES } from "../rules/index.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/** flareplan next [--limit n] [--for REQ]: what to do next, ranked; questions for the user are listed apart (spec §13.3). */
export const next: Command = (argv, ctx) =>
  runCommand(ctx, "next", argv, { limit: "string", for: "string" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan next [--limit <n>] [--for <REQ-…>]", got: positionals.join(" ") });
    let limit: number | undefined;
    if (typeof flags.limit === "string") {
      limit = Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "--limit <a positive integer>", got: flags.limit });
    }
    const root = await stateRootFor(flags, ctx);
    const m = await loadModel(root, { now: ctx.now });
    const forReq = typeof flags.for === "string" ? flags.for : undefined;
    if (forReq !== undefined && !m.requirements.some((r) => r.id === forReq)) {
      const known = m.requirements.map((r) => r.id);
      throw new FlareplanError("E_NOT_FOUND", { path: "argv", expected: "an existing requirement ID", got: forReq, allowed: known, did_you_mean: didYouMean(forReq, known) });
    }
    const results = await runChecks(m, ALL_RULES, fileCheckCache(root));
    const impacts = await (await openLedger(root)).list("ChangeImpact");
    const pending = nextActions(m, results, { impacts });
    const plan = nextActions(m, results, { impacts, ...(limit === undefined ? {} : { limit }), ...(forReq === undefined ? {} : { for: forReq }) });
    const shown = await countAttempts(root, m, [...plan.agent, ...plan.waiting_on_user], new Set([...pending.agent, ...pending.waiting_on_user].map((a) => a.id)));
    const agent = shown.filter((a) => a.actor !== "user");
    const user = shown.filter((a) => a.actor === "user");
    const stuck = shown.filter((a) => a.attempts >= STUCK_AFTER).map((a) => a.id);
    const templates = templatesFor(m, results, shown, forReq === undefined ? ["next"] : ["next", "--for", forReq]);
    // Nothing asks to run these, so they are named here: what needs their test stays unproven.
    const waived = waivedObligations(m, forReq);
    const counts = [`${agent.length} for the agent`, `${user.length} waiting on the user`];
    if (stuck.length > 0) counts.push(`${stuck.length} stuck after ${STUCK_AFTER}+ attempts`);
    if (templates.length > 0) counts.push(`${templates.length} test templates`);
    if (waived.length > 0) counts.push(`${waived.length} waived by a person, not proven`);
    return {
      parts: {
        results: [{ agent: agent.map((a) => a.id), waiting_on_user: user.map((a) => a.id), stuck, templates, waived }],
        actions: [...agent, ...user],
        errors: [],
        summary: counts.join(", "),
      },
    };
  });
