import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import { codeWatchDigest, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";

describe("Codex round-26 empty migrations_dir code-watch finding", () => {
  it.each([
    ["without main", true],
    ["with main", false],
  ])("R26-2 does not throw when D1 migrations_dir is empty (%s) and refuses to treat migrations/*.sql as inventoried", async (_label, dropMain) => {
    const t = await tempRepo();
    try {
      const cfg = {
        name: "booking-api",
        ...(dropMain ? {} : { main: "src/index.ts" }),
        compatibility_date: "2026-11-01",
        account_id: "00000000000000000000000000000001",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
        d1_databases: [{ binding: "DB", database_name: "bookings", database_id: "00000000-0000-4000-8000-0000000000d1", migrations_dir: "" }],
      };
      await writeFile(join(t.repo, "wrangler.jsonc"), JSON.stringify(cfg, null, 2));
      await mkdir(join(t.repo, "migrations"), { recursive: true });
      await writeFile(join(t.repo, "migrations/0001_init.sql"), "CREATE TABLE extra (id TEXT PRIMARY KEY);\n");

      await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
      const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
      tpl.decision.key = "booking-path";
      tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
      tpl.not_selected[0].reconsider_when.push({ code_changed: "migrations/*.sql" });
      await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

      const model = await loadModel(t.root, { now: T1 });
      expect(inventoryLimitsWatch(model, "migrations/*.sql")).toBe(true);
      expect(codeWatchDigest(model, "migrations/*.sql")).toBeNull();

      const rev = await t.run(["review", FILE], T1);
      expect(rev.env.errors).toEqual([]);
      const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

      const exp = await t.run(["explain", decId], T1);
      expect(exp.env.errors).toEqual([]);
      expect(exp.env.results[0]).toMatchObject({
        reconsider_when: expect.arrayContaining([
          expect.objectContaining({ predicate: { code_changed: "migrations/*.sql" }, status: "not_evaluated" }),
        ]),
      });
    } finally {
      await t.done();
    }
  });
});
