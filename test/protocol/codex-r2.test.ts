import { lstatSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { digest } from "../../src/core/canonical.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { readFileCapped, resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { ProjectConfig } from "../../src/core/schema/config.ts";
import { ProjectSettings } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import { Decision } from "../../src/core/schema/records.ts";
import { attest } from "../../src/protocol/attest.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { queuesConsumerDlq } from "../../src/rules/queues-consumer-dlq.ts";
import { model as detModel, seed as detSeed } from "../rules/deterministic-model.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";
import { fakeRunner, NOW, sandbox, seedDecision, writeUserConfig, type Sandbox } from "./helpers-15b.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });
const sha = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}` as const;

describe("Codex round-2 findings: rules, changes and lock", () => {
  let base: string;
  let repo: string;
  let home: string;
  let prevHome: string | undefined;
  let root: StateRoot;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-cr2-proto-")));
    repo = join(base, "repo");
    home = join(base, "home");
    await mkdir(repo, { recursive: true });
    await mkdir(home, { recursive: true });
    prevHome = process.env.FLAREPLAN_HOME;
    process.env.FLAREPLAN_HOME = home;
    root = await resolveStateRoot({ repo });
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.FLAREPLAN_HOME;
    else process.env.FLAREPLAN_HOME = prevHome;
    await rm(base, { recursive: true, force: true });
  });

  it("R2-3 guides retired cited facts to update the decision instead of sources sync", () => {
    const raw = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"));
    const d = Decision.parse(raw);
    const dec = {
      ...d,
      candidates: [{ ...d.candidates[0]!, claims: [{ ...d.candidates[0]!.claims[0]!, evidence: [{ fact: "SF-kv-no-atomic" }] }] }],
      judgments: [],
    };
    const facts = new Map(detSeed);
    facts.set("SF-kv-no-atomic", {
      ...detSeed.get("SF-kv-no-atomic")!,
      freshness: "stale",
      needs_review: false,
      retired: { at: "2026-12-08T00:00:00.000Z", reason: "quote withdrawn upstream" },
    });
    const [res] = evidenceIntegrity.evaluate(detModel({ facts, decisions: [dec] }));
    expect(res?.status).toBe("unknown");
    expect(res?.actions).toEqual([
      expect.objectContaining({
        kind: "resolve_conflict",
        why: expect.objectContaining({
          template: "fact_retired",
          params: expect.objectContaining({ existing: dec.id, expect_revision: dec.revision, fact: "SF-kv-no-atomic" }),
        }),
        do: { argv: ["flareplan", "review", "<proposal.json>", "--rebase"] },
      }),
    ]);
    expect(res?.actions.some((a) => a.kind === "fetch_source")).toBe(false);
  });

  it("R2-4 deduplicates file edits across temporary CodeKey disappearance and reappearance", async () => {
    const m = heuristicModel("clean-d1-booking");
    const oldDigest = sha(1);
    const newDigest = sha(2);
    const codeKey = "kv.read-then-write:src/worker.ts#claimSlot";
    const glob = "src/*.ts";
    const prev = {
      requirements: {},
      facts: {},
      code: { [codeKey]: oldDigest },
      code_globs: { [glob]: digest({ "src/worker.ts": oldDigest }) },
      snapshot: null,
      rules: {},
    };
    const ledger = await openLedger(root);
    const dec = await ledger.write(
      "Decision",
      {
        id: "DEC-dedup-0001",
        key: "dedup",
        title: "t",
        status: "proposed",
        review: "draft",
        requirements: [],
        context: "ctx",
        drivers: ["d"],
        candidates: [{ key: "c1", kind: "status-quo", title: "c1", products: [], claims: [] }],
        selected: "c1",
        not_selected: [{ candidate: "c2", state: "rejected", reason: "r", reconsider_when: [{ code_changed: glob }] }],
        obligations: [],
        deps: prev,
        inputs_digest: sha(9),
        judgments: [],
      },
      { expectRevision: null, actor: "human", now: NOW },
    );

    // Run 1: src/worker.ts was edited AND config temporarily hid the CodeKey (so `facts` lacks it while `files` has newDigest).
    const modelHiddenKey: Model = {
      ...m,
      decisions: [dec],
      code: {
        ...m.code,
        files: [{ path: "src/worker.ts", digest: newDigest }],
        facts: [],
        scope: { examined: ["src/worker.ts"], not_examined: [] },
      },
    };
    const impacts1 = await computeImpacts(root, modelHiddenKey, NOW);
    expect(impacts1.filter((i) => "code_changed" in i.trigger && i.notify)).toHaveLength(1);

    // Run 2: config is restored so the exact CodeKey reappears on the unchanged edited file (still newDigest).
    const modelRestoredKey: Model = {
      ...modelHiddenKey,
      code: {
        ...modelHiddenKey.code,
        facts: [
          {
            kind: "kv.read-then-write",
            key: codeKey,
            binding: "KV",
            key_expr: '"slot"',
            fn: "claimSlot",
            get_loc: { file: "src/worker.ts", line: 1, column: 2 },
            put_loc: { file: "src/worker.ts", line: 2, column: 2 },
          },
        ],
      },
    };
    const impacts2 = await computeImpacts(root, modelRestoredKey, NOW);
    expect(impacts2.filter((i) => "code_changed" in i.trigger && i.notify)).toEqual([]);
  });

  it("R2-7 does not exempt a DLQ consumer when same-account producer config is unresolved", () => {
    const base = heuristicModel("notify-queue");
    const env0 = base.config!.environments[0]!;
    const makeCfg = (unresolved: { key: string; reason: string }[]) =>
      ProjectConfig.parse({
        ...base.config!,
        environments: [
          {
            ...env0,
            name: "default",
            account_id_hash: sha(1),
            bindings: [],
            queue_consumers: [{ queue: "jobs", max_retries: 3, dead_letter_queue: "jobs-dlq" }],
            unresolved: [],
          },
          {
            ...env0,
            name: "dlq",
            account_id_hash: sha(1),
            bindings: [],
            queue_consumers: [{ queue: "jobs-dlq", max_retries: 3, dead_letter_queue: null }],
            unresolved,
          },
        ],
      });

    const deployedSettings = ProjectSettings.parse({
      project: "p",
      environments: {
        default: { account: "main", deployed: true },
        dlq: { account: "main", deployed: true },
      },
    });

    // Clean config exempts the deployed DLQ consumer.
    expect(
      queuesConsumerDlq.evaluate({ ...base, config: makeCfg([]), settings: deployedSettings })
        .filter((r) => r.subject === "environments[1].queues.consumers[0]"),
    ).toEqual([]);

    // Same-account unresolved producer config keeps the DLQ consumer check unknown.
    for (const key of ["queues.producers", "queues", "*", "env"]) {
      const results = queuesConsumerDlq
        .evaluate({ ...base, config: makeCfg([{ key, reason: "non-literal value" }]), settings: deployedSettings })
        .filter((r) => r.subject === "environments[1].queues.consumers[0]");
      expect(results, `unresolved=${key}`).toEqual([
        expect.objectContaining({
          subject: "environments[1].queues.consumers[0]",
          status: "unknown",
          actions: [expect.objectContaining({ why: expect.objectContaining({ template: "dlq_producers_unresolved" }) })],
        }),
      ]);
    }
  });

  it("R2-8 tailors E_LOCKED owner guidance to foreign host and PID namespace without echoing raw untrusted strings", async () => {
    const lockPath = join(base, "shared.lock");

    // 1. Foreign host
    const foreignHost = "attacker-host\u001b[31m.invalid";
    await writeFile(lockPath, JSON.stringify({ pid: 4242, host: foreignHost, at: "2020-01-01T00:00:00.000Z", nonce: "n1" }));
    let hostErr: any;
    try {
      await acquireLock(lockPath, 30, "shared.lock");
    } catch (e) {
      hostErr = e;
    }
    expect(hostErr?.code).toBe("E_LOCKED");
    expect(hostErr?.info?.got).toContain("another host");
    expect(hostErr?.info?.fix?.why?.params?.owner_scope).toBe("other_host");
    expect(hostErr?.info?.fix?.options?.[0]).toMatch(/owning host/i);
    expect(JSON.stringify(hostErr?.info?.fix)).not.toContain("attacker-host");

    // 2. Foreign PID namespace on this host
    await writeFile(lockPath, JSON.stringify({ pid: 4242, host: hostname(), pidns: "pid:[9999999999]", at: "2020-01-01T00:00:00.000Z", nonce: "n2" }));
    let nsErr: any;
    try {
      await acquireLock(lockPath, 30, "shared.lock");
    } catch (e) {
      nsErr = e;
    }
    expect(nsErr?.code).toBe("E_LOCKED");
    expect(nsErr?.info?.got).toContain("another PID namespace");
    expect(nsErr?.info?.fix?.why?.params?.owner_scope).toBe("other_pidns");
    expect(nsErr?.info?.fix?.options?.[0]).toMatch(/owning PID namespace/i);
    expect(JSON.stringify(nsErr?.info?.fix)).not.toContain("9999999999");
  });
});

describe("Codex round-2 findings: R2-9 attest Node isolation flags", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it.each([
    ["--test-isolation", ["node", "--test", "--test-isolation", "none"]],
    ["--experimental-test-isolation", ["node", "--test", "--experimental-test-isolation", "none"]],
  ])("R2-9 treats %s as a value-taking option on the Node summary path", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: NOW, allowRemote: [], exec });
    expect(out.reason).toBeNull();
    expect(out.obligation.status).toBe("passed");
    expect(calls[0]!.args).not.toContain("--reporter=json");
  });
});

describe("Codex round-2 findings: R2-10 orphan publish links", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("R2-10 cleans up a recorded dead-PID orphaned publish link on proposal new retry without overwriting", async () => {
    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const propPath = join(t.repo, ".flareplan/inputs/proposals/booking-path.json");
    const orig = await readFile(propPath, "utf8");
    const orphanTmp = join(t.repo, ".flareplan/inputs/proposals/.booking-path.json.99999999.deadbeef.tmp");
    await link(propPath, orphanTmp);
    expect(lstatSync(propPath).nlink).toBe(2);
    const { readlink } = await import("node:fs/promises");
    const { hostname } = await import("node:os");
    const { sha256Hex } = await import("../../src/core/canonical.ts");
    const journalDir = join(t.root.privateDir, "publish");
    await mkdir(journalDir, { recursive: true, mode: 0o700 });
    const st = lstatSync(propPath);
    const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
    await writeFile(
      join(journalDir, `${sha256Hex(propPath).slice(0, 16)}.json`),
      JSON.stringify({ path: propPath, tmp: orphanTmp, pid: 99999999, host: hostname(), ...(pidns ? { pidns } : {}), dev: st.dev, ino: st.ino }),
      { mode: 0o600 },
    );

    // Retrying `proposal new` with the same key still rejects overwriting, AND cleans up the recorded dead-PID hard link.
    await expect(newProposal(t.root, "REQ-no-double-booking", "booking-path", T1)).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(lstatSync(propPath).nlink).toBe(1);
    expect(await readFileCapped(propPath, 1024 * 1024)).toBe(orig);
  });
});
