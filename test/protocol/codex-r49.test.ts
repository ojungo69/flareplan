import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeImpacts } from "../../src/changes/impact.ts";
import { buildCodeSnapshot } from "../../src/collect/code/snapshot.ts";
import { addFact, disagreeing } from "../../src/collect/sources/facts.ts";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { sources } from "../../src/commands/sources.ts";
import { loadModel } from "../../src/core/engine.ts";
import { EXIT } from "../../src/core/errors.ts";
import type { Fetcher } from "../../src/core/io.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { cleanStoredReason } from "../../src/core/redact.ts";
import { ProjectSettings, ProposalInput, type Predicate } from "../../src/core/schema/inputs.ts";
import { codeWatchDigest, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { evidenceIntegrity } from "../../src/rules/evidence-integrity.ts";
import { withTty } from "./helpers-15b.ts";
import { T1, type TempRepo, tempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });

const T2 = "2026-12-07T10:00:00.000Z";
const T3 = "2026-12-08T10:00:00.000Z";
const T4 = "2026-12-09T10:00:00.000Z";
const ACCOUNT = "deadbeefdeadbeefdeadbeefdeadbeef";
const PROPOSAL = ".flareplan/inputs/proposals/round-49.json";
const PAGE_A = "https://developers.cloudflare.com/workers/round-49/page-a/";
const PAGE_B = "https://developers.cloudflare.com/workers/round-49/page-b/";
const PAGE_C = "https://developers.cloudflare.com/workers/round-49/page-c/";
const QUOTE_A = "The limit is 100.";
const QUOTE_B = "The limit is 200.";
const QUOTE_C = "The limit is 300.";
const pages = fixtureFetcher({ [PAGE_A]: QUOTE_A, [PAGE_B]: QUOTE_B, [PAGE_C]: QUOTE_C });
const pageBUnavailable: Fetcher = async (url) => url.href === PAGE_B
  ? { status: 500, contentType: "text/plain", body: "", finalUrl: url.href }
  : pages(url);

describe("Codex round-49 findings", () => {
  let t: TempRepo;

  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  async function removeMain() {
    const file = join(t.repo, "wrangler.jsonc");
    await writeFile(file, (await readFile(file, "utf8")).replace(/^  "main": .*\n/m, ""));
  }

  async function recordDecision(watches: Predicate[], fact?: string) {
    await newProposal(t.root, "REQ-no-double-booking", "round-49", T1);
    const proposal = ProposalInput.parse(JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8")));
    proposal.decision.key = "round-49";
    proposal.not_selected[0]!.reconsider_when.push(...watches);
    if (fact) {
      for (const candidate of proposal.candidates) {
        for (const claim of candidate.claims) claim.evidence = [{ fact }];
      }
    }
    await writeFile(join(t.repo, PROPOSAL), JSON.stringify(proposal));
    const reviewed = await t.run(["review", PROPOSAL], T1);
    expect(reviewed.env.errors).toEqual([]);
    return (await (await openLedger(t.root)).list("Decision"))[0]!;
  }

  async function addLimit(url: string, quote: string) {
    return addFact(await openLedger(t.root), pages, { url, quote, key: "r49-worker-limit", claim: "Worker limit", appliesTo: "workers" }, T1);
  }

  async function sync(fetcher: Fetcher, now: string, expectedExit: number = EXIT.complete) {
    const exit = await sources(["sync", "--json"], {
      cwd: t.repo, now, fetcher, stdout: () => {}, exec: async () => { throw new Error("sources sync never runs cf"); },
    });
    expect(exit).toBe(expectedExit);
  }

  it("R49-1 excludes declaration-capable globs and keeps other source globs inventoried", async () => {
    await removeMain();
    const m = await loadModel(t.root, { now: T1 });
    expect(m.config?.main).toBeNull();
    expect(m.code.scope.not_examined).toEqual([]);
    for (const glob of [
      "./src/*.ts", "src/*.ts", "src/**/*.ts", "**/*.ts", "src/new-*.ts", "src/foo.?.ts", "src/foo.[cd].ts",
      "src/foo[._]d.ts", "src/*.[cm][jt]s", "src/foo[^a]d.mts", "src/foo[!a]d.cts", "src/foo\\.d.ts",
      "src/foo[[:punct:]]d.ts", "src/foo.[[:alpha:]].ts", "src/foo.[]d].ts", "src/foo[.d.ts", "src/foo.d\\.ts",
    ]) {
      expect(inventoryLimitsWatch(m, glob), glob).toBe(true);
      expect(codeWatchDigest(m, glob), glob).toBeNull();
    }
    for (const glob of [
      "src/*.js", "src/*.tsx", "src/*.[cm]js", "src/worker.[jt]s", "src/*-handler.ts", "src/foo.[ab].ts", "src/worker.ts",
      "src/foo.[!d].ts", "src/foo.[^d].ts", "src/foo.[]a].ts", "src/foo.[\\]a].ts", "src/foo.[[:digit:]].ts",
    ]) {
      expect(inventoryLimitsWatch(m, glob), glob).toBe(false);
      expect(codeWatchDigest(m, glob), glob).not.toBeNull();
    }
  });

  it("R49-1 leaves declaration changes unevaluated and reports additions to an inventoried watch", async () => {
    await removeMain();
    // The separate Env declaration scan skips directories with their own Worker config.
    await writeFile(join(t.repo, "src/wrangler.jsonc"), JSON.stringify({ name: "nested-worker" }));
    const types = { code_changed: "./src/*.ts" };
    const handler = { code_changed: "src/*-handler.ts" };
    const decision = await recordDecision([types, handler]);
    expect(decision.deps.code_globs).toMatchObject({ [types.code_changed]: null, [handler.code_changed]: expect.any(String) });

    for (const [now, declaration] of [[T2, "string"], [T3, "number"]] as const) {
      await writeFile(join(t.repo, "src/types.d.ts"), `declare type Item = ${declaration};\n`);
      const explained = await t.run(["explain", decision.id], now);
      expect(explained.env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([
        expect.objectContaining({ predicate: types, status: "not_evaluated" }),
        expect.objectContaining({ predicate: handler, status: "not_fired" }),
      ]) });
      expect(explained.env.actions).toContainEqual(expect.objectContaining({
        why: expect.objectContaining({ template: "code_watch_uninventoried", params: expect.objectContaining({ decision: decision.id }) }),
      }));
      const m = await loadModel(t.root, { now });
      expect(m.code.files.map((f) => f.path)).not.toContain("src/types.d.ts");
      // Only fired watches produce impacts. The unevaluated watch is surfaced by explain.
      expect(await computeImpacts(t.root, m, now)).toEqual([]);
    }

    await writeFile(join(t.repo, "src/new-handler.ts"), "export const handler = 1;\n");
    expect((await t.run(["explain", decision.id], T4)).env.results[0]).toMatchObject({ reconsider_when: expect.arrayContaining([
      expect.objectContaining({ predicate: handler, status: "fired" }),
    ]) });
    expect(await computeImpacts(t.root, await loadModel(t.root, { now: T4 }), T4)).toMatchObject([{ trigger: handler, notify: true }]);
  });

  it("R49-2 redacts unregistered account IDs in environment variables and headers", () => {
    for (const [input, expected] of [
      [`CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}`, "CLOUDFLARE_ACCOUNT_ID=<account>"],
      [`CF_ACCOUNT_ID=${ACCOUNT}`, "CF_ACCOUNT_ID=<account>"],
      [`MY_ACCOUNT_ID="${ACCOUNT}"`, 'MY_ACCOUNT_ID="<account>"'],
      [`cloudflareAccountId=${ACCOUNT}`, "cloudflareAccountId=<account>"],
      [`cfAccountId: ${ACCOUNT}`, "cfAccountId: <account>"],
      [`x-cloudflare-account-id: ${ACCOUNT}`, "x-cloudflare-account-id: <account>"],
      [`account_id=${ACCOUNT}`, "account_id=<account>"],
      [`cLoUdFlArE_aCcOuNt_Id=${ACCOUNT.toUpperCase()}`, "cLoUdFlArE_aCcOuNt_Id=<account>"],
    ] as const) expect(cleanStoredReason(input), input).toBe(expected);
    for (const input of [`kv_namespace_id=${ACCOUNT}`, `CF_ACCOUNT_ID=${ACCOUNT}0`, `account_id=${ACCOUNT}deadbeef`]) {
      expect(cleanStoredReason(input)).toBe(input);
    }
  });

  it("R49-2 scrubs an unregistered account ID from the retirement result and ledger", async () => {
    const b = await addLimit(PAGE_B, QUOTE_B);
    await sync(pageBUnavailable, T2);
    const retired = await withTty(true, () => t.run(["facts", "retire", b.id, "--reason", `retired from CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}`], T3));
    const reason = "retired from CLOUDFLARE_ACCOUNT_ID=<account>";
    expect(retired.exit).toBe(0);
    expect(retired.out).not.toContain(ACCOUNT);
    expect(retired.env.results[0]).toMatchObject({ id: b.id, retired: { reason } });
    expect(await (await openLedger(t.root)).read("SourceFact", b.id)).toMatchObject({ retired: { reason } });
  });

  it("R49-3 immediately restores a cited peer's freshness when the last disagreement is retired", async () => {
    const a = await addLimit(PAGE_A, QUOTE_A);
    const b = await addLimit(PAGE_B, QUOTE_B);
    const ledger = await openLedger(t.root);
    expect((await ledger.read("SourceFact", a.id))?.freshness).toBe("conflict");
    expect((await ledger.read("SourceFact", b.id))?.freshness).toBe("conflict");
    const decision = await recordDecision([], a.id);

    await sync(pageBUnavailable, T2, EXIT.needs);
    expect((await ledger.read("SourceFact", b.id))?.freshness).toBe("unavailable");
    expect((await ledger.read("SourceFact", a.id))?.freshness).toBe("conflict");

    const reason = "This page is no longer maintained.";
    const retired = await withTty(true, () => t.run(["facts", "retire", b.id, "--reason", reason], T3));
    expect(retired.exit).toBe(0);
    expect(await ledger.read("SourceFact", b.id)).toMatchObject({ freshness: "stale", retired: { reason }, needs_review: false });
    const m = await loadModel(t.root, { now: T3 });
    expect(m.facts.get(a.id)?.freshness).toBe("current");
    expect(evidenceIntegrity.evaluate(m)).toContainEqual(expect.objectContaining({ subject: decision.id, status: "pass" }));

    await sync(pages, T4);
    expect((await ledger.read("SourceFact", a.id))?.freshness).toBe("current");
    expect(await ledger.read("SourceFact", b.id)).toMatchObject({ freshness: "stale", retired: { reason } });
  });

  it("R49-3 keeps an active disagreement when a different peer is retired", async () => {
    const a = await addLimit(PAGE_A, QUOTE_A);
    const b = await addLimit(PAGE_B, QUOTE_B);
    const c = await addLimit(PAGE_C, QUOTE_C);
    await sync(pageBUnavailable, T2, EXIT.needs);
    expect((await withTty(true, () => t.run(["facts", "retire", b.id, "--reason", "Page withdrawn."], T3))).exit).toBe(0);

    const ledger = await openLedger(t.root);
    const facts = await ledger.list("SourceFact");
    const currentA = facts.find((f) => f.id === a.id)!;
    expect(currentA.freshness).toBe("conflict");
    expect(disagreeing(facts, currentA).map((f) => f.id)).toEqual([c.id]);
    expect(disagreeing(facts, facts.find((f) => f.id === b.id)!)).toEqual([]);
  });

  describe("R49-4 bounds export discovery across environments", () => {
    const envNames = Array.from({ length: 60 }, (_, i) => `env-${i}`);
    const names = Array.from({ length: 3_000 }, (_, i) => `value${i}`);
    const locals = names.map((name) => `export const ${name} = 1;`).join("\n");
    const counter = 'import { DurableObject } from "cloudflare:workers";\nexport class Counter extends DurableObject {}\n';
    const settings = ProjectSettings.parse({ project: "codex-r49" });

    async function snapshot(shared: string, extraFiles: Record<string, string> = {}) {
      const repo = join(t.base, "export-project");
      await mkdir(join(repo, "src"), { recursive: true });
      const env = Object.fromEntries(envNames.map((name) => [name, { main: `src/${name}.ts` }]));
      await Promise.all([
        writeFile(join(repo, "wrangler.jsonc"), JSON.stringify({ name: "round-49-exports", env })),
        writeFile(join(repo, "src/shared.ts"), shared),
        ...envNames.map((name) => writeFile(join(repo, `src/${name}.ts`), 'export * from "./shared";\n')),
        ...Object.entries(extraFiles).map(([file, contents]) => writeFile(join(repo, "src", file), contents)),
      ]);
      const start = performance.now();
      const code = await buildCodeSnapshot(repo, settings, T1);
      expect(performance.now() - start).toBeLessThan(5_000);
      return code;
    }

    it("scans shared exports without resolving names when there are no Durable Object classes", async () => {
      const code = await snapshot(locals);
      expect(code.scope.not_examined).toEqual([]);
      expect(code.files.filter((f) => f.path.startsWith("src/"))).toHaveLength(envNames.length + 1);
      expect(code.facts.some((f) => f.kind === "do.class")).toBe(false);
    });

    it("resolves the class across all entrypoints among thousands of unrelated local exports", async () => {
      const code = await snapshot(`${locals}\n${counter}`);
      expect(code.scope.not_examined).toEqual([]);
      expect(code.facts.find((f) => f.kind === "do.class")).toMatchObject({
        class_name: "Counter",
        exported_by: Object.fromEntries(envNames.map((name) => [`src/${name}.ts`, ["Counter"]])),
      });
    });

    it("records the cap when repeated star barrels still enumerate too many re-export candidates", async () => {
      const reexports = `export { ${names.map((name) => `value as ${name}`).join(", ")} } from "./value";\n`;
      const branches = Array.from({ length: 4 }, (_, i) => `branch-${i}`);
      const stars = branches.map((name) => `export * from "./${name}";`).join("\n");
      const code = await snapshot(`${counter}${reexports}${stars}`, {
        "value.ts": "export const value = 1;\n",
        ...Object.fromEntries(branches.map((name) => [`${name}.ts`, reexports])),
      });
      expect(code.files.filter((f) => f.path.startsWith("src/"))).toHaveLength(envNames.length + branches.length + 2);
      expect(code.scope.not_examined).toEqual([{ item: expect.stringMatching(/^src\/env-\d+\.ts: export graph cap reached$/), reason: "other" }]);
      const counterFact = code.facts.find((f) => f.kind === "do.class");
      expect(counterFact).toMatchObject({ class_name: "Counter", exported_by: expect.any(Object) });
      expect(Object.keys(counterFact?.exported_by ?? {})).toHaveLength(4);
    });
  });
});
