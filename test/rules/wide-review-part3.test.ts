import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { digestText } from "../../src/core/canonical.ts";
import { ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import { Decision } from "../../src/core/schema/records.ts";
import { notExamined } from "../../src/protocol/proposal.ts";
import { accountResourceExists } from "../../src/rules/account-resource-exists.ts";
import { bindingDeclaredVsUsed } from "../../src/rules/binding-declared-vs-used.ts";
import { bindingRemoteToProd } from "../../src/rules/binding-remote-to-prod.ts";
import { doClassDeclaration } from "../../src/rules/do-class-declaration.ts";
import { envResourceMapping } from "../../src/rules/env-resource-mapping.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { depsDigest, notExaminedFile } from "../../src/rules/heuristic-support.ts";
import { kvAtomicRequirement } from "../../src/rules/kv-atomic-requirement.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { queuesIdempotency } from "../../src/rules/queues-idempotency.ts";
import { account, codeUsing, config as baseConfig, model, settings as baseSettings } from "./deterministic-model.ts";
import { heuristicModel, withProof } from "./heuristic-model.ts";

const decisionFixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"));
type Ref = Decision["candidates"][number]["claims"][number]["evidence"][number];
const decisionWith = (evidence: Ref[]) => {
  const d = Decision.parse(decisionFixture);
  return { ...d, candidates: [{ ...d.candidates[0]!, claims: [{ ...d.candidates[0]!.claims[0]!, evidence }] }], judgments: [] };
};

describe("wide-review Commit 3: rules", () => {
  it("OCR-12 keeps do.class-declaration unknown when a matching class is not exported by config.main", () => {
    const m = heuristicModel("clean-do");
    const unexported = {
      ...m,
      code: {
        ...m.code,
        facts: m.code.facts.map((f) => (f.kind === "do.class" ? { ...f, exported_names: undefined } : f)),
      },
    };
    expect(doClassDeclaration.evaluate(unexported)).toMatchObject([
      { status: "unknown", actions: [{ kind: "ask_user", why: { template: "do_class_undeclared" } }] },
    ]);
    const exported = {
      ...m,
      code: {
        ...m.code,
        facts: m.code.facts.map((f) => (f.kind === "do.class" ? { ...f, exported_names: ["SlotCoordinator"] } : f)),
      },
    };
    expect(doClassDeclaration.evaluate(exported)).toMatchObject([
      { status: "not_applicable", severity: "info", actions: [] },
    ]);
  });

  it("OCR-13 / CR-65 reports unresolved exports or migrations at environment scope even without local DO bindings", () => {
    const mMig = heuristicModel("do-migrations-only");
    const envMig = {
      ...mMig.config!.environments[0]!,
      bindings: [],
      unresolved: [{ key: "exports", reason: "dynamic" }],
    };
    expect(doClassDeclaration.evaluate({ ...mMig, config: { ...mMig.config!, environments: [envMig] } })).toMatchObject([
      { subject: "default.durable_objects", status: "unknown", actions: [{ kind: "ask_user", why: { template: "do_exports_unresolved" } }] },
    ]);

    const mExp = heuristicModel("clean-do");
    const envExp = {
      ...mExp.config!.environments[0]!,
      bindings: [],
      unresolved: [{ key: "migrations", reason: "dynamic" }],
    };
    expect(doClassDeclaration.evaluate({ ...mExp, config: { ...mExp.config!, environments: [envExp] } })).toMatchObject([
      { subject: "default.durable_objects", status: "unknown", actions: [{ kind: "ask_user", why: { template: "do_migrations_unresolved" } }] },
    ]);
  });

  it("OCR-30 / CB-3 recognizes walk cap entries in notExaminedFile, evidence.integrity, kv.atomic-requirement and proposal.notExamined", () => {
    const code = codeUsing([]);
    const capped = {
      ...code,
      scope: {
        ...code.scope,
        not_examined: [{ item: "src/b.ts and later files: file cap 2 reached", reason: "too_large" as const }],
      },
    };
    const m = model({ code: capped, decisions: [decisionWith([{ code: "kv.op:src/z.ts#write" }])] });
    expect(notExaminedFile(m, "kv.op:src/z.ts#write")).toBe("src/z.ts");
    expect(notExamined(m, "src/z.ts")).toBe(true);
    expect(notExaminedFile(m, "kv.op:src/a.ts#write")).toBeNull();
    expect(notExamined(m, "src/a.ts")).toBe(false);
    expect(evidenceIntegrity.evaluate(m)).toMatchObject([
      { status: "unknown", actions: [{ kind: "ask_user", why: { template: "code_not_examined" } }] },
    ]);
    // Files before the cap are still genuinely absent.
    const beforeCap = model({ code: capped, decisions: [decisionWith([{ code: "kv.op:src/a.ts#write" }])] });
    expect(evidenceIntegrity.evaluate(beforeCap)).toMatchObject([{ status: "fail" }]);

    // A cap under migrations/ does not cover src/z.ts.
    const migCap = {
      ...code,
      scope: {
        ...code.scope,
        not_examined: [{ item: "migrations/0002.sql and later files under migrations: file cap 1 reached", reason: "too_large" as const }],
      },
    };
    expect(notExaminedFile(model({ code: migCap }), "kv.op:src/z.ts#write")).toBeNull();

    // kv.atomic-requirement treats a linked key beyond the file cap as unknown rather than missing/silent.
    const kvM = heuristicModel("kv-booking-unlinked");
    const kvCapped = {
      ...kvM,
      code: {
        ...kvM.code,
        scope: {
          ...kvM.code.scope,
          not_examined: [{ item: "src/c.ts and later files: entry cap 10 reached", reason: "too_large" as const }],
        },
      },
      requirements: kvM.requirements.map((r) => ({ ...r, input: { ...r.input, links: { code: ["kv.read-then-write:src/z.ts#claimSlot"] } } })),
    };
    expect(kvAtomicRequirement.evaluate(kvCapped)).toMatchObject([
      { status: "unknown", actions: [{ kind: "ask_user", why: { template: "code_not_examined" } }] },
    ]);
  });

  it("CR-61 keeps evidence.integrity unknown when the cited file had an in-file analysis gap", () => {
    const code = codeUsing(["BOOKINGS"]);
    for (const item of ["src/booking.ts:42", "src/booking.ts#BOOKINGS", "src/booking.ts: ./missing"]) {
      const partial = { ...code, scope: { ...code.scope, not_examined: [{ item, reason: "other" as const }] } };
      const m = model({ code: partial, decisions: [decisionWith([{ code: "kv.read-then-write:src/booking.ts#claimSlot" }])] });
      expect(evidenceIntegrity.evaluate(m), item).toMatchObject([{ status: "unknown", actions: [{ kind: "ask_user", why: { template: "code_not_examined" } }] }]);
      // Another fully examined file still fails.
      const other = model({ code: partial, decisions: [decisionWith([{ code: "kv.op:src/other.ts#x" }])] });
      expect(evidenceIntegrity.evaluate(other), item).toMatchObject([{ status: "fail" }]);
    }
  });

  it("OCR-31 reports bounded missing code keys and observation types without echoing untrusted resource names", () => {
    const untrustedName = "INJECT_UNTRUSTED_RESOURCE_NAME";
    const m = model({
      code: codeUsing(["BOOKINGS"]),
      decisions: [decisionWith([
        { fact: "SF-missing-fact" },
        { code: "kv.op:src/gone.ts#fn" },
        { observation: `${account.id}:kv_namespace/${untrustedName}` },
      ])],
    });
    const [r] = evidenceIntegrity.evaluate(m);
    expect(r).toMatchObject({ status: "fail" });
    expect(r!.message).toContain("SF-missing-fact");
    expect(r!.message).toContain("kv.op:src/gone.ts#fn");
    expect(r!.message).toContain("kv_namespace");
    expect(r!.message).not.toContain(untrustedName);
  });

  it("OCR-44 / CR-62 does not infer D1 name-to-ID equality from config entries", () => {
    const U_A = "00000000-0000-0000-0000-0000000000a1";
    const U_B = "00000000-0000-0000-0000-0000000000b2";
    const d1 = (database_name: string | null, database_id: string | null, remote = false) => ({
      type: "d1" as const, name: "DB", database_id, database_name, migrations_dir: null, remote,
    });
    // env.resource-mapping: explicit ID with name "orders" vs name-only "orders" on same account -> unknown, not fail.
    const sharedCfg = ProjectConfig.parse({
      ...baseConfig,
      environments: baseConfig.environments.map((e) =>
        e.name === "default" ? { ...e, bindings: [d1("orders", U_A)] }
        : e.name === "staging" ? { ...e, bindings: [d1("orders", null)] }
        : { ...e, bindings: [] },
      ),
    });
    expect(envResourceMapping.evaluate(model({ config: sharedCfg }))).toMatchObject([
      { status: "unknown", actions: [{ why: { template: "env_resource_database_unknown" } }] },
    ]);

    // binding.remote-to-prod: default gives stale name "orders" -> U_B, production uses name-only "orders",
    // staging remotely binds U_A (which may be production's real "orders") -> must be unknown, NEVER pass!
    const prodCfg = ProjectConfig.parse({
      ...baseConfig,
      environments: [
        { ...baseConfig.environments[0]!, name: "default", bindings: [d1("orders", U_B, false)] },
        { ...baseConfig.environments[1]!, name: "staging", bindings: [d1(null, U_A, true)] },
        { ...baseConfig.environments[1]!, name: "production", bindings: [d1("orders", null, false)] },
      ],
    });
    const prodSettings = ProjectSettings.parse({
      ...baseSettings,
      environments: {
        default: { account: "main", deployed: true, production: false },
        staging: { account: "main", deployed: false, production: false },
        production: { account: "main", deployed: true, production: true },
      },
    });
    expect(bindingRemoteToProd.evaluate(model({ config: prodCfg, settings: prodSettings }))).toMatchObject([
      { subject: "staging.DB", status: "unknown", severity: "critical" },
    ]);
  });

  it("OCR-46 treats configAccountUnmapped environments as unknown accounts rather than sharing a settings label", () => {
    const r2 = (remote: boolean) => ({
      type: "r2" as const, name: "FILES", bucket_name: "assets", jurisdiction: "default", remote,
    });
    const unmappedCfg = ProjectConfig.parse({
      ...baseConfig,
      format: "cloudflare-config-ts",
      file: "cloudflare.config.ts",
      unknown_keys: [
        { path: "accountId", line: 2 },
        { path: "env.staging.accountId", line: 5 },
      ],
      environments: [
        { ...baseConfig.environments[0]!, name: "default", account_id_hash: null, bindings: [r2(false)] },
        { ...baseConfig.environments[1]!, name: "staging", account_id_hash: null, bindings: [r2(true)] },
      ],
    });
    const sameLabel = ProjectSettings.parse({
      ...baseSettings,
      environments: {
        default: { account: "main", deployed: true, production: true },
        staging: { account: "main", deployed: false, production: false },
      },
    });
    expect(envResourceMapping.evaluate(model({ config: unmappedCfg, settings: sameLabel }))).toMatchObject([
      { status: "unknown", actions: [{ why: { template: "env_resource_account_unknown" } }] },
    ]);
    expect(bindingRemoteToProd.evaluate(model({ config: unmappedCfg, settings: sameLabel }))).toMatchObject([
      { subject: "staging.FILES", status: "unknown", severity: "critical" },
    ]);
  });

  it("OCR-48 does not infer deployment or DO script_name from an inferred worker name", () => {
    const staging = baseConfig.environments.find((e) => e.name === "staging")!;
    const cfgDeploy = ProjectConfig.parse({
      ...baseConfig,
      environments: baseConfig.environments.map((e) =>
        e.name === "default"
          ? { ...e, bindings: [{ type: "kv" as const, name: "BOOKINGS", id: "00000000000000000000000000000001", remote: false }] }
          : { ...staging, bindings: [], worker_name: "example-worker-production", worker_name_provenance: "inferred", account_id_hash: account.account.hash },
      ),
    });
    const { staging: _s, ...rest } = baseSettings.environments!;
    const unmappedStaging = ProjectSettings.parse({ ...baseSettings, environments: rest });
    const res = bindingDeclaredVsUsed.evaluate(model({ config: cfgDeploy, settings: unmappedStaging, code: codeUsing(["BOOKINGS"]) }))
      .find((r) => r.subject === "staging.BOOKINGS");
    expect(res).toMatchObject({ status: "unknown", actions: [{ why: { template: "env_deployment_unknown" } }] });

    // account.resource-exists skips local DO check when worker_name is inferred even if staging is deployed.
    const cfgDo = ProjectConfig.parse({
      ...baseConfig,
      environments: [
        { ...baseConfig.environments[0]!, bindings: [], queue_consumers: [] },
        {
          ...staging,
          worker_name: "example-worker",
          worker_name_provenance: "inferred",
          account_id_hash: account.account.hash,
          bindings: [{ type: "durable_object" as const, name: "SLOTS", class_name: "MissingClass", script_name: null }],
        },
      ],
    });
    const deployedStaging = ProjectSettings.parse({
      ...baseSettings,
      environments: {
        default: { account: "main", deployed: true, production: false },
        staging: { account: "main", deployed: true, production: false },
      },
    });
    const doRes = accountResourceExists.evaluate(model({ config: cfgDo, settings: deployedStaging }));
    expect(doRes.find((r) => r.subject === "staging.SLOTS")).toBeUndefined();
    expect(doRes.find((r) => r.subject === "staging.SLOTS (durable_object)")).toMatchObject({ status: "not_applicable" });
  });

  it("OCR-49 requires re-review when any second cited code dependency changes", () => {
    const Q = "queue.consumer:src/index.ts#queue";
    const m0 = withProof(heuristicModel("notify-queue"), { kind: "duplicate-delivery", subject: Q });
    const oldHelperDigest = digestText("export const h = 1;");
    const newHelperDigest = digestText("export const h = 2;");
    const d0 = m0.decisions[0]!;
    const dWithHelper = {
      ...d0,
      deps: { ...d0.deps, code: { ...d0.deps.code, "env.use:src/helper.ts#H": oldHelperDigest } },
    };
    const mEdited = {
      ...m0,
      code: {
        ...m0.code,
        files: [...m0.code.files, { path: "src/helper.ts", digest: newHelperDigest }],
        scope: { ...m0.code.scope, examined: [...m0.code.scope.examined, "src/helper.ts"] },
      },
      decisions: [dWithHelper],
    };
    // depsDigest must refuse to bless the edited dependency.
    expect(depsDigest(mEdited, dWithHelper)).toBeUndefined();
    // Even if a test run somehow stamped the new full-scan digest, findProof must mark it stale with rereview.
    const stamped = {
      ...mEdited,
      decisions: [{
        ...dWithHelper,
        obligations: dWithHelper.obligations.map((o) => ({
          ...o,
          last_run: { ...o.last_run!, code_digest: digestText("any") },
        })),
      }],
    };
    const [r] = queuesIdempotency.evaluate(stamped);
    expect(r).toMatchObject({
      status: "unknown",
      freshness: "stale",
      actions: [{ kind: "resolve_conflict", do: { argv: ["flareplan", "review", "<proposal.json>"] } }],
    });
    expect(r?.actions[0]?.done_when).toContain("src/helper.ts");
  });

  it("CR-64 exempts a DLQ consumer in another environment on the same confirmed account, but not across different or unconfirmed accounts", () => {
    const m = heuristicModel("clean-queue-worker");
    const envA = m.config!.environments[0]!;
    const mainConsumer = envA.queue_consumers.find((c) => c.dead_letter_queue !== null)!;
    const dlqConsumer = envA.queue_consumers.find((c) => c.queue === mainConsumer.dead_letter_queue)!;
    const acctA = digestText("account-a");
    const acctB = digestText("account-b");

    // Same confirmed account via account_id_hash and confirmed deployment -> workerB's DLQ consumer is exempt.
    const deployedSettings = ProjectSettings.parse({
      project: "p",
      environments: {
        default: { account: "main", deployed: true },
        "dlq-worker": { account: "main", deployed: true },
      },
    });
    const sameAcctCfg = {
      ...m.config!,
      environments: [
        { ...envA, name: "default", account_id_hash: acctA, queue_consumers: [mainConsumer] },
        { ...envA, name: "dlq-worker", account_id_hash: acctA, bindings: [], queue_consumers: [dlqConsumer] },
      ],
    };
    const sameRes = queuesConsumerDlq.evaluate({ ...m, config: sameAcctCfg, settings: deployedSettings });
    expect(sameRes.find((r) => r.subject === "environments[1].queues.consumers[0]")).toBeUndefined();

    // Same confirmed account via settings label -> exempt.
    const byLabelCfg = {
      ...m.config!,
      environments: [
        { ...envA, name: "default", account_id_hash: null, queue_consumers: [mainConsumer] },
        { ...envA, name: "dlq-worker", account_id_hash: null, bindings: [], queue_consumers: [dlqConsumer] },
      ],
    };
    const byLabelSettings = ProjectSettings.parse({
      project: "p",
      environments: {
        default: { account: "main", deployed: true },
        "dlq-worker": { account: "main", deployed: true },
      },
    });
    expect(queuesConsumerDlq.evaluate({ ...m, config: byLabelCfg, settings: byLabelSettings })
      .find((r) => r.subject === "environments[1].queues.consumers[0]")).toBeUndefined();

    // Different accounts -> NOT exempt.
    const diffAcctCfg = {
      ...m.config!,
      environments: [
        { ...envA, name: "default", account_id_hash: acctA, queue_consumers: [mainConsumer] },
        { ...envA, name: "dlq-worker", account_id_hash: acctB, bindings: [], queue_consumers: [dlqConsumer] },
      ],
    };
    expect(queuesConsumerDlq.evaluate({ ...m, config: diffAcctCfg }))
      .toContainEqual(expect.objectContaining({ subject: "environments[1].queues.consumers[0]", status: "unknown" }));

    // Unconfirmed accounts (no hash, no shared settings label) -> NOT exempt.
    expect(queuesConsumerDlq.evaluate({ ...m, config: byLabelCfg, settings: ProjectSettings.parse({ project: "p" }) }))
      .toContainEqual(expect.objectContaining({ subject: "environments[1].queues.consumers[0]", status: "unknown" }));

    // Producer sending normal messages to the DLQ on the same account -> NOT exempt.
    const withProdCfg = {
      ...sameAcctCfg,
      environments: [
        { ...sameAcctCfg.environments[0]!, bindings: [{ type: "queue_producer" as const, name: "OUT", queue: dlqConsumer.queue }] },
        sameAcctCfg.environments[1]!,
      ],
    };
    expect(queuesConsumerDlq.evaluate({ ...m, config: withProdCfg, settings: deployedSettings }))
      .toContainEqual(expect.objectContaining({ subject: "environments[1].queues.consumers[0]", status: "unknown" }));
  });
});
