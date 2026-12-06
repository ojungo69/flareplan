import { didYouMean, FlareplanError } from "../core/errors.ts";
import { answerRequirement, capabilitiesAction, capabilitiesSource, linkRequirement, requirementQuestions } from "../protocol/requirements.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const USAGE = "flareplan req answer REQ-… Q-… --value <v> | req link REQ-… --code <key>";
const SUBCOMMANDS = ["answer", "link"];

/** flareplan req answer | req link (spec §13.1). The remaining questions of the requirement come back as actions. */
export const req: Command = (argv, ctx) =>
  runCommand(ctx, "req", argv, { value: "string", code: "string" }, async ({ flags, positionals: [sub, id, ...rest] }) => {
    const answer = sub === "answer" && id !== undefined && rest.length === 1 && typeof flags.value === "string" && flags.code === undefined;
    const link = sub === "link" && id !== undefined && rest.length === 0 && typeof flags.code === "string" && flags.value === undefined;
    if (!answer && !link) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: USAGE, got: [sub, id, ...rest].filter((x) => x !== undefined).join(" ") || "missing", allowed: SUBCOMMANDS, did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS) });
    }
    const root = await stateRootFor(flags, ctx);
    const r = answer ? await answerRequirement(root, id!, rest[0]!, flags.value as string) : await linkRequirement(root, id!, flags.code as string, ctx.now);
    const questions = requirementQuestions(r);
    // Capabilities start guessed stay open until the agent confirms them.
    if ((await capabilitiesSource(root, r)) === "guessed") questions.push(capabilitiesAction(r, r.input.capabilities));
    return {
      parts: {
        results: [{ requirement: r.id, file: r.file, digest: r.digest, input: r.input }],
        actions: questions,
        errors: [],
        summary: `${r.id} ${answer ? "answered" : "linked"}: open questions ${questions.length}`,
      },
    };
  });
