import { chmod, lstat, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { writeAdr } from "../../src/protocol/review.ts";
import { NOW, run, sandbox, seedDecision } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// After writeAdr has read an unchanged ADR, its name is swapped for a link to a file outside the state root: the
// race a path-based lstat and chmod would lose. One shot, armed by the test.
const swap = vi.hoisted(() => ({ adr: null as string | null, target: "" }));
vi.mock(import("../../src/core/paths.ts"), async (original) => {
  const real = await original();
  return {
    ...real,
    readFileCapped: async (...args: Parameters<typeof real.readFileCapped>) => {
      const text = await real.readFileCapped(...args);
      if (swap.adr !== null && args[0].endsWith(`/${swap.adr}`)) {
        swap.adr = null;
        await rm(args[0]);
        await symlink(swap.target, args[0]);
      }
      return text;
    },
  };
});

it("never tightens a file outside the state root through a link swapped in for an unchanged ADR", async () => {
  const s = await sandbox();
  try {
    const stateDir = join(s.home, "private-state");
    expect((await run(s, ["start", "Two people must never book the same slot", "--state-dir", stateDir])).env.errors).toEqual([]);
    const root = await resolveStateRoot({ repo: s.repo, stateDir });
    const { decision } = await seedDecision(s, { root });
    const m = await loadModel(root, { now: NOW });
    const adr = await writeAdr(root, decision, m, "en", []);
    // Loose, so the unchanged ADR takes the tighten branch.
    await chmod(join(stateDir, adr), 0o644);
    const outside = join(s.home, "outside.txt");
    await writeFile(outside, "not FlarePlan's\n");
    await chmod(outside, 0o644);
    Object.assign(swap, { adr, target: outside });
    await expect(writeAdr(root, decision, m, "en", [])).rejects.toMatchObject({ code: "E_SYMLINK" });
    expect(swap.adr).toBeNull(); // control: the swap happened
    expect((await lstat(outside)).mode & 0o777).toBe(0o644);
  } finally {
    await s.cleanup();
  }
});
