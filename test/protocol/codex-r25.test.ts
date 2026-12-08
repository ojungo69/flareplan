import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { digest } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { ProposalInput } from "../../src/core/schema/inputs.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { decisionInputsDigest } from "../../src/protocol/review.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-08T10:00:00.000Z";

async function setupLegacyGlobDecision(watchedGlob: string, overrides?: { reviewed?: boolean }) {
  const t = await tempRepo();
  const wranglerPath = join(t.repo, "wrangler.jsonc");
  await writeFile(wranglerPath, (await readFile(wranglerPath, "utf8")).replace(/^  "main": .*\n/m, ""));
  await writeFile(join(t.repo, "src/worker.js"), "export const ok = 1;\n");

  await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
  const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
  tpl.decision.key = "booking-path";
  tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
  tpl.not_selected[0].reconsider_when.push({ code_changed: watchedGlob });
  await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

  const rev = await t.run(["review", FILE], T1);
  expect(rev.env.errors).toEqual([]);
  const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

  const m0 = await loadModel(t.root, { now: T1 });
  const d0 = m0.decisions.find((d) => d.id === decId)!;
  const { code_globs_version: _v, ...restDeps } = d0.deps;
  const legacyDeps = {
    ...restDeps,
    code_globs: { ...d0.deps.code_globs, [watchedGlob]: d0.deps.code_globs?.[watchedGlob] ?? digest({}) },
  };
  const parsedProposal = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, FILE), "utf8")));
  const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d0;
  const judgment = {
    about: { requirement: "REQ-no-double-booking", candidate: "status-quo" },
    verdict: "insufficient" as const,
    reasoning: "checked legacy baseline",
    evidence: [],
    accepted: true,
    reason: null,
  };
  const legacyRecord = await (await openLedger(t.root)).write(
    "Decision",
    {
      ...content,
      ...(overrides?.reviewed ? { review: "reviewed" as const, judgments: [judgment] } : {}),
      deps: legacyDeps,
      inputs_digest: decisionInputsDigest(digest(parsedProposal), legacyDeps),
    },
    { expectRevision: revision, actor: overrides?.reviewed ? "human" : "agent", now: T1 },
  );
  return { t, decId, legacyRecord };
}

describe("Codex round-25 compatible legacy code_globs rebase finding", () => {
  it("R25-1 preserves reviewed decision and judgments on review --rebase when legacy code_globs are compatible and inputs are unchanged", async () => {
    const { t, decId, legacyRecord } = await setupLegacyGlobDecision("src/*.js", { reviewed: true });
    try {
      const rebased = await t.run(["review", FILE, "--rebase"], T2);
      expect(rebased.env.errors).toEqual([]);
      expect((rebased.env.results[0] as { decision: { revision: string } }).decision.revision).toBe(legacyRecord.revision);

      const after = await (await openLedger(t.root)).read("Decision", decId);
      expect(after?.review).toBe("reviewed");
      expect(after?.judgments).toHaveLength(1);
      expect(after?.deps.code_globs_version).toBeUndefined();
    } finally {
      await t.done();
    }
  });

  it("upgrades incompatible unnormalized legacy code_globs to version 2 on review --rebase even when matching set digest is empty", async () => {
    const { t, decId, legacyRecord } = await setupLegacyGlobDecision("./src/*.js", { reviewed: true });
    try {
      const before = await t.run(["explain", decId], T2);
      expect(before.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "./src/*.js" }, status: "not_evaluated" }),
        ]),
      });

      const rebased = await t.run(["review", FILE, "--rebase"], T2);
      expect(rebased.env.errors).toEqual([]);
      const rebasedDec = (rebased.env.results[0] as { decision: { revision: string } }).decision;
      expect(rebasedDec.revision).not.toBe(legacyRecord.revision);

      const after = await (await openLedger(t.root)).read("Decision", decId);
      expect(after?.deps.code_globs_version).toBe(2);

      const afterExplain = await t.run(["explain", decId], T2);
      expect(afterExplain.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "./src/*.js" }, status: "not_fired" }),
        ]),
      });
    } finally {
      await t.done();
    }
  });

  it("writes a new revision with code_globs_version 2 on review --rebase when a compatible watched file actually changes", async () => {
    const { t, decId, legacyRecord } = await setupLegacyGlobDecision("src/*.js", { reviewed: true });
    try {
      await writeFile(join(t.repo, "src/worker.js"), "export const ok = 2;\n");

      const rebased = await t.run(["review", FILE, "--rebase"], T2);
      expect(rebased.env.errors).toEqual([]);
      const rebasedDec = (rebased.env.results[0] as { decision: { revision: string } }).decision;
      expect(rebasedDec.revision).not.toBe(legacyRecord.revision);

      const after = await (await openLedger(t.root)).read("Decision", decId);
      expect(after?.deps.code_globs_version).toBe(2);
    } finally {
      await t.done();
    }
  });
});
