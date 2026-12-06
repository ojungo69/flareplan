import { actionsOf } from "../core/actions.ts";
import { fileCheckCache, loadModel, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { renderSummary } from "../report/markdown.ts";
import { ALL_RULES, hasCountedFail } from "../rules/index.ts";
import { type Command, runCommand, stateRootFor, summaryOf } from "./context.ts";

/** flareplan check: re-snapshots the code and recomputes only the rules whose inputs changed. */
export const check: Command = (argv, ctx) =>
  runCommand(ctx, "check", argv, { strict: "boolean" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const root = await stateRootFor(flags, ctx);
    const results = await runChecks(await loadModel(root, { now: ctx.now }), ALL_RULES, fileCheckCache(root));
    const actions = actionsOf(results);
    return {
      parts: { results, actions, errors: [], summary: summaryOf(results, actions), failed: hasCountedFail(results, flags.strict === true) },
      render: renderSummary,
    };
  });
