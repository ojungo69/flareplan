import { chmod, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { addSuppression } from "../../src/changes/suppress.ts";
import { loadModel } from "../../src/core/engine.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { writeAdr } from "../../src/protocol/review.ts";
import { NOW, run, sandbox, seedDecision } from "../protocol/helpers-15b.ts";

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

it("an ADR and a suppression keep a private state root's 0700 directories and 0600 files", async () => {
  const s = await sandbox();
  try {
    const stateDir = join(s.home, "private-state");
    expect((await run(s, ["start", "Two people must never book the same slot", "--state-dir", stateDir])).env.errors).toEqual([]);
    const root = await resolveStateRoot({ repo: s.repo, stateDir });
    const { decision } = await seedDecision(s, { root });
    const m = await loadModel(root, { now: NOW });
    // review writes the ADR through writeAdr; `suppress add` needs a terminal, so call what it calls.
    const adr = await writeAdr(root, decision, m, "en", []);
    // An unchanged ADR is not rewritten; one an earlier version left loose is tightened all the same.
    await chmod(join(stateDir, adr), 0o644);
    await writeAdr(root, decision, m, "en", []);
    const until = new Date(Date.parse(NOW) + 7 * 86_400_000).toISOString().slice(0, 10);
    await addSuppression(root, { decision: decision.id, reason: "known churn", until }, m, NOW);
    expect(await looseEntries(stateDir)).toEqual([]);
  } finally {
    await s.cleanup();
  }
});

it("an unchanged ADR outside a private root keeps whatever mode it has", async () => {
  const s = await sandbox();
  try {
    // The repository's own .flareplan: not private, so FlarePlan neither tightens nor loosens what is there.
    const root = await s.root();
    const { decision } = await seedDecision(s);
    const m = await loadModel(root, { now: NOW });
    const adr = await writeAdr(root, decision, m, "en", []);
    await chmod(join(root.root, adr), 0o664);
    await writeAdr(root, decision, m, "en", []);
    expect((await lstat(join(root.root, adr))).mode & 0o777).toBe(0o664);
  } finally {
    await s.cleanup();
  }
});
