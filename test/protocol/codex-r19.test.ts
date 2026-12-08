import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { discover } from "../../src/discover/discover.ts";
import { codeWatchDigest, matchesCodeGlob, normalizeCodeGlob } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal, validateProposal } from "../../src/protocol/proposal.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const T2 = "2026-12-08T10:00:00.000Z";

describe("Codex round-19 protocol, queues & discover findings", () => {
  describe("R19-3 excludes explicitly undeployed environments in cross-env DLQ checks", () => {
    it("flags missing DLQ consumer and stops DLQ exemption when the other consumer is deployed: false", () => {
      const m = heuristicModel("clean-queue-worker");
      const envA = m.config!.environments[0]!;
      const mainConsumer = envA.queue_consumers.find((c) => c.dead_letter_queue !== null)!;
      const dlqConsumer = envA.queue_consumers.find((c) => c.queue === mainConsumer.dead_letter_queue)!;
      const acctA = digestText("account-a");

      const cfg = {
        ...m.config!,
        environments: [
          { ...envA, name: "default", account_id_hash: acctA, queue_consumers: [mainConsumer] },
          { ...envA, name: "staging", account_id_hash: acctA, bindings: [], queue_consumers: [dlqConsumer] },
        ],
      };

      // Staging has deployed: false -> default's DLQ has no deployed consumer; staging's consumer cannot rely on default either.
      const undeployedStagingSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          default: { account: "main", deployed: true },
          staging: { account: "main", deployed: false },
        },
      });
      const undeployedRes = queuesConsumerDlq.evaluate({
        ...m,
        config: cfg,
        settings: undeployedStagingSettings,
      });
      expect(undeployedRes).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
        }),
      );

      // Reverse (isDlq): undeployed default cannot exempt deployed dlq-worker from consumer_without_dlq.
      const undeployedDefaultSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          default: { account: "main", deployed: false },
          staging: { account: "main", deployed: true },
        },
      });
      const reverseRes = queuesConsumerDlq.evaluate({
        ...m,
        config: cfg,
        settings: undeployedDefaultSettings,
      });
      expect(reverseRes).toContainEqual(
        expect.objectContaining({
          subject: "environments[1].queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "consumer_without_dlq" }) })],
        }),
      );

      // Even when both environments are marked deployed: true, cross-env consumers remain unknown
      // because environments deploy independently and remote consumer subscriptions are not inspected.
      const bothDeployedSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          default: { account: "main", deployed: true },
          staging: { account: "main", deployed: true },
        },
      });
      const deployedRes = queuesConsumerDlq.evaluate({
        ...m,
        config: cfg,
        settings: bothDeployedSettings,
      });
      expect(deployedRes).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
        }),
      );
      expect(deployedRes).toContainEqual(
        expect.objectContaining({
          subject: "environments[1].queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "consumer_without_dlq" }) })],
        }),
      );

      // Same-environment control: a single undeployed staging environment holding both consumers sees its own consumer.
      const sameEnvCfg = {
        ...m.config!,
        environments: [
          { ...envA, name: "staging", account_id_hash: acctA, queue_consumers: [mainConsumer, dlqConsumer] },
        ],
      };
      const sameEnvSettings = ProjectSettings.parse({
        project: "p",
        environments: { staging: { account: "main", deployed: false } },
      });
      expect(queuesConsumerDlq.evaluate({ ...m, config: sameEnvCfg, settings: sameEnvSettings })).toEqual([]);
    });
  });

  describe("R19-5 accepts normalized in-repo .. globs and rejects escaping globs at review time", () => {
    it("resolves in-repo .. over literal segments and rejects repo escapes, leading /, wildcard/excluded ..", async () => {
      expect(normalizeCodeGlob("src/../src/index.ts")).toBe("src/index.ts");
      expect(matchesCodeGlob("src/index.ts", "src/../src/index.ts")).toBe(true);

      expect(normalizeCodeGlob("../outside/*.ts")).toBeNull();
      expect(normalizeCodeGlob("src/../../outside/*.ts")).toBeNull();
      expect(normalizeCodeGlob("*/../src/index.ts")).toBeNull();
      expect(normalizeCodeGlob("**/../src/index.ts")).toBeNull();
      expect(normalizeCodeGlob(".git/../src/index.ts")).toBeNull();
      expect(normalizeCodeGlob("/src/index.ts")).toBeNull();

      const t = await tempRepo();
      try {
        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));

        // Invalid globs are rejected at proposal validation time before recording.
        const modelBefore = await loadModel(t.root, { now: T1 });
        for (const badGlob of ["../outside/*.ts", "*/../src/index.ts", "/src/index.ts"]) {
          const bad = structuredClone(tpl);
          bad.decision.key = "booking-path";
          bad.candidates[0].claims[0].evidence.push({ code: CODE });
          bad.not_selected[0].reconsider_when.push({ code_changed: badGlob });
          const errs = validateProposal(bad, modelBefore);
          expect(errs.some((e) => e.code === "E_VALIDATION" && e.path?.endsWith("/code_changed"))).toBe(true);
        }

        // In-repo `src/../src/index.ts` is accepted, establishes a baseline, and fires when `src/index.ts` changes.
        const good = structuredClone(tpl);
        good.decision.key = "booking-path";
        good.candidates[0].claims[0].evidence.push({ code: CODE });
        good.not_selected[0].reconsider_when.push({ code_changed: "src/../src/index.ts" });
        await writeFile(join(t.repo, FILE), JSON.stringify(good, null, 2));

        const rev = await t.run(["review", FILE], T1);
        expect(rev.env.errors).toEqual([]);
        const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

        const m0 = await loadModel(t.root, { now: T1 });
        expect(codeWatchDigest(m0, "src/../src/index.ts")).not.toBeNull();
        await computeImpacts(t.root, m0, T1);

        const indexPath = join(t.repo, "src/index.ts");
        await writeFile(indexPath, `${await readFile(indexPath, "utf8")}\n// touched\n`);

        const m1 = await loadModel(t.root, { now: T2 });
        const explained = explainDecision(m1.decisions.find((d) => d.id === decId)!, m1);
        expect(
          explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "src/../src/index.ts")?.status,
        ).toBe("fired");

        const impacts = await computeImpacts(t.root, m1, T2);
        expect(impacts).toContainEqual(
          expect.objectContaining({ trigger: { code_changed: "src/../src/index.ts" }, notify: true }),
        );
      } finally {
        await t.done();
      }
    });
  });

  describe("R19-7 discover records explicit configuration condition when adopting unconfirmed products", () => {
    it("adds a configuration condition to minimal-change when adopting an unconfirmed status-quo product, and omits it when confirmed", () => {
      const m = heuristicModel("clean-d1-booking");
      const d1Binding = {
        type: "d1" as const,
        name: "DB",
        database_id: "00000000-0000-0000-0000-000000000001",
        database_name: "db",
        migrations_dir: "migrations",
        remote: false,
      };
      const hostileEnvName = "staging-secret-env-name";
      const defaultEnv = { ...m.config!.environments[0]!, name: "default", bindings: [d1Binding], unresolved: [] };
      const stagingEnv = {
        ...m.config!.environments[0]!,
        name: hostileEnvName,
        bindings: [],
        unresolved: [{ key: "d1_databases", reason: "dynamic" }],
      };
      const req = {
        id: "REQ-sql",
        digest: digestText("req-sql"),
        file: "req.yaml",
        input: {
          key: "sql",
          title: "sql",
          statement: "relational sql",
          priority: "must" as const,
          capabilities: ["sql-relational"],
          semantics: {},
        },
      };

      const unconfirmedOut = discover(req, {
        ...m,
        catalog: loadCatalog(),
        config: { ...m.config!, environments: [defaultEnv, stagingEnv] },
      });
      const sq = unconfirmedOut.candidates.find((c) => c.key === "status-quo")!;
      const min = unconfirmedOut.candidates.find((c) => c.key === "minimal-change")!;

      expect(sq.products).toEqual(["d1"]);
      expect(sq.unverified).toEqual(["sql-relational"]);
      expect(sq.conditions?.some((c) => c.condition.includes("Configure d1"))).toBe(false);

      expect(min.products).toEqual(["d1"]);
      expect(min.satisfies).toEqual(["sql-relational"]);
      expect(min.unverified).toEqual([]);
      expect(min.conditions).toContainEqual({
        product: "d1",
        capability: "sql-relational",
        condition: expect.stringContaining("Configure d1"),
      });
      expect(JSON.stringify(min.conditions)).not.toContain(hostileEnvName);

      // Positive control: confirmed in all environments -> no "Configure d1" condition added.
      const confirmedStaging = { ...stagingEnv, bindings: [d1Binding], unresolved: [] };
      const confirmedOut = discover(req, {
        ...m,
        catalog: loadCatalog(),
        config: { ...m.config!, environments: [defaultEnv, confirmedStaging] },
      });
      const confirmedMin = confirmedOut.candidates.find((c) => c.key === "minimal-change")!;
      expect(confirmedMin.conditions?.some((c) => c.condition.includes("Configure d1"))).toBe(false);
    });
  });
});
