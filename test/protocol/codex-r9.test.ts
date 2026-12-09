import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addFact, retireFact, syncFacts } from "../../src/collect/sources/facts.ts";
import { fixtureFetcher } from "../../src/collect/sources/fetcher.ts";
import { COMMANDS } from "../../src/commands/index.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { resolveStateRoot } from "../../src/core/paths.ts";
import { Envelope as EnvelopeSchema } from "../../src/core/schema/actions.ts";
import { attest } from "../../src/protocol/attest.ts";
import { fakeRunner, NOW as PROTO_NOW, sandbox, seedDecision, writeUserConfig, type Sandbox } from "./helpers-15b.ts";

const doc = (rel: string) => readFileSync(fileURLToPath(new URL(`../../fixtures/docs/${rel}`, import.meta.url)), "utf8");
const KV_URL = "https://developers.cloudflare.com/kv/concepts/how-kv-works/";
const WRITE_URL = "https://developers.cloudflare.com/kv/api/write-key-value-pairs/";
const T0 = "2026-12-06T12:00:00.000Z";
const T1 = "2026-12-06T12:01:00.000Z";
const T2 = "2026-12-06T12:02:00.000Z";

describe("Codex round-9 findings: R9-4 --use-largepages in attest", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it.each([
    ["node --use-largepages off --test", ["node", "--use-largepages", "off", "--test"]],
    ["node --use_largepages off --test", ["node", "--use_largepages", "off", "--test"]],
    ["node --test --use-largepages off", ["node", "--test", "--use-largepages", "off"]],
  ])("R9-4 recognizes %s on the Node summary path without Vitest --reporter=json", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: PROTO_NOW, allowRemote: [], exec });
    expect(out.reason).toBeNull();
    expect(out.obligation.status).toBe("passed");
    expect(calls[0]!.args).not.toContain("--reporter=json");
  });

  it.each([
    ["missing --use-largepages value", ["node", "--use-largepages"]],
    ["script positional argument", ["node", "script.js", "--test"]],
  ])("fails closed on %s off the Node summary path", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: PROTO_NOW, allowRemote: [], exec });
    expect(out.reason).toBeNull();
    expect(calls[0]!.args).toContain("--reporter=json");
  });
});

describe("Codex round-9 findings: R9-5 retired facts excluded from sources sync count", () => {
  let base: string;
  let repo: string;
  const savedHome = process.env.FLAREPLAN_HOME;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-cr9-sync-")));
    process.env.FLAREPLAN_HOME = join(base, "home");
    repo = join(base, "repo");
    await cp(fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url)), repo, { recursive: true });
    await mkdir(join(base, "home"), { recursive: true });
  });

  afterEach(async () => {
    process.env.FLAREPLAN_HOME = savedHome;
    await rm(base, { recursive: true, force: true });
  });

  it("omits retired facts from syncFacts results and sources sync summary count", async () => {
    const ledger = await openLedger(await resolveStateRoot({ repo }));
    const staleQuote = "values must be read and written in a single transaction";
    const activeQuote = "can take up to 60 seconds";
    const pages = {
      [KV_URL]: doc("raw/consistency-semantics--kv-how.md"),
      [WRITE_URL]: doc("raw/consistency-semantics--kv-write.md"),
    };
    const retiredCandidate = await addFact(
      ledger,
      fixtureFetcher(pages),
      { url: KV_URL, key: "kv-atomic-guidance", quote: staleQuote, claim: "No atomic KV." },
      T0,
    );
    // Make it stale then retire it.
    await syncFacts(ledger, fixtureFetcher({ [KV_URL]: "# KV\nNothing here.\n", [WRITE_URL]: pages[WRITE_URL] }), T1);
    await retireFact(ledger, retiredCandidate.id, "withdrawn upstream", T1);

    let fetches = 0;
    const countingFetcher = async (url: URL) => {
      fetches++;
      return fixtureFetcher({ [KV_URL]: pages[KV_URL], [WRITE_URL]: pages[WRITE_URL] })(url);
    };

    // Only a retired fact exists: syncFacts returns [] with 0 fetches and sources sync reports synced 0 facts.
    expect(await syncFacts(ledger, countingFetcher, T2)).toEqual([]);
    expect(fetches).toBe(0);

    let out0 = "";
    const exit0 = await COMMANDS.sources!(["sync", "--json"], {
      cwd: repo,
      now: T2,
      exec: async () => {
        throw new Error("no exec");
      },
      fetcher: countingFetcher,
      stdout: (s) => (out0 += s),
    });
    expect(exit0).toBe(0);
    const env0 = EnvelopeSchema.parse(JSON.parse(out0));
    expect(env0.results).toEqual([]);
    expect(env0.summary).toBe("synced 0 facts: current 0, stale 0, conflict 0, unavailable 0; needs_review 0; changed 0");

    // Add 1 active fact: sources sync fetches once and counts only that 1 active fact.
    const active = await addFact(
      ledger,
      fixtureFetcher(pages),
      { url: WRITE_URL, key: "kv-eventual-60s", quote: activeQuote, claim: "KV takes 60s." },
      T2,
    );
    fetches = 0;
    let out1 = "";
    const exit1 = await COMMANDS.sources!(["sync", "--json"], {
      cwd: repo,
      now: T2,
      exec: async () => {
        throw new Error("no exec");
      },
      fetcher: countingFetcher,
      stdout: (s) => (out1 += s),
    });
    expect(exit1).toBe(0);
    expect(fetches).toBe(1);
    const env1 = EnvelopeSchema.parse(JSON.parse(out1));
    expect(env1.results).toEqual([expect.objectContaining({ id: active.id, freshness: "current" })]);
    expect(env1.summary).toBe("synced 1 facts: current 1, stale 0, conflict 0, unavailable 0; needs_review 0; changed 0");
  });
});
