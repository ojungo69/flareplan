import { expect, it } from "vitest";
import { makeId } from "../../src/core/ids.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { BOOKING_KV, NOW, PROPOSAL, sandbox } from "../cli/helpers.ts";

it("changes keeps the transition in an old impact without revealing its encoded home path", async () => {
  const sb = await sandbox(BOOKING_KV);
  try {
    await sb.run(["review", PROPOSAL, "--json"]);
    const ledger = await openLedger(await resolveStateRoot({ repo: sb.repo }));
    const [decision] = await ledger.list("Decision");
    const subject = "env.use:src/index.ts#$u002fUsers$u002ffixture-user";
    const trigger = { rule_status_changed: { rule: "binding.declared-vs-used", from: "pass" as const, to: "unknown" as const, subject } };
    const id = makeId("IMP", "legacy-output");
    await ledger.write("ChangeImpact", {
      id, decision: decision!.id, trigger, before: null, after: null, previous_reason: "fixture",
      remaining_concerns: [], verify_with: [], triage: "open", notify: true,
    }, { expectRevision: null, actor: "human", now: NOW });
    const { out } = await sb.run(["changes", "--offline"]);
    expect(out).toContain(id);
    expect(out).not.toContain("fixture-user");
    expect(out).toContain("on <redacted>: pass → unknown");
  } finally {
    await sb.cleanup();
  }
});
