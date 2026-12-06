import { FlareplanError } from "../core/errors.ts";
import { start as startProtocol } from "../protocol/start.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/** flareplan start "<free text>" (spec §5 step 1, §13.1). */
export const start: Command = (argv, ctx) =>
  runCommand(ctx, "start", argv, {}, async ({ flags, positionals }) => {
    if (positionals.length !== 1) {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: 'flareplan start "<the requirement in your words>"', got: `${positionals.length} arguments` });
    }
    const r = await startProtocol(await stateRootFor(flags, ctx), positionals[0]!, ctx.now);
    const d = r.discover;
    return {
      parts: {
        // The Directory is not read by start; discover REQ reads it.
        results: [{ requirement: r.requirement, file: r.requirementFile, created: r.created, scaffold: r.scaffold, ...d, directory: { status: "not_checked" } }],
        actions: r.questions,
        errors: [],
        summary: `${r.requirement} ${r.created ? "drafted" : "reused"}: capabilities ${d.capabilities.length} (${d.capabilities_source ?? "declared"}), candidates ${d.candidates.length}, questions ${r.questions.length}`,
      },
    };
  });
