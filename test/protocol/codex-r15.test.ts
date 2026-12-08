import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { loadModel } from "../../src/core/engine.ts";
import {
  codeWatchDigest,
  entrypointLimitsWatch,
  inventoryLimitsWatch,
  matchesCodeGlob,
  normalizeCodeGlob,
} from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const T2 = "2026-12-08T10:00:00.000Z";

describe("Codex round-15 findings: code-watch glob normalization", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("R15-1 normalizes ./migrations/*.sql and migrations/./0001.sql identically for watch baseline, explain and impact", async () => {
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "norm-glob-d1",
        main: "src/index.ts",
        kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
        d1_databases: [{ binding: "DB", database_name: "app", database_id: "00000000-0000-4000-8000-0000000000d1" }],
      }),
    );
    await mkdir(join(t.repo, "migrations"), { recursive: true });
    await writeFile(join(t.repo, "migrations/0001_init.sql"), "CREATE TABLE bookings (id INTEGER PRIMARY KEY);\n");

    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    p.candidates[0].claims[0].evidence.push({ code: CODE });
    p.not_selected[0].reconsider_when.push(
      { code_changed: "./migrations/*.sql" },
      { code_changed: "migrations/./0001_init.sql" },
      { code_changed: "migrations/../migrations/*.sql" },
    );
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    const rev = await t.run(["review", FILE], T1);
    expect(rev.env.errors).toEqual([]);
    const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

    const before = await loadModel(t.root, { now: T1 });
    expect(normalizeCodeGlob("./migrations/*.sql")).toBe("migrations/*.sql");
    expect(normalizeCodeGlob("migrations/../migrations/*.sql")).toBe("migrations/*.sql");
    expect(normalizeCodeGlob("migrations/../../outside/*.sql")).toBeNull();
    expect(normalizeCodeGlob("../outside/*.sql")).toBeNull();

    expect(matchesCodeGlob("migrations/0001_init.sql", "./migrations/*.sql")).toBe(true);
    expect(matchesCodeGlob("migrations/0001_init.sql", "migrations/../migrations/*.sql")).toBe(true);
    expect(matchesCodeGlob("migrations/0001_init.sql", "migrations/../../outside/*.sql")).toBe(false);
    expect(entrypointLimitsWatch(before, "./migrations/*.sql")).toBe(false);
    expect(inventoryLimitsWatch(before, "./migrations/*.sql")).toBe(false);
    expect(codeWatchDigest(before, "./migrations/*.sql")).toEqual(codeWatchDigest(before, "migrations/*.sql"));
    expect(codeWatchDigest(before, "migrations/../migrations/*.sql")).toEqual(codeWatchDigest(before, "migrations/*.sql"));
    expect(codeWatchDigest(before, "./migrations/*.sql")).not.toBeNull();
    expect(codeWatchDigest(before, "migrations/../../outside/*.sql")).toBeNull();

    // Establish baseline change record, then edit existing 0001_init.sql and add 0002_next.sql.
    await computeImpacts(t.root, before, T1);
    await writeFile(join(t.repo, "migrations/0001_init.sql"), "CREATE TABLE bookings (id INTEGER PRIMARY KEY, note TEXT);\n");
    await writeFile(join(t.repo, "migrations/0002_next.sql"), "CREATE TABLE extra (id INTEGER PRIMARY KEY);\n");

    const after = await loadModel(t.root, { now: T2 });
    const recorded = after.decisions.find((d) => d.id === decId)!;
    const explained = explainDecision(recorded, after);
    expect(
      explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "./migrations/*.sql")?.status,
    ).toBe("fired");
    expect(
      explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "migrations/./0001_init.sql")?.status,
    ).toBe("fired");
    expect(
      explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "migrations/../migrations/*.sql")?.status,
    ).toBe("fired");

    // Legacy recorded escaping globs stay not_evaluated instead of falsely matching or failing.
    const legacyEscape = {
      ...recorded,
      not_selected: recorded.not_selected.map((ns, i) =>
        i === 0 ? { ...ns, reconsider_when: [...ns.reconsider_when, { code_changed: "migrations/../../outside/*.sql" }] } : ns,
      ),
    };
    expect(
      explainDecision(legacyEscape, after).reconsider_when.find(
        (w) => "code_changed" in w.predicate && w.predicate.code_changed === "migrations/../../outside/*.sql",
      )?.status,
    ).toBe("not_evaluated");

    const impacts = await computeImpacts(t.root, after, T2);
    expect(impacts).toContainEqual(expect.objectContaining({ trigger: { code_changed: "./migrations/*.sql" }, notify: true }));
    expect(impacts).toContainEqual(expect.objectContaining({ trigger: { code_changed: "migrations/./0001_init.sql" }, notify: true }));
    expect(impacts).toContainEqual(expect.objectContaining({ trigger: { code_changed: "migrations/../migrations/*.sql" }, notify: true }));
  });
});
