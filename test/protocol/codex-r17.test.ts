import { lstatSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { cleanOrphanPublishLink } from "../../src/core/paths.ts";
import type { Explanation } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-07T10:00:00.000Z";

describe("Codex round-17 protocol & paths findings", () => {
  describe("R17-3 explain distinguishes unreadable watched dependency from missing baseline", () => {
    let t: TempRepo;
    beforeEach(async () => {
      t = await tempRepo();
    });
    afterEach(() => t.done());

    it("3a: emits code_watch_dep_unreadable instead of code_watch_baseline_missing for symlinked **/*.tsx test dep", async () => {
      const configPath = join(t.repo, "wrangler.jsonc");
      const rawCfg = await readFile(configPath, "utf8");
      await writeFile(configPath, rawCfg.replace(/^  "main": .*\n/m, ""));

      await mkdir(join(t.repo, "node_modules/booking"), { recursive: true });
      const testTs = "import assert from 'node:assert'; assert.ok(true);\n";
      await writeFile(join(t.repo, "node_modules/booking/test.tsx"), testTs);
      await writeFile(join(t.repo, "node_modules/booking/other.tsx"), testTs);

      await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
      const pPath = join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json");
      const p = JSON.parse(await readFile(pPath, "utf8"));
      p.decision.key = "booking-path";
      p.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
      p.candidates[0].obligations = [
        {
          key: "single-winner",
          statement: "Only one request wins.",
          level: 1,
          test: { runner: "node", file: "node_modules/booking/test.tsx", args: [] },
        },
      ];
      p.not_selected[0].reconsider_when.push({ code_changed: "**/*.tsx" });
      await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

      const rev = await t.run(["review", FILE], T1);
      expect(rev.env.errors).toEqual([]);
      const m0 = await loadModel(t.root, { now: T1 });
      const decId = m0.decisions[0]!.id;

      // Replace the unscanned registered test with a symlink inside node_modules (complete source scan stays empty not_examined).
      await rm(join(t.repo, "node_modules/booking/test.tsx"));
      await symlink(join(t.repo, "node_modules/booking/other.tsx"), join(t.repo, "node_modules/booking/test.tsx"));

      const mBroken = await loadModel(t.root, { now: T2 });
      expect(mBroken.code.scope.not_examined).toEqual([]);

      const exBroken = await t.run(["explain", decId], T2);
      const watchBroken = (exBroken.env.results[0] as Explanation).reconsider_when.find(
        (w) => "code_changed" in w.predicate && w.predicate.code_changed === "**/*.tsx",
      );
      expect(watchBroken?.status).toBe("not_evaluated");

      const watchActions = exBroken.env.actions.filter((a) => a.why.template.startsWith("code_watch_"));
      expect(watchActions).toHaveLength(1);
      expect(watchActions[0]).toMatchObject({
        why: {
          template: "code_watch_dep_unreadable",
          params: {
            decision: decId,
            watch_index: expect.any(Number),
            existing: decId,
            expect_revision: m0.decisions[0]!.revision,
          },
        },
        do: { argv: ["flareplan", "explain", decId] },
      });
      expect(JSON.stringify(exBroken.env.actions)).not.toContain("**/*.tsx");
      expect(JSON.stringify(exBroken.env.actions)).not.toContain("node_modules/booking/test.tsx");
      expect(exBroken.env.untrusted).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: expect.stringMatching(new RegExp(`^${decId}#reconsider_when\\[\\d+\\]\\.unreadable\\[0\\]$`)),
            provenance: "observed",
            text: "node_modules/booking/test.tsx",
          }),
        ]),
      );

      // Following done_when: restore the file as a regular readable file and re-run explain.
      await rm(join(t.repo, "node_modules/booking/test.tsx"));
      await writeFile(join(t.repo, "node_modules/booking/test.tsx"), testTs);

      const exFixed = await t.run(["explain", decId], T2);
      const watchFixed = (exFixed.env.results[0] as Explanation).reconsider_when.find(
        (w) => "code_changed" in w.predicate && w.predicate.code_changed === "**/*.tsx",
      );
      expect(watchFixed?.status).toBe("not_fired");
      expect(exFixed.env.actions.filter((a) => a.why.template === "code_watch_dep_unreadable")).toEqual([]);
    });

    it("3b: emits code_watch_dep_unreadable for exact non-JS registered test dep with a hard link and resolves once unlinked", async () => {
      const configPath = join(t.repo, "wrangler.jsonc");
      const rawCfg = await readFile(configPath, "utf8");
      await writeFile(configPath, rawCfg.replace(/^  "main": .*\n/m, ""));

      await mkdir(join(t.repo, "test"), { recursive: true });
      await writeFile(join(t.repo, "test/booking.sh"), "#!/usr/bin/env node\nconsole.log('ok');\n");

      await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
      const pPath = join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json");
      const p = JSON.parse(await readFile(pPath, "utf8"));
      p.decision.key = "booking-path";
      p.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
      p.candidates[0].obligations = [
        {
          key: "single-winner",
          statement: "Only one request wins.",
          level: 1,
          test: { runner: "node", file: "test/booking.sh", args: [] },
        },
      ];
      p.not_selected[0].reconsider_when.push({ code_changed: "test/booking.sh" });
      await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

      const rev = await t.run(["review", FILE], T1);
      expect(rev.env.errors).toEqual([]);
      const m0 = await loadModel(t.root, { now: T1 });
      const decId = m0.decisions[0]!.id;

      // Hard-link the non-scanned test script so depFiles fails with E_HARD_LINK while not_examined stays empty.
      await link(join(t.repo, "test/booking.sh"), join(t.repo, "test/booking.sh.extra"));
      const mBroken = await loadModel(t.root, { now: T2 });
      expect(mBroken.code.scope.not_examined).toEqual([]);

      const exBroken = await t.run(["explain", decId], T2);
      const watchActions = exBroken.env.actions.filter((a) => a.why.template.startsWith("code_watch_"));
      expect(watchActions).toHaveLength(1);
      expect(watchActions[0]).toMatchObject({
        why: {
          template: "code_watch_dep_unreadable",
          params: {
            decision: decId,
            watch_index: expect.any(Number),
            existing: decId,
            expect_revision: m0.decisions[0]!.revision,
          },
        },
        do: { argv: ["flareplan", "explain", decId] },
      });
      expect(JSON.stringify(exBroken.env.actions)).not.toContain("test/booking.sh");

      await rm(join(t.repo, "test/booking.sh.extra"));
      const exFixed = await t.run(["explain", decId], T2);
      const watchFixed = (exFixed.env.results[0] as Explanation).reconsider_when.find(
        (w) => "code_changed" in w.predicate && w.predicate.code_changed === "test/booking.sh",
      );
      expect(watchFixed?.status).toBe("not_fired");
      expect(exFixed.env.actions.filter((a) => a.why.template === "code_watch_dep_unreadable")).toEqual([]);
    });
  });

  describe("R17-4 cleanOrphanPublishLink refuses published destination and non-temp paths", () => {
    let base: string;
    beforeEach(async () => {
      base = await mkdtemp(join(tmpdir(), "fp-cr17-paths-"));
    });
    afterEach(async () => {
      await rm(base, { recursive: true, force: true });
    });

    it("refuses rec.tmp === target, non-temp sibling names, and PID mismatches while cleaning valid temp links", async () => {
      const workDir = join(base, "pub");
      const journalDir = join(base, "journal");
      await mkdir(workDir, { recursive: true });
      await mkdir(journalDir, { recursive: true });

      const target = join(workDir, "target.yaml");
      const extraLink = join(workDir, "backup.yaml");
      const deadPid = 99999999;
      await writeFile(target, "project: demo\n");
      await link(target, extraLink);
      const st = lstatSync(target);
      const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
      const journalFile = `${sha256Hex(target).slice(0, 16)}.json`;
      const journalPath = join(journalDir, journalFile);

      const writeJournal = (tmpPath: string) =>
        writeFile(
          journalPath,
          JSON.stringify({ path: target, tmp: tmpPath, pid: deadPid, host: hostname(), ...(pidns ? { pidns } : {}), dev: st.dev, ino: st.ino }),
        );

      // Case 4a: corrupted journal pointing rec.tmp at the published destination itself.
      await writeJournal(target);
      await cleanOrphanPublishLink(target, journalDir);
      expect(lstatSync(target).nlink).toBe(2);
      expect(lstatSync(extraLink).nlink).toBe(2);

      // Case 4b: sibling link not matching writeTemp's filename pattern.
      await writeJournal(extraLink);
      await cleanOrphanPublishLink(target, journalDir);
      expect(lstatSync(target).nlink).toBe(2);
      expect(lstatSync(extraLink).nlink).toBe(2);

      // Case 4c: valid-looking temp filename but mismatched PID vs journal pid.
      const wrongPidTmp = join(workDir, `.target.yaml.${deadPid - 1}.deadbeef.tmp`);
      await writeJournal(wrongPidTmp);
      await cleanOrphanPublishLink(target, journalDir);
      expect(lstatSync(target).nlink).toBe(2);

      // Case 4d (positive control): genuine writeTemp hard link is removed and journal pruned.
      await rm(extraLink);
      const validTmp = join(workDir, `.target.yaml.${deadPid}.deadbeef.tmp`);
      await link(target, validTmp);
      expect(lstatSync(target).nlink).toBe(2);
      await writeJournal(validTmp);
      await cleanOrphanPublishLink(target, journalDir);
      expect(lstatSync(target).nlink).toBe(1);
      expect(await readdir(journalDir)).toEqual([]);
    });
  });
});
