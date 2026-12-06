import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import { fakeRunner, NOW, run, sandbox, seedDecision, writeUserConfig } from "../protocol/helpers-15b.ts";

it.each(["edit", "delete"])("invalidates a cached proof after an %s of a test outside the source scan", async (change) => {
  const s = await sandbox("booking-d1");
  try {
    const file = "tests/claims.test.ts";
    const subject = "d1.check-then-act:src/booking.ts#claimSlot";
    await writeFile(join(s.repo, "src/booking.ts"), `export async function claimSlot(env: { DB: D1Database }, id: string) {
      const row = await env.DB.prepare("SELECT booked_by FROM slots WHERE id = ?").bind(id).first();
      if (row?.booked_by) return false;
      await env.DB.prepare("UPDATE slots SET booked_by = ? WHERE id = ?").bind("guest", id).run();
      return true;
    }`);
    const m = await loadModel(await s.root(), { now: NOW });
    expect(m.code.facts.some((f) => f.key === subject)).toBe(true);
    const source = m.code.files.find((f) => f.path === "src/booking.ts")!;
    const { obligation } = await seedDecision(s, { subject, file, codeDeps: { [subject]: source.digest } });
    await writeUserConfig(s);
    expect((await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }))).exit).toBe(0);
    const check = async () => (await run(s, ["check"])).env.results.find((r) => (r as { rule: string }).rule === "d1.check-then-act");
    expect(await check()).toMatchObject({ status: "pass" });
    expect((await loadModel(await s.root(), { now: NOW })).code.files.some((f) => f.path === file)).toBe(false);
    if (change === "edit") await writeFile(join(s.repo, file), "// changed after attest\n");
    else await unlink(join(s.repo, file));
    expect(await check()).toMatchObject({
      status: "unknown",
      reused: false,
      actions: expect.arrayContaining([expect.objectContaining({ kind: "resolve_conflict", done_when: expect.stringContaining(file) })]),
    });
  } finally {
    await s.cleanup();
  }
});
