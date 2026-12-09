import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import { codeWatchDigest, entrypointLimitsWatch, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const T2 = "2026-12-09T12:40:00.000Z";

describe("Codex round-39 protocol findings: R39-3 configured hidden migration directory watches", () => {
  let t: TempRepo;

  beforeEach(async () => {
    t = await tempRepo();
  });

  afterEach(() => t.done());

  it("evaluates and fires watches on configured hidden migrations_dir without main and keeps hidden files/subdirectories guarded", async () => {
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "hidden-mig-no-main",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
        d1_databases: [
          {
            binding: "DB",
            database_name: "app",
            database_id: "00000000-0000-4000-8000-0000000000d1",
            migrations_dir: ".migrations",
          },
          {
            binding: "DB_NESTED",
            database_name: "nested",
            database_id: "00000000-0000-4000-8000-0000000000d2",
            migrations_dir: "db/.migrations",
          },
        ],
      }),
    );
    await mkdir(join(t.repo, ".migrations"), { recursive: true });
    await writeFile(join(t.repo, ".migrations/0001_init.sql"), "CREATE TABLE bookings (id INTEGER PRIMARY KEY);\n");
    await mkdir(join(t.repo, "db/.migrations"), { recursive: true });
    await writeFile(join(t.repo, "db/.migrations/0001_nested.sql"), "CREATE TABLE nested (id INTEGER PRIMARY KEY);\n");

    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    p.candidates[0].claims[0].evidence.push({ code: CODE });
    p.not_selected[0].reconsider_when.push({ code_changed: ".migrations/*.sql" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    const rev = await t.run(["review", FILE], T1);
    expect(rev.env.errors).toEqual([]);
    const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

    const before = await loadModel(t.root, { now: T1 });
    for (const glob of [".migrations/*.sql", "./.migrations/*.sql", "db/.migrations/*.sql"]) {
      expect(entrypointLimitsWatch(before, glob)).toBe(false);
      expect(inventoryLimitsWatch(before, glob)).toBe(false);
      expect(codeWatchDigest(before, glob)).not.toBeNull();
    }

    for (const blocked of [
      ".migrations/.hidden.sql",
      ".migrations/[.]hidden.sql",
      ".migrations/[!0]*.sql",
      ".migrations/sub/*.sql",
      ".migrations/**/*.sql",
      ".migrations/*.ts",
      ".other/*.sql",
      ".other/*.ts",
    ]) {
      expect(inventoryLimitsWatch(before, blocked)).toBe(true);
      expect(codeWatchDigest(before, blocked)).toBeNull();
    }

    const explainedBefore = explainDecision(before.decisions.find((d) => d.id === decId)!, before);
    expect(
      explainedBefore.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === ".migrations/*.sql")?.status,
    ).toBe("not_fired");

    await writeFile(join(t.repo, ".migrations/0002_next.sql"), "CREATE TABLE locks (id INTEGER PRIMARY KEY);\n");
    const after = await loadModel(t.root, { now: T2 });
    const explainedAfter = explainDecision(after.decisions.find((d) => d.id === decId)!, after);
    expect(
      explainedAfter.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === ".migrations/*.sql")?.status,
    ).toBe("fired");
  });

  it("also inventories configured hidden migrations_dir when main is set", async () => {
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "hidden-mig-with-main",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
        d1_databases: [
          {
            binding: "DB",
            database_name: "app",
            database_id: "00000000-0000-4000-8000-0000000000d1",
            migrations_dir: ".migrations",
          },
        ],
      }),
    );
    await mkdir(join(t.repo, ".migrations"), { recursive: true });
    await writeFile(join(t.repo, ".migrations/0001_init.sql"), "CREATE TABLE bookings (id INTEGER PRIMARY KEY);\n");

    const m = await loadModel(t.root, { now: T1 });
    expect(entrypointLimitsWatch(m, ".migrations/*.sql")).toBe(false);
    expect(inventoryLimitsWatch(m, ".migrations/*.sql")).toBe(false);
    expect(codeWatchDigest(m, ".migrations/*.sql")).not.toBeNull();
    expect(inventoryLimitsWatch(m, ".migrations/.hidden.sql")).toBe(true);
    expect(codeWatchDigest(m, ".migrations/.hidden.sql")).toBeNull();
  });
});
