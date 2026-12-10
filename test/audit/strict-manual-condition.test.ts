// Audit: `--strict` may drop only fails of draft rules (spec §9.1, §13.2; docs/rules.md). A manual reconsider-when
// condition that a person judged to hold is a fail of `check --full` (src/commands/check.ts MANUAL_OUTCOME), and it
// is not a draft rule. hasCountedFail (src/rules/index.ts) counts a fail under --strict only when its rule is a
// registered reviewed rule, so this fail stops counting and the gate exits 0: a fail reported as passing.
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import type { CheckResult } from "../../src/core/schema/records.ts";
import { BOOKING_KV, type Sandbox, sandbox } from "../cli/helpers.ts";

const NOW = "2026-12-06T10:00:00.000Z";
const LATER = "2026-12-07T10:00:00.000Z";

/** Human-only verbs need a terminal; vitest has none. */
async function atTerminal<T>(f: () => Promise<T>): Promise<T> {
  const had = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  try {
    return await f();
  } finally {
    if (had) Object.defineProperty(process.stdin, "isTTY", had);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
});
afterEach(() => sb.cleanup());

/** A decision whose one manual condition a person judged to hold, and whose impact the agent triaged. */
async function heldAndTriaged() {
  // No linked requirement, so no rule fails: the person's judgment is the only fail.
  await rm(join(sb.repo, ".flareplan/inputs/requirements/no-double-booking.yaml"));
  const root = await resolveStateRoot({ repo: sb.repo });
  const ledger = await openLedger(root);
  const f = JSON.parse(await readFile(new URL("../../fixtures/schema/Decision.json", import.meta.url), "utf8"));
  const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = f;
  content.requirements = [];
  content.deps = { ...content.deps, requirements: {} };
  content.candidates = content.candidates.map((c: { claims: { evidence: unknown[] }[] }) => ({ ...c, claims: c.claims.map((cl) => ({ ...cl, evidence: [{ fact: "SF-kv-no-atomic" }] })) }));
  content.judgments = [];
  content.not_selected = [{ candidate: "status-quo", state: "deferred", reason: "r", reconsider_when: [{ manual: "Traffic exceeds one million requests a day" }] }];
  const d = await ledger.write("Decision", content, { expectRevision: null, actor: "agent", now: NOW });

  // A person judges the condition to hold, and the impact it records is triaged.
  const judged = await atTerminal(() => sb.run(["decision", "judge", d.id, "--candidate", "status-quo", "--condition", "1", "--holds", "--json"], NOW));
  expect(judged.exit).toBe(0);
  const impacts = (await computeImpacts(root, await loadModel(root, { now: LATER, account: null }), LATER)).filter((i) => i.decision === d.id && "manual" in i.trigger);
  for (const i of impacts) expect((await sb.run(["change", "triage", i.id, "--verdict", "still-valid", "--json"], LATER)).exit).toBe(0);
  return d;
}

const manual = (env: { results: unknown[] } | null | undefined) =>
  (env?.results ?? []).filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r && r.rule === "check.manual-condition");

it("check --full --strict still exits 1 for a manual condition a person judged to hold", async () => {
  await heldAndTriaged();

  const plain = await sb.run(["check", "--full", "--allow-needs", "--json"], LATER);
  const results = (plain.env?.results ?? []).filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r);
  // Controls: the only fail is the person's judgment, and without --strict it fails the gate.
  expect(results.filter((r) => r.status === "fail").map((r) => r.rule)).toEqual(["check.manual-condition"]);
  expect(plain.exit).toBe(1);

  // --strict drops only draft rules' fails; a person's judgment is not one.
  const strict = await sb.run(["check", "--full", "--strict", "--allow-needs", "--json"], LATER);
  expect(strict.exit).toBe(1);
});

it("a held condition whose impact was triaged still says how to clear its fail, and judging it again clears it", async () => {
  const d = await heldAndTriaged();
  // Triage settles the impact, not the person's judgment: the fail stays, with the command that a person runs to undo it.
  const full = await sb.run(["check", "--full", "--json"], LATER);
  // That Action waits on a person, so check exits 4 (1 with --allow-needs, as the test above shows).
  expect([full.exit, full.env?.state]).toEqual([4, "blocked_on_human"]);
  const [held] = manual(full.env);
  expect(held).toMatchObject({ status: "fail" });
  expect(held!.actions).toMatchObject([
    { kind: "review_decision", actor: "user", blocking: [d.id], do: { argv: ["flareplan", "decision", "judge", d.id, "--candidate", "status-quo", "--condition", "1", "<--holds or --does-not-hold>"] }, options: ["--does-not-hold", "--holds"] },
  ]);
  // Doing what it says clears both the fail and the Action.
  const judged = await atTerminal(() => sb.run(["decision", "judge", d.id, "--candidate", "status-quo", "--condition", "1", "--does-not-hold", "--json"], LATER));
  expect(judged.exit).toBe(0);
  const after = await sb.run(["check", "--full", "--json"], LATER);
  expect(manual(after.env)).toMatchObject([{ status: "pass", actions: [] }]);
});
