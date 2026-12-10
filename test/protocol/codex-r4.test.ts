import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as scheduleUnlink } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { facts as factsCmd } from "../../src/commands/facts.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { createFileExclusive, readFileCapped, resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { SourceFact } from "../../src/core/schema/records.ts";
import { codeWatchDigest, entrypointLimitsWatch, inventoryLimitsWatch } from "../../src/protocol/code-watch.ts";
import { explainDecision } from "../../src/protocol/explain.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });
const T2 = "2026-12-07T10:00:00.000Z";
const FILE = ".flareplan/inputs/proposals/booking-path.json";
const CODE = "kv.read-then-write:src/booking.ts#claimSlot";

async function setupProposal(t: TempRepo) {
  await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
  const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
  p.decision.key = "booking-path";
  p.candidates[0].claims[0].evidence.push({ code: CODE });
  await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
  return p;
}

describe("Codex round-4 findings: watch scope, facts retire isolation and paths", () => {
  let base: string;
  let repo: string;
  let home: string;
  let prevHome: string | undefined;
  let root: StateRoot;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-cr4-proto-")));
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

  it("R4-6 omits external doc text from facts retire results[] and isolates it in untrusted[]", async () => {
    const quote = "UNTRUSTED_QUOTE_MARKER Limits reset every 60 seconds.";
    const section = "UNTRUSTED_SECTION_MARKER Limits";
    const context = "UNTRUSTED_CONTEXT_MARKER Limits reset every 60 seconds on Workers.";
    const claim = "UNTRUSTED_CLAIM_MARKER 60 seconds.";
    const ledger = await openLedger(root);
    const created = await ledger.write(
      "SourceFact",
      {
        id: "SF-retire-untrusted-0001",
        url: "https://developers.cloudflare.com/kv/UNTRUSTED_URL_MARKER",
        section,
        quote,
        context,
        claim,
        applies_to: "kv",
        fetched_at: T1,
        context_digest: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
        quote_digest: "sha256:0000000000000000000000000000000000000000000000000000000000000002",
        freshness: "stale",
        needs_review: true,
        suspicious_content: false,
        review: "unreviewed",
        origin: "added",
      } as Omit<SourceFact, "kind" | "schema_version" | "revision" | "parent_revision" | "updated_at" | "updated_by">,
      { expectRevision: null, actor: "flareplan", now: T1 },
    );
    expect(created.id).toBe("SF-retire-untrusted-0001");

    let out = "";
    const ctx: CommandContext = {
      cwd: repo,
      now: T2,
      exec: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }),
      fetcher: async () => ({ status: 200, finalUrl: "https://developers.cloudflare.com/kv/", contentType: "text/plain", body: "" }),
      stdout: (s) => { out += s; },
    };
    const prevTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    let exit: number;
    try {
      exit = await factsCmd(["retire", "SF-retire-untrusted-0001", "--reason", "removed upstream", "--json"], ctx);
    } finally {
      if (prevTty) Object.defineProperty(process.stdin, "isTTY", prevTty);
    }

    expect(exit).toBe(0);
    const env = JSON.parse(out);
    const serializedResults = JSON.stringify(env.results);
    expect(serializedResults).not.toContain("UNTRUSTED_QUOTE_MARKER");
    expect(serializedResults).not.toContain("UNTRUSTED_SECTION_MARKER");
    expect(serializedResults).not.toContain("UNTRUSTED_CONTEXT_MARKER");
    expect(serializedResults).not.toContain("UNTRUSTED_CLAIM_MARKER");
    expect(serializedResults).not.toContain("UNTRUSTED_URL_MARKER");
    expect(env.results[0]).toMatchObject({
      id: "SF-retire-untrusted-0001",
      freshness: "stale",
      needs_review: false,
      retired: { reason: "removed upstream" },
    });
    expect(env.results[0]).not.toHaveProperty("quote");
    expect(env.results[0]).not.toHaveProperty("section");
    expect(env.results[0]).not.toHaveProperty("context");
    expect(env.results[0]).not.toHaveProperty("claim");
    expect(env.untrusted).toEqual([
      { source: "SF-retire-untrusted-0001#section", provenance: "documented", text: section },
      { source: "SF-retire-untrusted-0001#quote", provenance: "documented", text: quote },
      { source: "SF-retire-untrusted-0001#context", provenance: "documented", text: context },
    ]);
  });

  it("R4-7 rejects hard links immediately on default readFileCapped and only retries with retryTransientHardLink", async () => {
    const file = join(repo, "source.ts");
    const alias = join(repo, "alias.ts");
    await writeFile(file, "export const ok = true;\n");
    await link(file, alias);

    const start = Date.now();
    await expect(readFileCapped(file, 1024)).rejects.toMatchObject({ code: "E_NOT_ALLOWED", info: { got: "hard_link" } });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(100);

    // Transient hard link: succeeds when opt-in retryTransientHardLink is set and sibling unlinks quickly.
    const unlinker = scheduleUnlink(20).then(() => unlink(alias).catch(() => {}));
    await expect(readFileCapped(file, 1024, { retryTransientHardLink: true })).resolves.toBe("export const ok = true;\n");
    await unlinker;

    // Persistent hard link still refuses even with retryTransientHardLink: true.
    await link(file, alias);
    await expect(readFileCapped(file, 1024, { retryTransientHardLink: true })).rejects.toMatchObject({ code: "E_NOT_ALLOWED", info: { got: "hard_link" } });
  });

  it("R4-8 removes temporary publish file when publish journal setup fails", async () => {
    const blockedJournalPath = join(repo, "not-a-dir");
    await writeFile(blockedJournalPath, "blocker\n");
    const target = join(repo, "flareplan.yaml");

    await expect(createFileExclusive(target, "project: test\n", 0o644, blockedJournalPath)).rejects.toThrow();
    const leftovers = (await readdir(repo)).filter((name) => name.startsWith(".flareplan.yaml.") && name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});

describe("Codex round-4 findings: environment-only main code watch", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("R4-4 marks code watches not_evaluated when only an environment defines main", async () => {
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify(
        {
          name: "env-only-main",
          kv_namespaces: [{ binding: "SLOTS_KV", id: "00000000000000000000000000000001" }],
          env: {
            staging: {
              main: "src/index.ts",
            },
          },
        },
        null,
        2,
      ),
    );
    const p = await setupProposal(t);
    p.not_selected[0].reconsider_when.push({ code_changed: "src/*.ts" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));
    const rev = await t.run(["review", FILE]);
    const id = (rev.env.results[0] as { decision: { id: string } }).decision.id;

    // Add an unimported file matching src/*.ts that walkSources skips because env.staging.main anchors the walk.
    await writeFile(join(t.repo, "src/extra.ts"), "export const extra = 1;\n");
    const m = await loadModel(t.root, { now: T2 });
    expect(entrypointLimitsWatch(m, "src/*.ts")).toBe(true);
    expect(inventoryLimitsWatch(m, "src/*.ts")).toBe(true);
    expect(codeWatchDigest(m, "src/*.ts")).toBeNull();

    const explained = explainDecision(m.decisions.find((d) => d.id === id)!, m);
    const watch = explained.reconsider_when.find((w) => "code_changed" in w.predicate && w.predicate.code_changed === "src/*.ts");
    expect(watch?.status).toBe("not_evaluated");
  });
});
