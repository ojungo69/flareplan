import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { loadModel } from "../../src/core/engine.ts";
import type { Action } from "../../src/core/schema/actions.ts";
import type { CheckResult, Obligation } from "../../src/core/schema/records.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";
import { fakeRunner, NOW, run, type Sandbox, sandbox, writeUserConfig } from "../protocol/helpers-15b.ts";
import { heuristicModel, withProof } from "../rules/heuristic-model.ts";

// Every command loads the model, which runs the code scanner in a child process: allow for a heavily loaded machine.
vi.setConfig({ testTimeout: 300_000 });

// Honesty rule: every `unknown` carries an Action that actually resolves it (its done_when can become true).
// A proof is weak when the obligation registers no negative control. attest runs a control only when one is
// registered (src/protocol/attest.ts:804), so attesting again can never give "a negative control that fails as
// expected". next already sends this case to review (src/protocol/next.ts:100-117); the rule's own action does not.

const Q = "queue.consumer:src/index.ts#queue";
const PROPOSAL = ".flareplan/inputs/proposals/notify-once.json";

const attestsOf = (actions: readonly Action[], id: string) => actions.filter((a) => a.do.argv[1] === "attest" && a.do.argv[2] === id);

async function reviewWithoutControl(s: Sandbox): Promise<Obligation> {
  await writeUserConfig(s);
  const file = obligationFile("duplicate-delivery", Q);
  await mkdir(join(s.repo, dirname(file)), { recursive: true });
  await writeFile(join(s.repo, file), 'import { it } from "vitest";\nit("one effect", () => {});\n');
  await mkdir(join(s.repo, dirname(PROPOSAL)), { recursive: true });
  await writeFile(
    join(s.repo, PROPOSAL),
    JSON.stringify({
      proposal_version: 1,
      decision: { key: "notify-once", existing: null },
      title: "Notify once",
      requirements: ["REQ-notify-once"],
      context: "The consumer sends one notice per message.",
      drivers: ["one notice per booking"],
      candidates: [
        {
          key: "status-quo",
          kind: "status-quo",
          title: "Keep the consumer, proven by a duplicate-delivery test",
          products: ["queues"],
          claims: [{ about: "REQ-notify-once", verdict: "supports", text: "The test delivers a message twice.", evidence: [{ code: Q }] }],
          // No negative_control: the schema allows it (src/core/schema/inputs.ts ObligationInput).
          obligations: [{ key: obligationKey("duplicate-delivery", Q), level: 1, statement: "a message delivered twice has one effect", test: { runner: "vitest", file } }],
        },
      ],
      selected: "status-quo",
      not_selected: [],
    }),
  );
  const reviewed = await run(s, ["review", PROPOSAL]);
  expect(reviewed.env.errors).toEqual([]);
  const [decision] = (await loadModel(await s.root(), { now: NOW })).decisions;
  const obligation = decision?.obligations[0];
  expect(obligation).toMatchObject({ negative_control: null, status: "open" });
  return obligation!;
}

const idempotency = async (s: Sandbox) => ((await run(s, ["check"])).env.results as CheckResult[]).find((r) => r.rule === "queues.idempotency" && r.subject === Q);

it("an unknown backed by a weak run with no registered negative control is not sent back to attest", async () => {
  const s = await sandbox("notify-queue");
  try {
    const o = await reviewWithoutControl(s);
    // Control: following the rule's action (attest) twice changes nothing: there is no control to run.
    for (let i = 0; i < 2; i++) {
      const attested = await run(s, ["attest", o.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }));
      expect(attested.env.results[0]).toMatchObject({
        obligation: { status: "passed", strength: "weak", last_run: { negative_control: "not_run" } },
        control_reason: "no_negative_control",
      });
    }
    const r = await idempotency(s);
    expect(r).toMatchObject({ status: "unknown", provenance: "inferred" });
    // Defect: the only proof action is `attest <OBL>`, whose done_when asks for a negative control that fails as
    // expected. attest can never produce that for this obligation, so the unknown has no action that resolves it.
    expect(attestsOf(r!.actions, o.id).map((a) => a.done_when)).toEqual([]);
  } finally {
    await s.cleanup();
  }
});

it("the rule-level unknown for a weak run of an obligation with no negative control asks for something other than another attest", () => {
  // What attest records for such an obligation: passed, weak, control not_run (src/protocol/attest.ts:799-845).
  const m = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q, strength: "weak", negative_control: "not_run" });
  const o = m.decisions[0]!.obligations[0]!;
  // Control: the obligation registers no negative control (test/rules/heuristic-model.ts writes null).
  expect(o.negative_control).toBeNull();
  const [r] = queuesIdempotency.evaluate(m);
  expect(r).toMatchObject({ status: "unknown", provenance: "inferred" });
  expect(r!.actions.length).toBeGreaterThan(0);
  expect(attestsOf(r!.actions, o.id).map((a) => a.done_when)).toEqual([]);
});
