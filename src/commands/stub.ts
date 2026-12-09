import { FlareplanError } from "../core/errors.ts";
import { type Command, runCommand } from "./context.ts";

/** A registered verb whose owner has not landed yet: prints one envelope with E_INTERNAL (exit 5). */
export function notYet(name: string, owner: string): Command {
  return (argv, ctx) =>
    runCommand(ctx, name, argv, {}, async () => {
      throw new FlareplanError("E_INTERNAL", { expected: `implemented by ${owner}`, got: name });
    });
}
