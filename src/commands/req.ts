import { join } from "node:path";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { answerRequirement, linkRequirement, openQuestions, unlinkRequirement } from "../protocol/requirements.ts";
import { cliPath } from "../protocol/review.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const USAGE = "flareplan req answer REQ-… Q-… --value <v> | req link REQ-… --code <key> | req unlink REQ-… --code <key>";
const SUBCOMMANDS = ["answer", "link", "unlink"];

/** flareplan req answer | req link | req unlink (spec §13.1). The remaining questions of the requirement come back as actions. */
export const req: Command = (argv, ctx) =>
  runCommand(ctx, "req", argv, { value: "string", code: "string" }, async ({ flags, positionals: [sub, id, ...rest] }) => {
    const answer = sub === "answer" && id !== undefined && rest.length === 1 && typeof flags.value === "string" && flags.code === undefined;
    const byCode = (sub === "link" || sub === "unlink") && id !== undefined && rest.length === 0 && typeof flags.code === "string" && flags.value === undefined;
    if (!answer && !byCode) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: USAGE, got: [sub, id, ...rest].filter((x) => x !== undefined).join(" ") || "missing", allowed: SUBCOMMANDS, did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS) });
    }
    const root = await stateRootFor(flags, ctx);
    const r = answer
      ? await answerRequirement(root, id!, rest[0]!, flags.value as string)
      : sub === "unlink"
        ? await unlinkRequirement(root, id!, flags.code as string)
        : await linkRequirement(root, id!, flags.code as string, ctx.now);
    // What start drafted stays open until it is confirmed.
    const questions = await openQuestions(root, r, undefined, ctx.now);
    return {
      parts: {
        results: [{ requirement: r.id, file: cliPath(root, join(root.root, r.file)), digest: r.digest, input: r.input }],
        actions: questions,
        errors: [],
        summary: `${r.id} ${answer ? "answered" : sub === "unlink" ? "unlinked" : "linked"}: open questions ${questions.length}`,
      },
    };
  });
