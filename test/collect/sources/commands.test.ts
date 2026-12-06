import { readFileSync } from "node:fs";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureFetcher } from "../../../src/collect/sources/fetcher.ts";
import { COMMANDS } from "../../../src/commands/index.ts";
import { type Envelope, Envelope as EnvelopeSchema } from "../../../src/core/schema/actions.ts";
import type { SourceFact } from "../../../src/core/schema/records.ts";

const fixture = (rel: string) => fileURLToPath(new URL(`../../../fixtures/${rel}`, import.meta.url));
const doc = (rel: string) => readFileSync(fixture(`docs/${rel}`), "utf8");
const KV_URL = "https://developers.cloudflare.com/kv/concepts/how-kv-works/";
const PAGES = {
  [KV_URL]: doc("raw/consistency-semantics--kv-how.md"),
  "https://developers.cloudflare.com/kv/api/write-key-value-pairs/": doc("raw/consistency-semantics--kv-write.md"),
  "https://developers.cloudflare.com/d1/best-practices/query-d1/": doc("raw/consistency-semantics--d1-query.md"),
};

let base: string;
let repo: string;
let pages: Record<string, string>;
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-sources-cmd-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  repo = join(base, "repo");
  await cp(fixture("workers/booking-kv"), repo, { recursive: true });
  pages = { ...PAGES };
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

async function run(argv: string[], now = "2026-12-06T12:00:00.000Z"): Promise<{ exit: number; env: Envelope }> {
  const [name, ...rest] = argv;
  let out = "";
  const exit = await COMMANDS[name!]!([...rest, "--json"], {
    cwd: repo,
    now,
    exec: async () => {
      throw new Error("sources and facts never run a process");
    },
    fetcher: (url) => fixtureFetcher(pages)(url),
    stdout: (s) => (out += s),
  });
  return { exit, env: EnvelopeSchema.parse(JSON.parse(out)) };
}

const add = (url: string, key: string, quote: string) => run(["sources", "add", url, "--key", key, "--quote", quote, "--claim", "A claim."]);

describe("sources sync after a decision (dev case 10, steps 1-3)", () => {
  it("marks the cited fact whose quote left the page stale and leaves the others untouched", async () => {
    // The review outcome belongs to other tasks' rules; only the recorded decision matters here.
    expect([0, 1, 4]).toContain((await run(["review", ".flareplan/inputs/proposals/booking-write-path.json"])).exit);
    pages[KV_URL] = doc("kv-how.quote-removed.md");
    const { exit, env } = await run(["sources", "sync"], "2026-12-06T12:02:00.000Z");
    expect(exit).toBe(0);
    expect(env.results).toEqual([
      { id: "SF-d1-conditional-update", freshness: "current", needs_review: false, changed: false },
      { id: "SF-kv-last-write-wins", freshness: "current", needs_review: false, changed: false },
      { id: "SF-kv-no-atomic", freshness: "stale", needs_review: false, changed: true },
    ]);
    expect(env.summary).toBe("synced 3 facts: current 2, stale 1, conflict 0, unavailable 0; needs_review 0; changed 1");
    const listed = (await run(["facts", "show", "SF-kv-no-atomic"])).env.results[0] as SourceFact;
    expect(listed).toMatchObject({ freshness: "stale", origin: "seed", context: "", fetched_at: "2026-12-06T12:02:00.000Z" });
  });
});

describe("sources add", () => {
  it("returns the new fact", async () => {
    const { exit, env } = await add(KV_URL, "kv-atomic-guidance", "KV is not ideal for applications where you need support for atomic operations");
    expect(exit).toBe(0);
    expect(env.state).toBe("complete");
    expect(env.results).toEqual([expect.objectContaining({ kind: "SourceFact", origin: "added", freshness: "current", section: "Consistency" })]);
  });

  it("names each peer the new fact disagrees with, also one whose quote has already left its page", async () => {
    const skill = "https://raw.githubusercontent.com/cloudflare/skills/000000000000000000000000000000000000a001/skills/cloudflare/SKILL.md";
    const limits = "https://developers.cloudflare.com/workers/platform/limits/";
    pages[skill] = "# Cloudflare\n\n- Workers Free plan: 10,000 requests per day\n";
    pages[limits] = doc("raw/pricing-limits--workers-limits.md");
    const old = (await add(skill, "workers-free-daily-requests", "Workers Free plan: 10,000 requests per day")).env.results[0] as SourceFact;
    pages[skill] = "# Cloudflare\n\nNo limits here.\n";
    expect((await run(["sources", "sync"])).env.results).toEqual([expect.objectContaining({ id: old.id, freshness: "stale" })]);
    const { env } = await add(limits, "workers-free-daily-requests", "Accounts on the Workers Free plan have a daily request limit of 100,000 requests");
    const fact = env.results[0] as SourceFact;
    expect(fact.freshness).toBe("conflict");
    expect(env.results).toEqual([fact, expect.objectContaining({ id: old.id, freshness: "stale" })]);
    expect(env.summary).toBe(`${fact.id}: conflict, in conflict with ${old.id} (stale)`);
  });

  it("refuses a quote that is not on the page: nearest sentences only in untrusted[], a retry action that holds none", async () => {
    const { exit, env } = await add(KV_URL, "kv-cas", "KV supports atomic compare-and-set writes.");
    expect(exit).toBe(2);
    expect(env.state).toBe("needs_input");
    expect(env.errors).toEqual([expect.objectContaining({ code: "E_QUOTE_NOT_FOUND", fix: expect.objectContaining({ kind: "retry_with_quote" }) })]);
    expect(env.untrusted).toHaveLength(3);
    expect(env.untrusted[0]).toMatchObject({ source: `${KV_URL}#Consistency`, provenance: "documented" });
    const tool = JSON.stringify([env.actions, env.errors, env.summary]);
    for (const u of env.untrusted) expect(tool).not.toContain(u.text);
  });

  it("names missing flags, stray flags and unknown subcommands", async () => {
    const missing = await run(["sources", "add", KV_URL, "--key", "x"]);
    expect(missing.exit).toBe(2);
    expect(missing.env.errors.map((e) => e.path)).toEqual(expect.arrayContaining(["/quote", "/claim"]));
    expect((await run(["sources", "add", KV_URL, "--grep", "x"])).env.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "--grep" });
    expect((await run(["sources", "ad"])).env.errors[0]).toMatchObject({ code: "E_VALIDATION", did_you_mean: ["add"] });
  });

  it("denies a URL off the allowlist with a reason code", async () => {
    const { exit, env } = await add("https://evil.example/kv/", "kv", "x");
    expect(exit).toBe(2);
    expect(env.errors[0]).toMatchObject({ code: "E_FETCH_DENIED", got: "host_not_allowed" });
  });
});

describe("sources show", () => {
  it("puts page lines in untrusted[], cleaned and capped at 300 characters", async () => {
    const url = "https://developers.cloudflare.com/x/";
    pages[url] = `# Limits\n\nThe limit is ten. A ‮limit​ with\u0007 noise. Long ${"long ".repeat(100)}limit.\n`;
    const { exit, env } = await run(["sources", "show", url, "--grep", "limit"]);
    expect(exit).toBe(0);
    expect(env.results).toEqual([{ url, matches: 4, suspicious_content: false }]);
    expect(env.untrusted.map((u) => u.text)).toEqual(["Limits", "The limit is ten.", "A limit with noise.", expect.stringMatching(/^Long long long/)]);
    for (const u of env.untrusted) expect(u.text).not.toMatch(/[\u0000-\u001f​‮]/);
    expect(Math.max(...env.untrusted.map((u) => u.text.length))).toBe(300);
    expect((await run(["sources", "show", url])).env.untrusted.map((u) => u.text)).toEqual(["Limits"]);
  });
});

describe("facts", () => {
  it("lists seed and added facts, shows one, and searches", async () => {
    await add(KV_URL, "kv-atomic-guidance", "KV is not ideal for applications where you need support for atomic operations");
    const list = (await run(["facts", "list"])).env;
    expect(list.results).toHaveLength(243);
    expect(list.summary).toBe("243 facts (seed 242, added 1): current 243, stale 0, conflict 0, unavailable 0; needs_review 0; suspicious 0");
    expect((await run(["facts", "show", "SF-kv-no-atomic"])).env.results).toEqual([expect.objectContaining({ id: "SF-kv-no-atomic", origin: "seed" })]);
    const hits = (await run(["facts", "search", "atomic", "kv"])).env.results as SourceFact[];
    expect(hits.map((f) => f.id)).toEqual(expect.arrayContaining(["SF-kv-no-atomic", expect.stringMatching(/^SF-kv-atomic-guidance-/)]));
    expect(hits.every((f) => /atomic/i.test(JSON.stringify(f)))).toBe(true);
  });

  it("an unknown or malformed fact ID is an error with suggestions", async () => {
    expect((await run(["facts", "show", "SF-kv-no-atomik"])).env.errors[0]).toMatchObject({ code: "E_UNKNOWN_FACT", did_you_mean: ["SF-kv-no-atomic"] });
    expect((await run(["facts", "show", "../x"])).env.errors[0]).toMatchObject({ code: "E_BAD_ID" });
    expect((await run(["facts"])).exit).toBe(2);
  });
});
