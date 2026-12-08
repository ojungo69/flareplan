import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { loadModel } from "../../src/core/engine.ts";
import { codeWatchDigest, entrypointLimitsWatch, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const T2 = "2026-12-08T10:00:00.000Z";

describe("Codex round-12 findings: R12-5 D1 migration watches with env-only main", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("evaluates and fires D1 migration globs when only env.<name>.main is configured", async () => {
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify(
        {
          name: "env-only-main-d1",
          kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
          d1_databases: [
            {
              binding: "DB",
              database_name: "app",
              database_id: "00000000-0000-4000-8000-0000000000d1",
            },
          ],
          env: {
            prod: {
              main: "src/index.ts",
            },
          },
        },
        null,
        2,
      ),
    );
    await mkdir(join(t.repo, "migrations"), { recursive: true });
    await writeFile(join(t.repo, "migrations/0001_init.sql"), "CREATE TABLE bookings (id INTEGER PRIMARY KEY);\n");

    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    p.candidates[0].claims[0].evidence.push({ code: CODE });
    p.not_selected[0].reconsider_when.push({ code_changed: "migrations/*.sql" }, { code_changed: "src/*.ts" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    const rev = await t.run(["review", FILE], T1);
    expect(rev.env.errors).toEqual([]);
    const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

    const before = await loadModel(t.root, { now: T1 });
    expect(entrypointLimitsWatch(before, "migrations/*.sql")).toBe(false);
    expect(inventoryLimitsWatch(before, "migrations/*.sql")).toBe(false);
    expect(codeWatchDigest(before, "migrations/*.sql")).not.toBeNull();
    expect(entrypointLimitsWatch(before, "src/*.ts")).toBe(true);
    expect(inventoryLimitsWatch(before, "src/*.ts")).toBe(true);
    expect(codeWatchDigest(before, "src/*.ts")).toBeNull();

    // Establish baseline changes record, then add a new migration file without touching existing files.
    await computeImpacts(t.root, before, T1);
    await writeFile(join(t.repo, "migrations/0002_next.sql"), "CREATE TABLE extra (id INTEGER PRIMARY KEY);\n");

    const after = await loadModel(t.root, { now: T2 });
    const explained = explainDecision(after.decisions.find((d) => d.id === decId)!, after);
    const migWatch = explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "migrations/*.sql");
    expect(migWatch?.status).toBe("fired");
    const srcWatch = explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "src/*.ts");
    expect(srcWatch?.status).toBe("not_evaluated");

    const impacts = await computeImpacts(t.root, after, T2);
    expect(impacts).toContainEqual(expect.objectContaining({ trigger: { code_changed: "migrations/*.sql" }, notify: true }));
  });
});
