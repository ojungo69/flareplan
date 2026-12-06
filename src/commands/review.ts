import { resolve } from "node:path";
import { FlareplanError } from "../core/errors.ts";
import { reviewProposal } from "../protocol/review.ts";
import { renderSummary } from "../report/markdown.ts";
import { hasCountedFail } from "../rules/index.ts";
import { type Command, runCommand, stateRootFor, summaryOf } from "./context.ts";

/** flareplan review <proposal.json> */
export const review: Command = (argv, ctx) =>
  runCommand(ctx, "review", argv, { strict: "boolean" }, async ({ flags, positionals }) => {
    if (positionals.length !== 1) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "flareplan review <proposal.json>", got: positionals.join(" ") || "missing" });
    }
    const root = await stateRootFor(flags, ctx);
    const { decision, results, actions } = await reviewProposal(root, resolve(ctx.cwd, positionals[0]!), { now: ctx.now });
    const { id, revision, inputs_digest, status, review: reviewState } = decision;
    return {
      parts: {
        results: [{ decision: { id, revision, inputs_digest, status, review: reviewState } }, ...results],
        actions,
        errors: [],
        summary: summaryOf(results, actions, `${id}: `),
        failed: hasCountedFail(results, flags.strict === true),
      },
      render: renderSummary,
    };
  });
