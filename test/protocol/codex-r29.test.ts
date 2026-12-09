import { link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { loadModel } from "../../src/core/engine.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-08T10:00:00.000Z";

async function setupNamedEnvRepo(watchedGlob: string, obligationFile = "test/winner.test.ts") {
  const t = await tempRepo();
  const cfg = {
    name: "booking-api",
    compatibility_date: "2026-11-01",
    account_id: "00000000000000000000000000000001",
    env: {
      staging: {
        main: "src/index.ts",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
      },
    },
  };
  await writeFile(join(t.repo, "wrangler.jsonc"), JSON.stringify(cfg, null, 2));
  await mkdir(join(t.repo, "test"), { recursive: true });
  await writeFile(join(t.repo, obligationFile), "import assert from 'node:assert'; assert.ok(true);\n");

  await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
  const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
  tpl.decision.key = "booking-path";
  tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
  tpl.candidates[0].obligations = [
    {
      key: "single-winner",
      statement: "Only one request wins.",
      level: 1,
      test: { runner: "node", file: obligationFile, args: [] },
    },
  ];
  tpl.not_selected[0].reconsider_when.push({ code_changed: watchedGlob });
  await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

  const rev = await t.run(["review", FILE], T1);
  expect(rev.env.errors).toEqual([]);
  const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;
  return { t, decId };
}

describe("Codex round-29 exact-path external watch with named-env main finding", () => {
  it("R29-4 evaluates exact registered test watch outside Worker import graph as not_fired when unchanged, fired when edited or deleted", async () => {
    const { t, decId } = await setupNamedEnvRepo("test/winner.test.ts");
    try {
      const unchanged = await t.run(["explain", decId], T2);
      expect(unchanged.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "not_fired" }),
        ]),
      });
      expect(unchanged.env.actions.filter((a) => a.why.template.startsWith("code_watch_"))).toEqual([]);

      await writeFile(join(t.repo, "test/winner.test.ts"), "import assert from 'node:assert'; assert.ok(1 === 1);\n");
      const edited = await t.run(["explain", decId], T2);
      expect(edited.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "fired" }),
        ]),
      });
      const impactsEdited = await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2);
      expect(impactsEdited).toContainEqual(
        expect.objectContaining({ trigger: { code_changed: "test/winner.test.ts" }, notify: true }),
      );

      await rm(join(t.repo, "test/winner.test.ts"));
      const deleted = await t.run(["explain", decId], T2);
      expect(deleted.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "fired" }),
        ]),
      });
    } finally {
      await t.done();
    }
  });

  it("emits code_watch_dep_unreadable instead of code_watch_entrypoint_scan when the exact registered test becomes unreadable", async () => {
    const { t, decId } = await setupNamedEnvRepo("test/winner.test.ts");
    try {
      await writeFile(join(t.repo, "test/other.test.ts"), "import assert from 'node:assert'; assert.ok(true);\n");
      // Replace with a symlink (or hard link) so depFiles refuses to read it while code scan stays clean.
      await rm(join(t.repo, "test/winner.test.ts"));
      await symlink(join(t.repo, "test/other.test.ts"), join(t.repo, "test/winner.test.ts"));

      const broken = await t.run(["explain", decId], T2);
      expect(broken.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "not_evaluated" }),
        ]),
      });
      const watchActions = broken.env.actions.filter((a) => a.why.template.startsWith("code_watch_"));
      expect(watchActions).toHaveLength(1);
      expect(watchActions[0]).toMatchObject({
        why: { template: "code_watch_dep_unreadable" },
        do: { argv: ["flareplan", "explain", decId] },
      });

      // Also verify hard-link refusal behaves identically.
      await rm(join(t.repo, "test/winner.test.ts"));
      await writeFile(join(t.repo, "test/winner.test.ts"), "import assert from 'node:assert'; assert.ok(true);\n");
      await link(join(t.repo, "test/winner.test.ts"), join(t.repo, "test/winner.hardlink.test.ts"));

      const hardlinkBroken = await t.run(["explain", decId], T2);
      expect(hardlinkBroken.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "not_evaluated" }),
        ]),
      });
      expect(hardlinkBroken.env.actions.filter((a) => a.why.template.startsWith("code_watch_"))).toMatchObject([
        { why: { template: "code_watch_dep_unreadable" } },
      ]);
    } finally {
      await t.done();
    }
  });

  it("also evaluates registered test watch reviewed without main as not_fired and code_watch_dep_unreadable after named-env main is added", async () => {
    const t = await tempRepo();
    try {
      const noMainCfg = {
        name: "booking-api",
        compatibility_date: "2026-11-01",
        account_id: "00000000000000000000000000000001",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
      };
      await writeFile(join(t.repo, "wrangler.jsonc"), JSON.stringify(noMainCfg, null, 2));
      await mkdir(join(t.repo, "test"), { recursive: true });
      await writeFile(join(t.repo, "test/winner.test.ts"), "import assert from 'node:assert'; assert.ok(true);\n");

      await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
      const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
      tpl.decision.key = "booking-path";
      tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
      tpl.candidates[0].obligations = [
        {
          key: "single-winner",
          statement: "Only one request wins.",
          level: 1,
          test: { runner: "node", file: "test/winner.test.ts", args: [] },
        },
      ];
      tpl.not_selected[0].reconsider_when.push({ code_changed: "test/winner.test.ts" });
      await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

      const rev = await t.run(["review", FILE], T1);
      expect(rev.env.errors).toEqual([]);
      const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

      // Verify review recorded a non-empty scan baseline before named-env main is added.
      const d0 = (await loadModel(t.root, { now: T1 })).decisions.find((d) => d.id === decId)!;
      expect(d0.deps.code_globs?.["test/winner.test.ts"]).toEqual(expect.any(String));

      // Now configure env.staging.main without top-level main.
      await writeFile(
        join(t.repo, "wrangler.jsonc"),
        JSON.stringify(
          {
            ...noMainCfg,
            env: { staging: { main: "src/index.ts", kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }] } },
          },
          null,
          2,
        ),
      );

      const unchanged = await t.run(["explain", decId], T2);
      expect(unchanged.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "not_fired" }),
        ]),
      });

      await writeFile(join(t.repo, "test/other.test.ts"), "import assert from 'node:assert'; assert.ok(true);\n");
      await rm(join(t.repo, "test/winner.test.ts"));
      await symlink(join(t.repo, "test/other.test.ts"), join(t.repo, "test/winner.test.ts"));

      const unreadable = await t.run(["explain", decId], T2);
      expect(unreadable.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/winner.test.ts" }, status: "not_evaluated" }),
        ]),
      });
      expect(unreadable.env.actions.filter((a) => a.why.template.startsWith("code_watch_"))).toMatchObject([
        { why: { template: "code_watch_dep_unreadable" } },
      ]);
    } finally {
      await t.done();
    }
  });

  it("negative control: still reports not_evaluated with code_watch_entrypoint_scan for wildcard watch test/*.ts", async () => {
    const { t, decId } = await setupNamedEnvRepo("test/*.ts");
    try {
      const ex = await t.run(["explain", decId], T2);
      expect(ex.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "test/*.ts" }, status: "not_evaluated" }),
        ]),
      });
      expect(ex.env.actions).toContainEqual(
        expect.objectContaining({ why: expect.objectContaining({ template: "code_watch_entrypoint_scan" }) }),
      );
    } finally {
      await t.done();
    }
  });
});
