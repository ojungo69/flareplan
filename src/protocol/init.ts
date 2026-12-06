import { FlareplanError } from "../core/errors.ts";
import { readFileCapped, safePath, type StateRoot } from "../core/paths.ts";

// Owner: plan Task 16 (wave 2), which implements `init` and replaces this body. `start` (Task 15A) calls it
// to initialize on first use (spec §13.1). shortcut: until then an existing flareplan.yaml counts as initialized
// and a missing one is an error.
export async function ensureInitialized(root: StateRoot, _opts: { now: string; project?: string }): Promise<{ created: boolean }> {
  try {
    await readFileCapped(await safePath(root.root, "flareplan.yaml"), 256 * 1024);
    return { created: false };
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") {
      throw new FlareplanError("E_INTERNAL", { expected: "init (plan Task 16)", got: "flareplan.yaml missing" });
    }
    throw e;
  }
}
