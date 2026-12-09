import { FlareplanError } from "../core/errors.ts";
import { initProject } from "../protocol/init.ts";
import { type Command, runCommand, stateRootFor } from "./context.ts";

/** flareplan init [--state-dir <dir>] [--project <key>]: creates the state root and registers the project; safe to repeat. */
export const init: Command = (argv, ctx) =>
  runCommand(ctx, "init", argv, { project: "string" }, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const root = await stateRootFor(flags, ctx);
    const { created, project } = await initProject(root, typeof flags.project === "string" ? { project: flags.project } : {});
    return {
      parts: {
        // No absolute path: the repo path is private to this machine.
        results: [{ init: { created, project, state_root: typeof flags["state-dir"] === "string" ? "--state-dir" : ".flareplan" } }],
        actions: [],
        errors: [],
        summary: created ? `initialized project ${project}` : `already initialized: project ${project}`,
      },
    };
  });
