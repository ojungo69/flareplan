import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run, type Sandbox, sandbox } from "../protocol/helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

describe("a command run before init", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
    await rm(join(s.repo, ".flareplan"), { recursive: true, force: true });
  });
  afterEach(() => s.cleanup());

  // Found in the B/C pilot: an agent reviewing an existing project runs check first and got a bare E_NOT_FOUND.
  it("says the state root is not initialized and gives init as the fix", async () => {
    for (const argv of [["check"], ["inspect"], ["next"]]) {
      const { exit, env } = await run(s, argv);
      expect(exit).toBe(2);
      expect(env.errors[0]).toMatchObject({ code: "E_NOT_FOUND", path: "flareplan.yaml", got: "missing", fix: { do: { argv: ["flareplan", "init"] } } });
    }
  });
});
