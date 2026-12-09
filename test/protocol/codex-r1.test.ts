import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { currentDeps, evaluatePredicate } from "../../src/changes/predicates.ts";
import { paginate } from "../../src/collect/account/paginate.ts";
import type { Transport } from "../../src/collect/account/transport.ts";
import { reviewFact, syncFacts } from "../../src/collect/sources/facts.ts";
import { check } from "../../src/commands/check.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { facts as factsCmd } from "../../src/commands/facts.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { ProposalInput } from "../../src/core/schema/inputs.ts";
import type { Model } from "../../src/core/schema/model.ts";
import type { Decision, SourceFact } from "../../src/core/schema/records.ts";
import { loadCatalog } from "../../src/discover/catalog.ts";
import { discover } from "../../src/discover/discover.ts";
import { attest } from "../../src/protocol/attest.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import * as proposalMod from "../../src/protocol/proposal.ts";
import { decisionInputsDigest, writeAdr } from "../../src/protocol/review.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";
import { fakeRunner, NOW, sandbox, seedDecision, writeUserConfig, type Sandbox } from "./helpers-15b.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });
const T2 = "2026-12-07T10:00:00.000Z";
const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";
const sha = (n: number) => `sha256:${n.toString(16).padStart(64, "0")}` as const;

async function setupProposal(t: TempRepo) {
  await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
  const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
  p.decision.key = "booking-path";
  p.candidates[0].claims[0].evidence.push({ code: CODE });
  await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
  return p;
}

describe("Codex round-1 findings: pagination, discover and changes", () => {
  let base: string;
  let repo: string;
  let home: string;
  let prevHome: string | undefined;
  let root: StateRoot;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-cr1-misc-")));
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

  it("CR1-2 marks pagination partial when per_page changes across pages and later totals are omitted", async () => {
    const t: Transport = {
      kind: "cf",
      version: async () => "1.0.0",
      whoami: async () => ({ authenticated: true, principal: "p", accounts: [{ id: "a", name: "n" }] }),
      page: async (_op, opts) => {
        if (opts.page === 1) {
          return {
            kind: "ok",
            items: [{ id: "1", title: "k1" }, { id: "2", title: "k2" }],
            info: { page: 1, per_page: 2, total_pages: 2 },
          };
        }
        return {
          kind: "ok",
          items: [{ id: "4", title: "k4" }],
          info: { page: 2, per_page: 3 },
        };
      },
    };
    const res = await paginate(t, "kv.namespaces.list", { accountId: "a" });
    expect(res.coverage.status).toBe("partial");
    expect(res.coverage.reason).toBe("listing_changed");
  });

  it("CR1-4 keeps status-quo capabilities unverified when an environment leaves that product unresolved", () => {
    const m = heuristicModel("clean-d1-booking");
    const kvBinding = { type: "kv" as const, name: "KV", id: "0000000000000000000000000000000a", remote: false };
    const defaultEnv = { ...m.config!.environments[0]!, name: "default", bindings: [kvBinding], unresolved: [] };
    const stagingEnv = { ...m.config!.environments[0]!, name: "staging", bindings: [], unresolved: [{ key: "kv_namespaces", reason: "dynamic" }] };
    const req = {
      id: "REQ-kv",
      digest: sha(1),
      file: "req.yaml",
      input: { key: "kv", title: "kv", statement: "key-value store", priority: "must" as const, capabilities: ["key-value"], semantics: {} },
    };
    const custom: Model = {
      ...m,
      catalog: loadCatalog(),
      config: { ...m.config!, environments: [defaultEnv, stagingEnv] },
      code: {
        ...m.code,
        facts: [{ kind: "kv.op", key: "kv.op:src/index.ts#fetch", binding: "KV", op: "get", key_expr: '"k"', fn: "fetch", loc: { file: "src/index.ts", line: 1, column: 1 } }],
      },
    };
    const out = discover(req, custom);
    const sq = out.candidates.find((c) => c.key === "status-quo")!;
    expect(sq.products).toContain("kv");
    expect(sq.satisfies).toEqual([]);
    expect(sq.unverified).toContain("key-value");
  });

  it("CR1-5 does not fire code_changed when file digest is unchanged and only config dropped a binding fact", async () => {
    const m = heuristicModel("clean-d1-booking");
    const sameDigest = sha(7);
    const codeKey = "kv.op:src/worker.tsx#fetch";
    const modelPartial: Model = {
      ...m,
      config: { ...m.config!, main: null },
      code: {
        ...m.code,
        files: [{ path: "src/worker.tsx", digest: sameDigest }],
        facts: [],
        scope: { examined: ["src/worker.tsx"], not_examined: [{ item: "other/dir", reason: "other" }] },
      },
    };
    const prev = { requirements: {}, facts: {}, code: { [codeKey]: sameDigest }, code_globs: { "src/*.tsx": digest({ "src/worker.tsx": sameDigest }) }, snapshot: null, rules: {} };
    const curPartial = await currentDeps(root, prev, modelPartial);
    expect(evaluatePredicate({ code_changed: "src/*.tsx" }, prev, curPartial, modelPartial, new Set())).toBe("not_evaluated");

    const modelComplete: Model = {
      ...modelPartial,
      code: { ...modelPartial.code, scope: { examined: ["src/worker.tsx"], not_examined: [] } },
    };
    const curComplete = await currentDeps(root, prev, modelComplete);
    expect(evaluatePredicate({ code_changed: "src/*.tsx" }, prev, curComplete, modelComplete, new Set())).toBe("not_fired");

    const ledger = await openLedger(root);
    const dec = await ledger.write(
      "Decision",
      {
        id: "DEC-unchanged-0001",
        key: "unchanged",
        title: "t",
        status: "proposed",
        review: "draft",
        requirements: [],
        context: "ctx",
        drivers: ["d"],
        candidates: [{ key: "c1", kind: "status-quo", title: "c1", products: [], claims: [] }],
        selected: "c1",
        not_selected: [{ candidate: "c2", state: "rejected", reason: "r", reconsider_when: [{ code_changed: "src/*.tsx" }] }],
        obligations: [],
        deps: prev,
        inputs_digest: sha(9),
        judgments: [],
      },
      { expectRevision: null, actor: "human", now: NOW },
    );
    const impacts = await computeImpacts(root, { ...modelComplete, decisions: [dec] }, NOW);
    expect(impacts.filter((i) => "code_changed" in i.trigger)).toEqual([]);
  });
});

describe("Codex round-1 findings: protocol and commands", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("CR1-3 detects proposal edits before writing Decision on review --rebase", async () => {
    await setupProposal(t);
    const first = await t.run(["review", FILE]);
    expect(first.env.errors).toEqual([]);
    const m1 = await loadModel(t.root, { now: T1 });
    const d1 = m1.decisions[0]!;
    // Simulate a reviewed decision with a judgment so mutation on conflict is unmistakable.
    const { kind: _k, schema_version: _s, revision: rev1, parent_revision: _pr, updated_at: _u, updated_by: _ub, ...content } = d1;
    const reviewed = await (await openLedger(t.root)).write(
      "Decision",
      {
        ...content,
        review: "reviewed",
        judgments: [{ about: { candidate: d1.selected, requirement: d1.requirements[0]! }, verdict: "supports", reasoning: "ok", evidence: [{ code: CODE }], accepted: true, reason: null }],
      },
      { expectRevision: rev1, actor: "human", now: T1 },
    );

    // Mutate the watched source file so rebase WOULD rewrite the decision, AND edit the proposal right after validateProposal reads it.
    await writeFile(join(t.repo, "src/booking.ts"), `${await readFile(join(t.repo, "src/booking.ts"), "utf8")}\n// edited\n`);
    const origValidate = proposalMod.validateProposal;
    const spy = vi.spyOn(proposalMod, "validateProposal").mockImplementation((...args) => {
      // Simulate concurrent edit to proposal right before decision write.
      const res = origValidate(...args);
      return res;
    });
    // Better: spy on readBase called right before ledger.write, or edit proposal inside validateProposal synchronously via fs.
    spy.mockRestore();
    const { writeFileSync } = await import("node:fs");
    const propPath = join(t.repo, FILE);
    const origText = await readFile(propPath, "utf8");
    const spy2 = vi.spyOn(proposalMod, "validateProposal").mockImplementation((...args) => {
      const res = origValidate(...args);
      writeFileSync(propPath, `${origText}\n`);
      return res;
    });
    try {
      const rebased = await t.run(["review", FILE, "--rebase"], T2);
      expect(rebased.exit).toBe(3);
      expect(rebased.env.errors[0]?.code).toBe("E_REVISION_CONFLICT");
    } finally {
      spy2.mockRestore();
    }

    const after = await (await openLedger(t.root)).read("Decision", reviewed.id);
    expect(after?.revision).toBe(reviewed.revision);
    expect(after?.review).toBe("reviewed");
    expect(after?.judgments).toHaveLength(1);
  });

  it("CR1-11 separates stale withdrawn facts from unavailable ones in check --full and allows retiring them", async () => {
    const ledger = await openLedger(t.root);
    const baseFact = {
      url: "https://developers.cloudflare.com/kv/",
      section: "Limits",
      quote: "legacy quote removed upstream",
      quote_digest: digestText("legacy quote removed upstream"),
      context: "",
      context_digest: digestText(""),
      claim: "legacy claim",
      applies_to: "kv",
      fetched_at: T1,
      origin: "added" as const,
      needs_review: true,
      review: "unreviewed" as const,
      suspicious_content: false,
    };
    await ledger.write("SourceFact", { ...baseFact, id: "SF-stale-gone-0001", freshness: "stale" }, { expectRevision: null, actor: "flareplan", now: T1 });
    await ledger.write("SourceFact", { ...baseFact, id: "SF-unavail-tmp-0002", freshness: "unavailable" }, { expectRevision: null, actor: "flareplan", now: T1 });

    // reviewFact refuses stale with a retire fix (not sources sync).
    await expect(reviewFact(ledger, "SF-stale-gone-0001", T2)).rejects.toMatchObject({
      code: "E_VALIDATION",
      info: { fix: { do: { argv: expect.arrayContaining(["flareplan", "facts", "retire", "SF-stale-gone-0001"]) } } },
    });

    // check --full separates stale (facts retire) from unavailable (sources sync).
    const runWith = async (cmd: typeof check | typeof factsCmd, argv: string[], tty = false) => {
      let out = "";
      const ctx: CommandContext = {
        cwd: t.repo,
        now: T2,
        exec: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }),
        fetcher: async () => ({ status: 200, finalUrl: "https://developers.cloudflare.com/kv/", contentType: "text/plain", body: "totally different page" }),
        stdout: (s) => { out += s; },
      };
      const prev = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", { value: tty, configurable: true });
      try {
        const exit = await cmd(["--json", ...argv], ctx);
        return { exit, env: JSON.parse(out) };
      } finally {
        if (prev) Object.defineProperty(process.stdin, "isTTY", prev);
      }
    };

    const full1 = await runWith(check, ["--full"]);
    const results1 = full1.env.results as { rule?: string; subject?: string; actions?: { do: { argv: string[] } }[] }[];
    const staleRes = results1.find((r) => r.rule === "sources.needs-review" && r.subject === "SF-stale-gone-0001");
    const unavailRes = results1.find((r) => r.rule === "sources.needs-review" && r.subject === "SF-unavail-tmp-0002");
    expect(staleRes?.actions?.[0]?.do.argv).toEqual(["flareplan", "facts", "retire", "SF-stale-gone-0001", "--reason", "<why>"]);
    expect(unavailRes?.actions?.[0]?.do.argv).toEqual(["flareplan", "sources", "sync"]);

    // facts retire requires TTY, then retires the stale fact without treating it as current.
    const noTty = await runWith(factsCmd, ["retire", "SF-stale-gone-0001", "--reason", "quote removed upstream"], false);
    expect([noTty.exit, noTty.env.errors[0]?.code]).toEqual([2, "E_NEEDS_TTY"]);

    const retired = await runWith(factsCmd, ["retire", "SF-stale-gone-0001", "--reason", "quote removed upstream"], true);
    expect(retired.exit).toBe(0);
    const stored = await ledger.read("SourceFact", "SF-stale-gone-0001");
    expect(stored).toMatchObject({ freshness: "stale", needs_review: false, retired: { reason: "quote removed upstream" } });

    // check --full no longer flags the retired fact, even after a later sources sync.
    await syncFacts(ledger, async () => ({ status: 200, finalUrl: "https://developers.cloudflare.com/kv/", contentType: "text/plain", body: "legacy quote removed upstream with new context" }), T2);
    const afterSync = await ledger.read("SourceFact", "SF-stale-gone-0001");
    expect(afterSync?.freshness).toBe("stale");
    expect(afterSync?.needs_review).toBe(false);

    const full2 = await runWith(check, ["--full"]);
    const results2 = full2.env.results as { rule?: string; subject?: string }[];
    expect(results2.some((r) => r.rule === "sources.needs-review" && r.subject === "SF-stale-gone-0001")).toBe(false);
  });

  it("CR1-12 does not suggest review --rebase when a watched fact or requirement without baseline is gone", async () => {
    const p = await setupProposal(t);
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
    const first = await t.run(["review", FILE]);
    const id = (first.env.results[0] as { decision: { id: string } }).decision.id;

    // Simulate a legacy decision watching a removed fact and a removed requirement with no baselines.
    const m = await loadModel(t.root, { now: T1 });
    const d = m.decisions.find((x) => x.id === id)!;
    const { kind: _k, schema_version: _s, revision, parent_revision: _pr, updated_at: _u, updated_by: _ub, ...content } = d;
    const parsedP = ProposalInput.parse(p);
    const notSelected = [
      {
        ...d.not_selected[0]!,
        reconsider_when: [
          ...d.not_selected[0]!.reconsider_when,
          { fact_changed: "SF-removed-fact-0001" },
          { requirement_changed: "REQ-removed-req" },
        ],
      },
    ];
    await (await openLedger(t.root)).write(
      "Decision",
      { ...content, not_selected: notSelected, inputs_digest: decisionInputsDigest(digest(parsedP), d.deps) },
      { expectRevision: revision, actor: "agent", now: T1 },
    );

    const ex = await t.run(["explain", id], T2);
    const factAction = ex.env.actions.find((a) => a.why.params.fact === "SF-removed-fact-0001");
    const reqAction = ex.env.actions.find((a) => a.why.params.requirement === "REQ-removed-req");
    expect(factAction).toBeDefined();
    expect(reqAction).toBeDefined();
    expect(factAction!.why.template).toBe("fact_watch_target_missing");
    expect(reqAction!.why.template).toBe("requirement_watch_target_missing");
    expect(factAction!.do.argv).not.toContain("--rebase");
    expect(reqAction!.do.argv).not.toContain("--rebase");
    expect(factAction!.done_when).toMatch(/restore|replace|remove/i);
    expect(reqAction!.done_when).toMatch(/restore|replace|remove/i);
  });

  it("CR1-14 guides ADR conflict recovery to review --adr <DEC> and regenerates ADR from the latest revision", async () => {
    await setupProposal(t);
    await t.run(["review", FILE]);
    const m = await loadModel(t.root, { now: T1 });
    const d1 = m.decisions[0]!;
    const { kind: _k, schema_version: _s, revision, parent_revision: _pr, updated_at: _u, updated_by: _ub, ...content } = d1;
    const d2 = await (await openLedger(t.root)).write(
      "Decision",
      { ...content, title: "Updated Title", review: "reviewed" },
      { expectRevision: revision, actor: "human", now: "2026-12-08T10:00:00Z" },
    );
    const adrDir = join(t.root.root, "adr");
    for (const n of await readdir(adrDir)) await rm(join(adrDir, n));

    let err: unknown;
    try {
      await writeAdr(t.root, d1, m, "keep", []);
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: "E_REVISION_CONFLICT",
      info: { fix: { do: { argv: ["flareplan", "review", "--adr", d1.id] } } },
    });

    // Running the suggested command actually writes the ADR from the latest revision without modifying the ledger.
    const regen = await t.run(["review", "--adr", d1.id], "2026-12-08T10:01:00Z");
    expect(regen.exit).toBe(0);
    const files = await readdir(adrDir);
    expect(files).toEqual([`20261208-${d2.key}.md`]);
    const text = await readFile(join(adrDir, files[0]!), "utf8");
    expect(text).toContain("Updated Title");
    const after = await (await openLedger(t.root)).read("Decision", d1.id);
    expect(after?.revision).toBe(d2.revision);
    expect(after?.review).toBe("reviewed");
  });
});

describe("Codex round-1 findings: CR1-10 Node runner option values", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it.each([
    ["node --test --test-reporter tap", ["node", "--test", "--test-reporter", "tap"]],
    ["node --import tsx --test", ["node", "--import", "tsx", "--test"]],
    ["node --test --test-name-pattern foo", ["node", "--test", "--test-name-pattern", "foo"]],
  ])("accepts %s on the Node summary path without adding Vitest flags", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: NOW, allowRemote: [], exec });
    expect(out.reason).toBeNull();
    expect(out.obligation.status).toBe("passed");
    expect(calls[0]!.args).not.toContain("--reporter=json");
  });

  it.each([
    ["extra test file after option value", ["node", "--test", "--test-reporter", "tap", "other.test.mjs"]],
    ["option missing its value", ["node", "--test", "--test-reporter"]],
  ])("still rejects %s from the Node summary path", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: NOW, allowRemote: [], exec });
    expect(out.reason).toBe("summary_unreadable");
    expect(calls[0]!.args).toContain("--reporter=json");
  });
});
