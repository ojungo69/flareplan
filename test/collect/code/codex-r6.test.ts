import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { digestText } from "../../../src/core/canonical.ts";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";
import type { CodeFact } from "../../../src/core/schema/code.ts";
import { ProjectSettings } from "../../../src/core/schema/inputs.ts";
import { d1CheckThenAct } from "../../../src/rules/d1-check-then-act.ts";
import { doClassDeclaration } from "../../../src/rules/do-class-declaration.ts";
import { queuesConsumerDlq } from "../../../src/rules/queues-consumer-dlq.ts";
import { heuristicModel } from "../../rules/heuristic-model.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const SETTINGS = { project: "codex-r6" };
const ofKind = <K extends CodeFact["kind"]>(facts: CodeFact[], kind: K) =>
  facts.filter((f): f is Extract<CodeFact, { kind: K }> => f.kind === kind);

describe("Codex round-6 findings: D1 INSERT triggers, DO class expressions, cross-env DLQs", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-cr6-code-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function writeFiles(base: string, files: Record<string, string>): Promise<void> {
    for (const [rel, body] of Object.entries(files)) {
      const full = join(base, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await writeFile(full, body);
    }
  }

  it.each([
    [
      "plain INSERT with literal/bound value matching pinned SELECT",
      [
        "export async function claimSlot(env: { DB: D1Database }, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1").first()) return false;',
        '  await env.DB.prepare("INSERT INTO bookings (slot, user) VALUES (?, ?)").bind(1, user).run();',
        "  return true;",
        "}",
      ].join("\n"),
    ],
    [
      "INSERT OR IGNORE checking meta.changes",
      [
        "export async function claimSlot(env: { DB: D1Database }, user: string) {",
        '  if (await env.DB.prepare("SELECT 1 FROM bookings WHERE slot = 1").first()) return false;',
        '  const r = await env.DB.prepare("INSERT OR IGNORE INTO bookings (slot, user) VALUES (?, ?)").bind(1, user).run();',
        "  return r.meta.changes === 1;",
        "}",
      ].join("\n"),
    ],
  ])("R6-1 refuses unique_constraint on %s when a surviving INSERT trigger exists", async (_label, code) => {
    const sub = join(dir, _label.replace(/\W+/g, "-"));
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name: "d1-trigger",
        main: "src/index.ts",
        d1_databases: [{ binding: "DB", database_id: "00000000-0000-4000-8000-0000000000d1" }],
      }),
      "migrations/0001_init.sql": [
        "CREATE TABLE bookings (id INTEGER PRIMARY KEY, slot INTEGER NOT NULL UNIQUE, user TEXT);",
        "CREATE TRIGGER evict AFTER INSERT ON bookings BEGIN DELETE FROM bookings WHERE slot = NEW.slot; END;",
      ].join("\n"),
      "src/index.ts": code,
    });
    const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
    const [fact] = ofKind(snap.facts, "d1.check-then-act");
    expect(fact).toMatchObject({ mitigations: [], conflict_trigger_unknown: true });

    const m = heuristicModel("d1-race-linked");
    m.requirements[0]!.input.links = { code: [fact!.key] };
    expect(d1CheckThenAct.evaluate({ ...m, code: snap })).toMatchObject([
      { status: "unknown", actions: [{ kind: "run_obligation" }] },
    ]);
  });

  it("R6-2 resolves re-exported default named ClassExpression DurableObject classes", async () => {
    const sub = join(dir, "do-class-expr");
    await writeFiles(sub, {
      "wrangler.jsonc": JSON.stringify({
        name: "do-class-expr",
        main: "src/index.ts",
        durable_objects: {
          bindings: [
            { name: "COUNTER", class_name: "Counter" },
            { name: "SHADOW", class_name: "Shadow" },
          ],
        },
        exports: {
          Counter: { type: "durable-object", state: "created", storage: "sqlite" },
          Shadow: { type: "durable-object", state: "created", storage: "sqlite" },
        },
      }),
      "src/counter.ts": 'import { DurableObject } from "cloudflare:workers";\nexport default (class Counter extends DurableObject {});\n',
      "src/shadow.ts": [
        'import { DurableObject } from "cloudflare:workers";',
        "const Shadow = 123;",
        "export default (class Shadow extends DurableObject {});",
        "export { Shadow };",
      ].join("\n"),
      "src/index.ts": [
        'export { default as Counter } from "./counter";',
        'export { Shadow } from "./shadow";',
        'export default { fetch() { return new Response("ok"); } };',
      ].join("\n"),
    });
    const snap = await buildCodeSnapshot(sub, SETTINGS, NOW);
    const counter = ofKind(snap.facts, "do.class").find((c) => c.class_name === "Counter");
    const shadow = ofKind(snap.facts, "do.class").find((c) => c.class_name === "Shadow");
    expect(counter?.exported_names).toContain("Counter");
    expect(counter?.exported_by?.["src/index.ts"]).toContain("Counter");
    expect(shadow?.exported_names).toBeUndefined();
    expect(shadow?.exported_by?.["src/index.ts"]).toBeUndefined();

    const res = doClassDeclaration.evaluate({ ...heuristicModel("clean-do"), config: snap.config, code: snap });
    expect(res.find((r) => r.subject === "default.COUNTER")).toMatchObject({ status: "not_applicable" });
    expect(res.find((r) => r.subject === "default.SHADOW")).toMatchObject({ status: "unknown" });
  });

  it("R6-3 checks chained DLQs across same-account environments and stops exempting DLQ consumers that set their own DLQ", () => {
    const m = heuristicModel("notify-queue");
    const env0 = m.config!.environments[0]!;
    const acctA = digestText("acct-a");
    const acctB = digestText("acct-b");

    // Chained on same confirmed account with confirmed deployment: default (`jobs` -> `retry`) and dlq-worker (`retry` -> `archive`), nothing reads `archive`.
    const deployedSettings = ProjectSettings.parse({
      project: "p",
      environments: {
        default: { account: "a", deployed: true },
        "dlq-worker": { account: "a", deployed: true },
      },
    });
    const chainedSameAccount = {
      ...m.config!,
      environments: [
        { ...env0, name: "default", account_id_hash: acctA, bindings: [], queue_consumers: [{ queue: "jobs", max_retries: 3, dead_letter_queue: "retry" }], unresolved: [] },
        { ...env0, name: "dlq-worker", account_id_hash: acctA, bindings: [], queue_consumers: [{ queue: "retry", max_retries: 3, dead_letter_queue: "archive" }], unresolved: [] },
      ],
    };
    const sameRes = queuesConsumerDlq.evaluate({ ...m, config: chainedSameAccount, settings: deployedSettings });
    // `retry` is consumed in dlq-worker on the same confirmed account -> default/jobs must NOT report dlq_without_consumer.
    expect(sameRes.find((r) => r.subject === "queues.consumers[0]")).toBeUndefined();
    // `dlq-worker/retry` declares its own `dead_letter_queue: "archive"` -> NOT exempt, and nothing consumes `archive`.
    expect(sameRes.find((r) => r.subject === "environments[1].queues.consumers[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
    });

    // Negative control: different confirmed accounts -> `jobs` -> `retry` is NOT considered consumed across accounts.
    const differentAccounts = {
      ...m.config!,
      environments: [
        { ...env0, name: "default", account_id_hash: acctA, bindings: [], queue_consumers: [{ queue: "jobs", max_retries: 3, dead_letter_queue: "retry" }], unresolved: [] },
        { ...env0, name: "dlq-worker", account_id_hash: acctB, bindings: [], queue_consumers: [{ queue: "retry", max_retries: 3, dead_letter_queue: "archive" }], unresolved: [] },
      ],
    };
    const diffRes = queuesConsumerDlq.evaluate({ ...m, config: differentAccounts });
    expect(diffRes.find((r) => r.subject === "queues.consumers[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
    });
    expect(diffRes.find((r) => r.subject === "environments[1].queues.consumers[0]")).toMatchObject({
      status: "unknown",
      actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_without_consumer" }) })],
    });
  });
});
