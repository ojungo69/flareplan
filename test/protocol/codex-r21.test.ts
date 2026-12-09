import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { AccountSnapshot } from "../../src/core/schema/account.ts";
import { ProposalInput, ProjectSettings } from "../../src/core/schema/inputs.ts";
import { codeWatchDigest, entrypointLimitsWatch, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { decisionInputsDigest } from "../../src/protocol/review.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { account as baseAccount } from "../rules/deterministic-model.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";
import { T1, tempRepo } from "./proposal-path-fixture.ts";

const FILE = ".flareplan/inputs/proposals/booking-path.json";
const T2 = "2026-12-08T10:00:00.000Z";

describe("Codex round-21 DLQ, code_globs migration & migrations_dir findings", () => {
  describe("R21-1 does not use cross-environment workers.list or deployed flags to suppress DLQ warnings", () => {
    it("keeps cross-env DLQ checks unknown even when workers.list and settings confirm deployment, while matching same-env consumers", () => {
      const m = heuristicModel("clean-queue-worker");
      const envA = m.config!.environments[0]!;
      const mainConsumer = envA.queue_consumers.find((c) => c.dead_letter_queue !== null)!;
      const dlqConsumer = envA.queue_consumers.find((c) => c.queue === mainConsumer.dead_letter_queue)!;
      const acctA = digestText("account-a");

      const crossCfg = {
        ...m.config!,
        environments: [
          {
            ...envA,
            name: "default",
            account_id_hash: acctA,
            worker_name: "api-worker",
            worker_name_provenance: "documented" as const,
            queue_consumers: [mainConsumer],
          },
          {
            ...envA,
            name: "staging",
            account_id_hash: acctA,
            worker_name: "dlq-worker",
            worker_name_provenance: "documented" as const,
            bindings: [],
            queue_consumers: [dlqConsumer],
          },
        ],
      };

      const deployedSettings = ProjectSettings.parse({
        project: "p",
        environments: {
          default: { account: "main", deployed: true },
          staging: { account: "main", deployed: true },
        },
      });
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

      const crossRes = queuesConsumerDlq.evaluate({
        ...m,
        config: crossCfg,
        settings: deployedSettings,
        account: freshAccount,
      });
      expect(crossRes).toContainEqual(
        expect.objectContaining({
          subject: "queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
        }),
      );
      expect(crossRes).toContainEqual(
        expect.objectContaining({
          subject: "environments[1].queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "consumer_without_dlq" }) })],
        }),
      );

      // Positive control: both producer's DLQ and DLQ consumer in the same environment still match.
      const sameEnvCfg = {
        ...m.config!,
        environments: [{ ...envA, name: "default", account_id_hash: acctA, queue_consumers: [mainConsumer, dlqConsumer] }],
      };
      expect(queuesConsumerDlq.evaluate({ ...m, config: sameEnvCfg, settings: deployedSettings, account: freshAccount })).toEqual([]);
    });
  });

  describe("R21-2 does not fire spurious changes on legacy pre-normalization code_globs baselines", () => {
    it("marks unnormalized legacy code_globs baselines as not_evaluated until rebased, while keeping already-normalized legacy globs live", async () => {
      const t = await tempRepo();
      try {
        // Remove `main` so walkSources runs full source inventory, and add `src/worker.js`.
        const wranglerPath = join(t.repo, "wrangler.jsonc");
        await writeFile(wranglerPath, (await readFile(wranglerPath, "utf8")).replace(/^  "main": .*\n/m, ""));
        const jsPath = join(t.repo, "src/worker.js");
        await writeFile(jsPath, "export const ok = 1;\n");

        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
        tpl.decision.key = "booking-path";
        tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "./src/*.js" });
        await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

        const rev = await t.run(["review", FILE], T1);
        expect(rev.env.errors).toEqual([]);
        const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;

        // Simulate a legacy pre-normalization Decision record (without `code_globs_version`),
        // where `./src/*.js` matched nothing and saved `digest({})`.
        const m0 = await loadModel(t.root, { now: T1 });
        const d0 = m0.decisions.find((d) => d.id === decId)!;
        const { "src/worker.js": _w, ...legacyCode } = d0.deps.code;
        const { code_globs_version: _v, ...restDeps } = d0.deps;
        const legacyDeps = {
          ...restDeps,
          code: legacyCode,
          code_globs: { "./src/*.js": digest({}) },
        };
        const parsedProposal = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, FILE), "utf8")));
        const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d0;
        const legacyRecord = await (await openLedger(t.root)).write(
          "Decision",
          { ...content, deps: legacyDeps, inputs_digest: decisionInputsDigest(digest(parsedProposal), legacyDeps) },
          { expectRevision: revision, actor: "agent", now: T1 },
        );

        // Without any code edits: must NOT falsely fire or trigger impacts or refuse `review` without --rebase.
        const explainLegacy = await t.run(["explain", decId], T2);
        expect(explainLegacy.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "./src/*.js" }, status: "not_evaluated" }),
          ]),
        });
        expect(explainLegacy.env.actions).toContainEqual(
          expect.objectContaining({ why: expect.objectContaining({ template: "code_watch_baseline_missing" }) }),
        );

        const mLegacy = await loadModel(t.root, { now: T2 });
        const impactsLegacy = await computeImpacts(t.root, mLegacy, T2);
        expect(impactsLegacy.filter((i) => "code_changed" in i.trigger && i.trigger.code_changed === "./src/*.js" && i.notify)).toEqual([]);

        const repeatNoRebase = await t.run(["review", FILE], T2);
        expect(repeatNoRebase.env.errors).toEqual([]);
        expect((repeatNoRebase.env.results[0] as { decision: { revision: string } }).decision.revision).toBe(legacyRecord.revision);

        // Rebasing upgrades the baseline to `code_globs_version: 2`, after which real changes fire normally.
        const rebased = await t.run(["review", FILE, "--rebase"], T2);
        expect(rebased.env.errors).toEqual([]);
        const rebasedDecision = (await loadModel(t.root, { now: T2 })).decisions.find((d) => d.id === decId)!;
        expect(rebasedDecision.deps.code_globs_version).toBe(2);

        const explainRebased = await t.run(["explain", decId], T2);
        expect(explainRebased.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "./src/*.js" }, status: "not_fired" }),
          ]),
        });

        await writeFile(join(t.repo, "src/added.js"), "export const added = 2;\n");
        const explainAfterAdd = await t.run(["explain", decId], T2);
        expect(explainAfterAdd.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "./src/*.js" }, status: "fired" }),
          ]),
        });
        const impactsAfterAdd = await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2);
        expect(impactsAfterAdd).toContainEqual(
          expect.objectContaining({ trigger: { code_changed: "./src/*.js" }, notify: true }),
        );
      } finally {
        await t.done();
      }
    });

    it("still evaluates legacy records without code_globs_version when the watched glob was already normalized", async () => {
      const t = await tempRepo();
      try {
        const wranglerPath = join(t.repo, "wrangler.jsonc");
        await writeFile(wranglerPath, (await readFile(wranglerPath, "utf8")).replace(/^  "main": .*\n/m, ""));
        const jsPath = join(t.repo, "src/worker.js");
        await writeFile(jsPath, "export const ok = 1;\n");

        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
        tpl.decision.key = "booking-path";
        tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "src/*.js" });
        await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

        const rev = await t.run(["review", FILE], T1);
        const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;
        const m0 = await loadModel(t.root, { now: T1 });
        const d0 = m0.decisions.find((d) => d.id === decId)!;
        const { code_globs_version: _v, ...legacyDeps } = d0.deps;
        const parsedProposal = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, FILE), "utf8")));
        const { kind: _k, schema_version: _s, revision, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d0;
        await (await openLedger(t.root)).write(
          "Decision",
          { ...content, deps: legacyDeps, inputs_digest: decisionInputsDigest(digest(parsedProposal), legacyDeps) },
          { expectRevision: revision, actor: "agent", now: T1 },
        );

        const beforeEdit = await t.run(["explain", decId], T2);
        expect(beforeEdit.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "src/*.js" }, status: "not_fired" }),
          ]),
        });

        await writeFile(jsPath, "export const ok = 2;\n");
        const afterEdit = await t.run(["explain", decId], T2);
        expect(afterEdit.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "src/*.js" }, status: "fired" }),
          ]),
        });
      } finally {
        await t.done();
      }
    });
  });

  describe("R21-3 normalizes trailing slashes on D1 migrations_dir in code watch helpers", () => {
    it("inventories migrations/*.sql and detects newly added migrations when migrations_dir has trailing slashes", async () => {
      const t = await tempRepo();
      try {
        const wranglerPath = join(t.repo, "wrangler.jsonc");
        await writeFile(
          wranglerPath,
          JSON.stringify(
            {
              name: "booking-api",
              main: "src/index.ts",
              kv_namespaces: [{ binding: "BOOKINGS", id: "0000000000000000000000000000000a" }],
              d1_databases: [
                {
                  binding: "DB",
                  database_name: "app",
                  database_id: "00000000-0000-4000-8000-0000000000d1",
                  migrations_dir: "migrations/",
                },
              ],
            },
            null,
            2,
          ),
        );
        await mkdir(join(t.repo, "migrations"), { recursive: true });
        await writeFile(join(t.repo, "migrations/0001_init.sql"), "CREATE TABLE t (id INTEGER PRIMARY KEY);\n");

        const m0 = await loadModel(t.root, { now: T1 });
        expect(inventoryLimitsWatch(m0, "migrations/*.sql")).toBe(false);
        expect(entrypointLimitsWatch(m0, "migrations/*.sql")).toBe(false);
        expect(codeWatchDigest(m0, "migrations/*.sql")).not.toBeNull();

        await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
        const tpl = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
        tpl.decision.key = "booking-path";
        tpl.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
        tpl.not_selected[0].reconsider_when.push({ code_changed: "migrations/*.sql" });
        await writeFile(join(t.repo, FILE), JSON.stringify(tpl, null, 2));

        const rev = await t.run(["review", FILE], T1);
        expect(rev.env.errors).toEqual([]);
        const decId = (rev.env.results[0] as { decision: { id: string } }).decision.id;
        const recorded = (await loadModel(t.root, { now: T1 })).decisions.find((d) => d.id === decId)!;
        expect(recorded.deps.code_globs?.["migrations/*.sql"]).toEqual(expect.stringMatching(/^sha256:/));

        // Add a brand-new migration file without modifying 0001_init.sql.
        await writeFile(join(t.repo, "migrations/0002_add.sql"), "ALTER TABLE t ADD COLUMN note TEXT;\n");
        const explained = await t.run(["explain", decId], T2);
        expect(explained.env.results[0]).toMatchObject({
          reconsider_when: expect.arrayContaining([
            expect.objectContaining({ predicate: { code_changed: "migrations/*.sql" }, status: "fired" }),
          ]),
        });
        const impacts = await computeImpacts(t.root, await loadModel(t.root, { now: T2 }), T2);
        expect(impacts).toContainEqual(
          expect.objectContaining({ trigger: { code_changed: "migrations/*.sql" }, notify: true }),
        );

        // Also check `./migrations/` and `migrations//` variants directly.
        for (const variant of ["./migrations/", "migrations//"]) {
          const variantModel = {
            ...m0,
            config: {
              ...m0.config!,
              environments: m0.config!.environments.map((env) => ({
                ...env,
                bindings: env.bindings.map((b) => (b.type === "d1" ? { ...b, migrations_dir: variant } : b)),
              })),
            },
          };
          expect(codeWatchDigest(variantModel, "migrations/*.sql"), variant).not.toBeNull();
        }
      } finally {
        await t.done();
      }
    });
  });
});
