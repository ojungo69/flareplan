import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { run, sandbox } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: init.ts gives a state root under FLAREPLAN_HOME the home's modes ("0700 directories, 0600 files", spec §6.1),
// but the writers that run next do not: requirements.ts writeInput, proposal.ts (createFileExclusive(..., 0o644)) and
// ledger.ts (writeFileAtomic's 0o644 default, mkdir without a mode) create group- and world-readable entries there.
async function looseEntries(dir: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const st = await lstat(path);
    if ((st.mode & 0o077) !== 0) out.push(`${rel}${name} ${(st.mode & 0o777).toString(8)}`);
    if (st.isDirectory()) out.push(...(await looseEntries(path, `${rel}${name}/`)));
  }
  return out;
}

it("start keeps a private state root under FLAREPLAN_HOME at 0700 directories and 0600 files", async () => {
  const s = await sandbox();
  try {
    const stateDir = join(s.home, "private-state");
    const res = await run(s, ["start", "Two people must never book the same slot", "--state-dir", stateDir]);
    expect(res.env.errors).toEqual([]);
    expect(await looseEntries(stateDir)).toEqual([]);
  } finally {
    await s.cleanup();
  }
});
