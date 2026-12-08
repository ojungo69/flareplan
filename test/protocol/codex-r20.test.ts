import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { isFileNotExamined } from "../../src/collect/code/walk.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { AccountSnapshot } from "../../src/core/schema/account.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { account as baseAccount } from "../rules/deterministic-model.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-08T10:00:00.000Z";

describe("Codex round-20 DLQ deployment & watched deletion findings", () => {
  describe("R20-1 requires confirmed deployment for cross-environment DLQ matches", () => {
    it("leaves cross-env DLQ checks unknown when the other environment's deployment is unknown", () => {
      const m = heuristicModel("clean-queue-worker");
      const envA = m.config!.environments[0]!;
      const mainConsumer = envA.queue_consumers.find((c) => c.dead_letter_queue !== null)!;
      const dlqConsumer = envA.queue_consumers.find((c) => c.queue === mainConsumer.dead_letter_queue)!;
      const acctA = digestText("account-a");

      const cfg = {
        ...m.config!,
        environments: [
          { ...envA, name: "default", account_id_hash: acctA, worker_name: "api-worker", worker_name_provenance: "documented" as const, queue_consumers: [mainConsumer] },
          { ...envA, name: "staging", account_id_hash: acctA, worker_name: "dlq-worker", worker_name_provenance: "documented" as const, bindings: [], queue_consumers: [dlqConsumer] },
        ],
      };

      // Staging deployment status is omitted (envDeployed === null) -> default cannot treat staging as a deployed DLQ consumer.
      const stagingUnknownSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          default: { account: "main", deployed: true },
        },
      });
      const stagingUnknownRes = queuesConsumerDlq.evaluate({
        ...m,
        config: cfg,
        settings: stagingUnknownSettings,
      });
      expect(stagingUnknownRes).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
        }),
      );

      // Default deployment status is omitted (envDeployed === null) -> staging cannot treat default as a deployed upstream consumer.
      const defaultUnknownSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          staging: { account: "main", deployed: true },
        },
      });
      const defaultUnknownRes = queuesConsumerDlq.evaluate({
        ...m,
        config: cfg,
        settings: defaultUnknownSettings,
      });
      expect(defaultUnknownRes).toContainEqual(
        expect.objectContaining({
          subject: "environments[1].queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "consumer_without_dlq" }) })],
        }),
      );

      // Both omitted -> both emit unknown actions.
      const bothUnknownRes = queuesConsumerDlq.evaluate({
        ...m,
        config: cfg,
        settings: ProjectSettings.parse({ project: "p" }),
      });
      expect(bothUnknownRes).toHaveLength(2);

      // Even when settings or workers.list confirm deployment of both Workers, cross-env DLQ checks remain unknown
      // because workers.list does not prove queue consumer subscriptions in the other environment.
      const bothDeployedSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          default: { account: "main", deployed: true },
          staging: { account: "main", deployed: true },
        },
      });
      expect(queuesConsumerDlq.evaluate({ ...m, config: cfg, settings: bothDeployedSettings })).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
        }),
      );

      const freshAccount = AccountSnapshot.parse({
        ...baseAccount,
        taken_at: m.now,
        account: { label: "main", hash: acctA },
        identity_consistent: true,
        operations: [
          {
            op: "workers.list",
            status: "complete",
            pages_fetched: 1,
            pages_total: 1,
            reason: null,
            error_codes: [],
            duration_ms: 1,
          },
        ],
        resources: [
          { type: "worker", name: "api-worker", compatibility_date: "2026-01-01" },
          { type: "worker", name: "dlq-worker", compatibility_date: "2026-01-01" },
        ],
      });
      expect(
        queuesConsumerDlq.evaluate({
          ...m,
          config: cfg,
          settings: ProjectSettings.parse({ project: "p" }),
          account: freshAccount,
        }),
      ).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
        }),
      );
    });
  });

  describe("R20-3 allows ENOENT deletion checks on watched paths when another entrypoint is unresolved", () => {
    it("fires code_changed when a watched file is deleted even if cloudflare.config.ts leaves default main unresolved", async () => {
      const t = await tempRepo();
      try {
        // Initial setup: both default main ("src/default.ts") and staging main ("src/staging.ts") are literal.
        await rm(join(t.repo, "wrangler.jsonc"));
        const yamlPath = join(t.repo, ".flareplan/flareplan.yaml");
        await writeFile(yamlPath, (await readFile(yamlPath, "utf8")).replace("wrangler.jsonc", "cloudflare.config.ts"));
        const bookingTs = await readFile(join(t.repo, "src/booking.ts"), "utf8");
        await writeFile(join(t.repo, "src/default.ts"), bookingTs);
        await writeFile(
          join(t.repo, "src/index.ts"),
          ['export { claimSlot } from "./default.ts";', 'export default { fetch() { return new Response("ok"); } };'].join("\n"),
        );
        await writeFile(join(t.repo, "src/staging.ts"), 'export default { fetch() { return new Response("ok"); } };\n');
        await writeFile(
          join(t.repo, "cloudflare.config.ts"),
          [
            "export default {",
            '  name: "booking-api",',
            '  main: "src/default.ts",',
            '  kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],',
            '  env: { staging: { main: "src/staging.ts" } },',
            "};",
          ].join("\n"),
        );

        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
        tpl.decision.key = "booking-path";
        tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/default.ts#claimSlot" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "src/default.ts" });
        await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

        const rev = await t.run(["review", FILE], T1);
        expect(rev.env.errors).toEqual([]);
        const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

        // Now make top-level main dynamic while env.staging.main stays literal, so `src/default.ts` is skipped by the scan
        // and `cloudflare.config.ts: unresolved main entrypoint` is recorded.
        await writeFile(
          join(t.repo, "cloudflare.config.ts"),
          [
            'const base = { main: "src/default.ts" };',
            "export default {",
            "  ...base,",
            '  name: "booking-api",',
            '  kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],',
            '  env: { staging: { main: "src/staging.ts" } },',
            "};",
          ].join("\n"),
        );

        // While `src/default.ts` still exists on disk: code_changed cannot be confirmed and evidence stays guarded.
        const mStillThere = await loadModel(t.root, { now: T2 });
        expect(mStillThere.code.files.some((f) => f.path === "src/default.ts")).toBe(false);
        expect(mStillThere.code.scope.not_examined).toContainEqual({
          item: "cloudflare.config.ts: unresolved main entrypoint",
          reason: "other",
        });
        expect(isFileNotExamined(mStillThere.code, "src/default.ts")).toBe(true);
        const explainPresent = await t.run(["explain", decId], T2);
        expect(explainPresent.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "src/default.ts" }, status: "not_evaluated" }),
          ]),
        });

        // After `src/default.ts` is deleted on disk: absentWatchedPaths confirms ENOENT, explain fires, and impacts notify.
        await rm(join(t.repo, "src/default.ts"));
        const explainDeleted = await t.run(["explain", decId], T2);
        expect(explainDeleted.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "src/default.ts" }, status: "fired" }),
          ]),
        });

        const mDeleted = await loadModel(t.root, { now: T2 });
        const impacts = await computeImpacts(t.root, mDeleted, T2);
        expect(impacts).toContainEqual(
          expect.objectContaining({ trigger: { code_changed: "src/default.ts" }, notify: true }),
        );
      } finally {
        await t.done();
      }
    });
  });
});
