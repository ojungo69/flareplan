import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digest } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { ProposalInput } from "../../src/core/schema/inputs.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { decisionInputsDigest } from "../../src/protocol/review.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-08T10:00:00.000Z";

async function setupLegacyGlobDecision(watchedGlob: string, opts?: { baselineDigest?: ReturnType<typeof digest>; reviewed?: boolean }) {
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
    code_globs: { ...d0.deps.code_globs, [watchedGlob]: opts?.baselineDigest ?? d0.deps.code_globs?.[watchedGlob] ?? digest({}) },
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
      ...(opts?.reviewed ? { review: "reviewed" as const, judgments: [judgment] } : {}),
      deps: legacyDeps,
      inputs_digest: decisionInputsDigest(digest(parsedProposal), legacyDeps),
    },
    { expectRevision: revision, actor: opts?.reviewed ? "human" : "agent", now: T1 },
  );
  return { t, decId, legacyRecord };
}

describe("Codex round-28 legacy equivalent code_globs baseline finding", () => {
  it.each(["src//*.js", "src/./*.js", "src/sub/../*.js"])(
    "R28-2 keeps legacy baseline live for equivalent glob %s and fires when a new file is added",
    async (watchedGlob) => {
      const { t, decId, legacyRecord } = await setupLegacyGlobDecision(watchedGlob, { reviewed: true });
      try {
        const before = await t.run(["explain", decId], T2);
        expect(before.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: watchedGlob }, status: "not_fired" }),
          ]),
        });

        // Unchanged repo preserves the legacy reviewed decision and judgments on `review --rebase`.
        const rebased = await t.run(["review", FILE, "--rebase"], T2);
        expect(rebased.env.errors).toEqual([]);
        expect((rebased.env.results[0] as { decision: { revision: string } }).decision.revision).toBe(legacyRecord.revision);
        const afterRebase = await (await openLedger(t.root)).read("Decision", decId);
        expect(afterRebase?.review).toBe("reviewed");
        expect(afterRebase?.judgments).toHaveLength(1);

        // Adding a matching file without touching existing files must fire and emit a change impact.
        await writeFile(join(t.repo, "src/added.js"), "export const added = 2;\n");
        const afterAdd = await t.run(["explain", decId], T2);
        expect(afterAdd.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: watchedGlob }, status: "fired" }),
          ]),
        });
        const impacts = await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2);
        expect(impacts).toContainEqual(
          expect.objectContaining({ trigger: { code_changed: watchedGlob }, notify: true }),
        );
      } finally {
        await t.done();
      }
    },
  );

  it.each(["./src/*.js", "src/*.js/", "src/*.js/.", "a/../**/*.js"])(
    "still marks genuinely non-equivalent legacy glob %s as not_evaluated until rebased",
    async (watchedGlob) => {
      const { t, decId, legacyRecord } = await setupLegacyGlobDecision(watchedGlob, { baselineDigest: digest({}), reviewed: true });
      try {
        const before = await t.run(["explain", decId], T2);
        expect(before.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: watchedGlob }, status: "not_evaluated" }),
          ]),
        });
        expect(before.env.actions).toContainEqual(
          expect.objectContaining({ why: expect.objectContaining({ template: "code_watch_baseline_missing" }) }),
        );

        const rebased = await t.run(["review", FILE, "--rebase"], T2);
        expect(rebased.env.errors).toEqual([]);
        expect((rebased.env.results[0] as { decision: { revision: string } }).decision.revision).not.toBe(legacyRecord.revision);
        const afterRebase = await (await openLedger(t.root)).read("Decision", decId);
        expect(afterRebase?.deps.code_globs_version).toBe(2);

        const afterExplain = await t.run(["explain", decId], T2);
        expect(afterExplain.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: watchedGlob }, status: "not_fired" }),
          ]),
        });
      } finally {
        await t.done();
      }
    },
  );
});
