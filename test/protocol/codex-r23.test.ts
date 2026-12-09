import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codeSnapshotUntrusted } from "../../src/collect/code/snapshot.ts";
import { loadModel } from "../../src/core/engine.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-09T10:00:00.000Z";

describe("Codex round-23 protocol rebase findings", () => {
  describe("R23-3 drops confirmed-deleted watched and cited code digests on review --rebase", () => {
    it("stops firing code_changed after rebasing when a deleted watched main file is absent on disk", async () => {
      const t = await tempRepo();
      try {
        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
        tpl.decision.key = "booking-path";
        tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "src/index.ts" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "src/*.ts" });
        await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

        const initial = await t.run(["review", FILE], T1);
        expect(initial.env.errors).toEqual([]);
        const decId = (initial.env.results[0] as { decision: { id: string } }).decision.id;
        const initialRev = (initial.env.results[0] as { decision: { revision: string } }).decision.revision;
        const initialModel = await loadModel(t.root, { now: T1 });
        expect(initialModel.decisions[0]!.deps.code["src/index.ts"]).toMatch(/^sha256:/);

        // Delete the configured entrypoint `src/index.ts`: scan records config gap `{ item: "wrangler.jsonc#main", reason: "not_configured" }` and separates the raw path into untrusted.
        await rm(join(t.repo, "src/index.ts"));

        const mAfterDelete = await loadModel(t.root, { now: T2 });
        expect(mAfterDelete.code.scope.not_examined).toContainEqual({ item: "wrangler.jsonc#main", reason: "not_configured" });
        expect(codeSnapshotUntrusted(mAfterDelete.code)).toContainEqual({
          source: "wrangler.jsonc#main",
          provenance: "observed",
          text: "src/index.ts",
        });

        // Before rebase: both exact and glob watches fire on the deleted file.
        const explainBeforeRebase = await t.run(["explain", decId], T2);
        expect(explainBeforeRebase.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "src/index.ts" }, status: "fired" }),
            expect.objectContaining({ predicate: { code_changed: "src/*.ts" }, status: "fired" }),
          ]),
        });

        // Rebase: must advance revision and drop the confirmed-deleted file digest instead of keeping the old sha256.
        const rebased = await t.run(["review", FILE, "--rebase"], T2);
        expect(rebased.env.errors).toEqual([]);
        const rebasedRev = (rebased.env.results[0] as { decision: { revision: string } }).decision.revision;
        expect(rebasedRev).not.toBe(initialRev);

        const mRebased = await loadModel(t.root, { now: T2 });
        const dRebased = mRebased.decisions.find((d) => d.id === decId)!;
        expect(dRebased.deps.code["src/index.ts"]).toBeUndefined();

        // Immediately after rebase: must not still report `fired`.
        const explainAfterRebase = await t.run(["explain", decId], T2);
        expect(explainAfterRebase.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "src/index.ts" }, status: "not_evaluated" }),
            expect.objectContaining({ predicate: { code_changed: "src/*.ts" }, status: "not_evaluated" }),
          ]),
        });
      } finally {
        await t.done();
      }
    });

    it("safety control: retains last verified digest on review --rebase when watched main is symlinked instead of deleted", async () => {
      const t = await tempRepo();
      try {
        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
        tpl.decision.key = "booking-path";
        tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "src/index.ts" });
        await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

        const initial = await t.run(["review", FILE], T1);
        const decId = (initial.env.results[0] as { decision: { id: string } }).decision.id;
        const originalDigest = (await loadModel(t.root, { now: T1 })).decisions[0]!.deps.code["src/index.ts"];
        expect(originalDigest).toMatch(/^sha256:/);

        const originalText = await readFile(join(t.repo, "src/index.ts"), "utf8");
        await writeFile(join(t.repo, "src/real-index.ts"), originalText);
        await rm(join(t.repo, "src/index.ts"));
        await symlink("./real-index.ts", join(t.repo, "src/index.ts"));

        const rebased = await t.run(["review", FILE, "--rebase"], T2);
        expect(rebased.env.errors).toEqual([]);
        const dRebased = (await loadModel(t.root, { now: T2 })).decisions.find((d) => d.id === decId)!;
        expect(dRebased.deps.code["src/index.ts"]).toBe(originalDigest);
      } finally {
        await t.done();
      }
    });
  });
});
