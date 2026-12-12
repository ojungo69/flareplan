import { join } from "node:path";
import { loadModel } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { newProposal, validateProposal } from "../protocol/proposal.ts";
import { cliPath, readAgentJson, resolveAgentFile } from "../protocol/review.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const USAGE = "flareplan proposal new REQ-… --key <key> | proposal validate <proposal.json>";
const SUBCOMMANDS = ["new", "validate"];

/** flareplan proposal new | proposal validate (spec §13.1, §13.4). validate checks the shape and references only. */
export const proposal: Command = (argv, ctx) =>
  runCommand(ctx, "proposal", argv, { key: "string" }, async ({ flags, positionals: [sub, arg, ...rest] }) => {
    const isNew = sub === "new" && arg !== undefined && rest.length === 0 && typeof flags.key === "string";
    const isValidate = sub === "validate" && arg !== undefined && rest.length === 0 && flags.key === undefined;
    if (!isNew && !isValidate) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: USAGE, got: [sub, arg, ...rest].filter((x) => x !== undefined).join(" ") || "missing", allowed: SUBCOMMANDS, did_you_mean: didYouMean(sub ?? "", SUBCOMMANDS) });
    }
    const root = await stateRootFor(flags, ctx);
    if (isNew) {
      const scaffold = cliPath(root, join(root.root, await newProposal(root, arg!, flags.key as string, ctx.now)));
      return { parts: { results: [{ requirement: arg, scaffold }], actions: [], errors: [], summary: `scaffold ${scaffold}: replace every TODO marker, then flareplan review` } };
    }
    const { value, rel } = await readAgentJson(root, await resolveAgentFile(root, ctx.cwd, arg!), "a proposal JSON file");
    const [first, ...more] = validateProposal(value, await loadModel(root, { now: ctx.now }));
    if (first) throw new FlareplanError(first.code, first, more);
    return { parts: { results: [{ file: rel, valid: true }], actions: [], errors: [], summary: `${rel}: valid` } };
  });
