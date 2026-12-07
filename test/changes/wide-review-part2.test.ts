import { readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { absentWatchedPaths, currentDeps, evaluatePredicate } from "../../src/changes/predicates.ts";
import { addSuppression, Suppression } from "../../src/changes/suppress.ts";
import { snapshotStale } from "../../src/collect/account/inventory.ts";
import { paginate } from "../../src/collect/account/paginate.ts";
import type { Transport } from "../../src/collect/account/transport.ts";
import { loadProjectConfig } from "../../src/collect/config/load.ts";
import { reviewFact } from "../../src/collect/sources/facts.ts";
import { digest, digestText, sha256Hex } from "../../src/core/canonical.ts";
import { makeId } from "../../src/core/ids.ts";
import { openLedger } from "../../src/core/ledger.ts";
import * as paths from "../../src/core/paths.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { CheckResult, Decision, SourceFact } from "../../src/core/schema/records.ts";
import { readUsage } from "../../src/cost/usage.ts";
import { discover, productsInUse } from "../../src/discover/discover.ts";
import { depFiles } from "../../src/protocol/explain.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";

const NOW = "2026-12-06T12:00:00.000Z";
const sha = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}` as const;
const baseDecision = (): Omit<Decision, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by"> => {
  const { kind: _k, schema_version: _sv, revision: _r, parent_revision: _pr, updated_at: _ua, updated_by: _ub, ...rest } = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"),
  ) as Decision;
  return rest;
};

describe("wide-review Commit 2: account, config, sources, discover, cost, changes", () => {
  let base: string;
  let repo: string;
  let home: string;
  let prevHome: string | undefined;
  let root: StateRoot;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-wr2-")));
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

  it("OCR-3 reports the selected rel path on parse/schema errors in readUsage", async () => {
    await writeFile(join(repo, "unregistered-usage.yaml"), "scenarios: [not-a-map]\n");
    await expect(readUsage(repo, "unregistered-usage.yaml")).rejects.toMatchObject({
      code: "E_VALIDATION",
      infos: expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining("unregistered-usage.yaml") })]),
    });
  });

  it("OCR-4 treats future or invalid account snapshot timestamps as stale", () => {
    expect(snapshotStale({ taken_at: "2026-12-10T12:00:00.000Z" }, NOW)).toBe(true);
    expect(snapshotStale({ taken_at: "not-a-date" }, NOW)).toBe(true);
    expect(snapshotStale({ taken_at: NOW }, NOW)).toBe(false);
  });

  it("CR-9 uses retained total_pages when a subsequent page omits totals", async () => {
    let calls = 0;
    const t: Transport = {
      kind: "cf",
      version: async () => "1.0.0",
      whoami: async () => ({ authenticated: true, principal: "p", accounts: [{ id: "a", name: "n" }] }),
      page: async (_op, opts) => {
        calls++;
        if (opts.page === 1) return { kind: "ok", items: [{ id: "1", title: "k1" }], info: { page: 1, per_page: 1, total_pages: 2, total_count: 2 } };
        return { kind: "ok", items: [{ id: "2", title: "k2" }], info: { page: 2, per_page: 1 } };
      },
    };
    const res = await paginate(t, "kv.namespaces.list", { accountId: "a" });
    expect(calls).toBe(2);
    expect(res.coverage.status).toBe("complete");
    expect(res.items).toHaveLength(2);
  });

  it("OCR-16 distinguishes an unreadable directory during config detection from not_configured", async () => {
    const sub = join(repo, "unreadable");
    await mkdir(sub, { recursive: true });
    await chmod(sub, 0o000);
    try {
      const loaded = await loadProjectConfig(repo, { project: "x" });
      expect(loaded.config).toBeNull();
      expect(loaded.notExamined).toContainEqual(expect.objectContaining({ reason: "other" }));
      expect(loaded.notExamined.some((n) => n.reason === "not_configured")).toBe(false);
    } finally {
      await chmod(sub, 0o755);
    }
  });

  it("OCR-17 does not treat a capability claim with empty fact_ids as current evidence", () => {
    const m = heuristicModel("clean-d1-booking");
    const env = { ...m.config!.environments[0]!, bindings: [{ type: "d1" as const, name: "DB", database_id: "id-1", database_name: "db", migrations_dir: null, remote: false }] };
    const req = { id: "REQ-c", digest: sha(1), file: "req.yaml", input: { key: "c", title: "c", statement: "single winner", priority: "must" as const, capabilities: ["single-winner"], semantics: {} } };
    const custom: Model = {
      ...m,
      config: { ...m.config!, environments: [env] },
      catalog: {
        capabilities: [{ id: "single-winner", label_en: "single winner", label_ja: "単一勝者" }],
        products: [
          {
            id: "d1",
            name: "D1",
            docs_url: "https://developers.cloudflare.com/d1/",
            llms_url: null,
            rss_url: null,
            checked_at: NOW,
            status: { value: "generally-available", fact_ids: [] },
            capabilities: [{ product: "d1", capability: "single-winner", fact_ids: [], condition: null }],
            gaps: [],
          },
        ],
      },
    };
    const out = discover(req, custom);
    const sq = out.candidates.find((c) => c.key === "status-quo")!;
    expect(sq.products).toEqual(["d1"]);
    expect(sq.satisfies).toEqual([]);
    expect(sq.unverified).toContain("single-winner");
  });

  it("OCR-18 keeps code-evidenced products in productsInUse when an env leaves that binding key unresolved", () => {
    const m = heuristicModel("clean-d1-booking");
    const env = { ...m.config!.environments[0]!, bindings: [], unresolved: [{ key: "kv_namespaces", reason: "dynamic" }] };
    const custom: Model = {
      ...m,
      config: { ...m.config!, environments: [env] },
      code: {
        ...m.code,
        facts: [{ kind: "kv.op", key: "kv.op:src/index.ts#fetch", binding: "KV", op: "get", key_expr: '"k"', fn: "fetch", loc: { file: "src/index.ts", line: 1, column: 1 } }],
      },
      catalog: {
        capabilities: [],
        products: [{ id: "kv", name: "KV", docs_url: "https://developers.cloudflare.com/kv/", llms_url: null, rss_url: null, checked_at: NOW, status: { value: "unknown", fact_ids: [] }, capabilities: [], gaps: [] }],
      },
    };
    expect(productsInUse(custom)).toContain("kv");
  });

  it("OCR-19 rejects reviewFact when a source fact is unavailable, stale, or set_aside", async () => {
    const ledger = await openLedger(root);
    const seed: Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by"> = {
      id: "SF-unavail-fact",
      url: "https://developers.cloudflare.com/kv/",
      section: "Limits",
      quote: "example quote",
      quote_digest: digestText("example quote"),
      context: "example context",
      context_digest: digestText("example context"),
      claim: "example claim",
      applies_to: "kv",
      freshness: "unavailable",
      freshness_episode: { regressed: false, recoveries: 0 },
      fetched_at: NOW,
      origin: "added",
      needs_review: true,
      review: "unreviewed",
      suspicious_content: false,
    };
    await ledger.write("SourceFact", seed, { expectRevision: null, actor: "flareplan", now: NOW });
    await expect(reviewFact(ledger, "SF-unavail-fact", NOW)).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("CR-2 rejects suppressions where until_fact_changes.fact does not match top-level fact", () => {
    const decisionOnlyWithFactWatch = {
      id: "sup-0123456789ab",
      decision: "DEC-sample-0001",
      reason: "waiting",
      created_at: NOW,
      expires_at: "2026-12-20",
      until_fact_changes: { fact: "SF-some-fact", digest: sha(1) },
    };
    expect(Suppression.safeParse(decisionOnlyWithFactWatch).success).toBe(false);
  });

  it("CR-6 does not fail addSuppression when seal cleanup fails after body commit", async () => {
    const m = heuristicModel("clean-d1-booking");
    const factId = [...m.facts.keys()][0]!;
    const bodyPath = join(root.root, "suppressions.json");
    const realAtomic = paths.writeFileAtomic;
    let bodyDone = false;
    const spy = vi.spyOn(paths, "writeFileAtomic").mockImplementation(async (file, ...args) => {
      if (bodyDone) throw new Error("seal cleanup error");
      await realAtomic(file, ...args);
      if (file === bodyPath) bodyDone = true;
    });
    try {
      const added = await addSuppression(root, { fact: factId, reason: "r", until: "2026-12-20" }, m, NOW);
      expect(added.reason).toBe("r");
    } finally {
      spy.mockRestore();
    }
  });

  it("OCR-11/CR-7 notifies on repeated rule status transition A -> B -> A -> B with same inputs_digest", async () => {
    const m = heuristicModel("clean-d1-booking");
    const ledger = await openLedger(root);
    const d = {
      ...baseDecision(),
      id: "DEC-repeat-0001",
      key: "repeat",
      requirements: [],
      not_selected: [],
      obligations: [],
      deps: { requirements: {}, facts: {}, code: {}, snapshot: null, rules: {} },
    };
    const rec = await ledger.write("Decision", d, { expectRevision: null, actor: "human", now: NOW });
    const model: Model = { ...m, decisions: [rec] };
    const mk = (status: CheckResult["status"]): CheckResult[] => [
      {
        rule: "evidence.integrity",
        rule_version: 5,
        rule_kind: "deterministic",
        subject: rec.id,
        status,
        freshness: "current",
        provenance: "observed",
        severity: "high",
        message: "m",
        evidence: [],
        scope: { examined: [], not_examined: [] },
        actions: [],
        inputs_digest: sha(42),
        reused: false,
      },
    ];
    expect(await computeImpacts(root, model, NOW, mk("pass"))).toEqual([]);
    const first = await computeImpacts(root, model, NOW, mk("fail"));
    expect(first).toHaveLength(1);
    const recovery = await computeImpacts(root, model, NOW, mk("pass"));
    expect(recovery).toHaveLength(1);
    const repeat = await computeImpacts(root, model, NOW, mk("fail"));
    expect(repeat).toHaveLength(1);
    expect(repeat[0]!.id).not.toBe(first[0]!.id);
  });

  it("OCR-6 deduplicates pre-a018e65 silent impacts whose salt lacked the silent suffix", async () => {
    const m = heuristicModel("clean-d1-booking");
    const factId = [...m.facts.keys()][0]!;
    const ledger = await openLedger(root);
    const d = {
      ...baseDecision(),
      id: "DEC-silent-0001",
      key: "silent",
      requirements: [],
      not_selected: [],
      obligations: [],
      deps: { requirements: {}, facts: { [factId]: sha(1) }, code: {}, snapshot: null, rules: {} },
    };
    const rec = await ledger.write("Decision", d, { expectRevision: null, actor: "human", now: NOW });
    const f = m.facts.get(factId)!;
    const after = digest({ quote: f.quote_digest, context: f.context_digest });
    const oldSalt = `${rec.id}\0${JSON.stringify({ fact_changed: factId })}\0${sha(1)}\0${after}`;
    const oldId = makeId("IMP", sha256Hex(oldSalt).slice(0, 12), oldSalt);
    await ledger.write(
      "ChangeImpact",
      {
        id: oldId,
        decision: rec.id,
        trigger: { fact_changed: factId },
        before: sha(1),
        after,
        previous_reason: "ctx",
        remaining_concerns: [],
        verify_with: [`flareplan explain ${rec.id}`],
        notify: false,
        triage: "dismissed",
      },
      { expectRevision: null, actor: "flareplan", now: NOW },
    );
    const written = await computeImpacts(root, { ...m, decisions: [rec] }, NOW);
    expect(written).toEqual([]);
  });

  it("CR-3 fires code_changed when a CodeKey disappears from an examined file even under a partial scan", async () => {
    const m = heuristicModel("clean-d1-booking");
    const codeKey = "kv.read-then-write:src/worker.ts#claim";
    const before = sha(1);
    const after = sha(2);
    const model: Model = {
      ...m,
      code: {
        ...m.code,
        files: [{ path: "src/worker.ts", digest: after }],
        facts: [],
        scope: { examined: ["src/worker.ts"], not_examined: [{ item: "other/dir", reason: "other" }] },
      },
    };
    const prev = { requirements: {}, facts: {}, code: { [codeKey]: before }, code_globs: { "src/*.ts": null }, snapshot: null, rules: {} };
    const cur = await currentDeps(root, prev, model);
    expect(evaluatePredicate({ code_changed: "src/*.ts" }, prev, cur, model, new Set())).toBe("fired");
  });

  it("OCR-32/OCR-21 returns not_evaluated instead of fired when an off-scan test file is unreadable", async () => {
    const m = heuristicModel("clean-d1-booking");
    await mkdir(join(repo, "tests"), { recursive: true });
    await writeFile(join(repo, "tests/claim.test.ts"), "export const x = 1;\n");
    await chmod(join(repo, "tests/claim.test.ts"), 0o000);
    try {
      const model: Model = {
        ...m,
        config: { ...m.config!, main: null },
        code: {
          ...m.code,
          files: [{ path: "src/index.ts", digest: sha(1) }],
          scope: { examined: ["src/index.ts"], not_examined: [] },
        },
      };
      const scanDigest = digest({ "src/index.ts": sha(1) });
      const d = {
        id: "DEC-test-0001",
        not_selected: [{ candidate: "c2", reason: "r", reconsider_when: [{ code_changed: "**/*" }] }],
        deps: { requirements: {}, facts: {}, code: { "src/index.ts": sha(1), "tests/claim.test.ts": sha(3) }, code_globs: { "**/*": scanDigest }, snapshot: null, rules: {} },
      } as unknown as Decision;
      const cur = await currentDeps(root, d.deps, model);
      const absent = await absentWatchedPaths(root, d, cur, model);
      expect(absent.has("tests/claim.test.ts")).toBe(false);
      expect(evaluatePredicate({ code_changed: "**/*" }, d.deps, cur, model, absent)).toBe("not_evaluated");
      // OCR-21: depFiles propagates unexpected non-I/O errors.
      const spy = vi.spyOn(paths, "readFileCapped").mockRejectedValueOnce(new TypeError("boom"));
      try {
        await expect(depFiles(root, d, model)).rejects.toThrow("boom");
      } finally {
        spy.mockRestore();
      }
    } finally {
      await chmod(join(repo, "tests/claim.test.ts"), 0o644);
    }
  });
});
