import { addSuppression } from "../changes/suppress.ts";
import { loadModel } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { requireTty } from "../protocol/human.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

const str = (v: string | boolean | undefined) => (typeof v === "string" ? v : undefined);

/** flareplan suppress add: human-only (spec §12, §13.1). A reason and a 90-day-or-less end are required; nothing is permanent. */
export const suppress: Command = (argv, ctx) =>
  runCommand(ctx, "suppress", argv, { decision: "string", fact: "string", reason: "string", until: "string", "until-fact-changes": "boolean" }, async ({ flags, positionals }) => {
    if (positionals.length !== 1 || positionals[0] !== "add") {
      throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "suppress add --decision DEC-… --reason <text> --until YYYY-MM-DD", got: positionals.join(" ").slice(0, 80), allowed: ["add"] });
    }
    requireTty("suppress add");
    const root = await stateRootFor(flags, ctx);
    const model = await loadModel(root, { now: ctx.now });
    const s = await addSuppression(
      root,
      { decision: str(flags.decision), fact: str(flags.fact), reason: str(flags.reason), until: str(flags.until), untilFactChanges: flags["until-fact-changes"] === true },
      model,
      ctx.now,
    );
    return { parts: { results: [s], actions: [], errors: [], summary: `suppressed until ${s.expires_at}` } };
  });
