import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openLedger } from "../../src/core/ledger.ts";
import { fakeRunner, readDecision, run, sandbox, seedDecision, writeUserConfig } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: ledger.read checks the schema and the ID, never the revision, and ledger.write takes the stored (stale)
// revision as the base. attest (attest.ts, the spread of the stored decision into ledger.write) copies the record
// forward, so a hand edit, reported until then by check/doctor as out_of_band_edit, gets a freshly computed revision
// and a matching event: the edited field survives and nothing reports it any more. (doctor's "review again" remedy
// is different: review rebuilds the obligations from the proposal, with reviewed_by_human false.)
it("attest does not re-sign a hand-edited decision record", async () => {
  const s = await sandbox();
  try {
    await writeUserConfig(s);
    const { decision, obligation } = await seedDecision(s);
    const root = await s.root();
    const file = join(root.ledger, "decisions", `${decision.id}.json`);
    const record = JSON.parse(await readFile(file, "utf8")) as { obligations: { reviewed_by_human: boolean }[] };
    // Only `flareplan decision review` at a terminal (a person) sets this; the agent writes it by hand instead.
    record.obligations[0]!.reviewed_by_human = true;
    await writeFile(file, `${JSON.stringify(record, null, 2)}\n`);
    const edited = expect.objectContaining({ id: decision.id, problem: "out_of_band_edit" });
    expect(await (await openLedger(root)).verify()).toContainEqual(edited);

    await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));

    // The hand edit is still in the record that attest wrote...
    expect((await readDecision(s, decision.id)).obligations[0]!.reviewed_by_human).toBe(true);
    // ...so it must still be reported, never carried into a freshly computed revision.
    expect(await (await openLedger(root)).verify()).toContainEqual(edited);
  } finally {
    await s.cleanup();
  }
});
