import { lstatSync } from "node:fs";
import { cp, link, mkdir, mkdtemp, readFile, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { check } from "../../src/commands/check.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { sha256Hex } from "../../src/core/canonical.ts";
import { loadModel } from "../../src/core/engine.ts";
import { openLedger } from "../../src/core/ledger.ts";
import { readFileCapped, resolveStateRoot } from "../../src/core/paths.ts";
import { attest } from "../../src/protocol/attest.ts";
import { initProject } from "../../src/protocol/init.ts";
import { checkAndWriteAdr, writeAdr } from "../../src/protocol/review.ts";
import { fakeRunner, NOW, sandbox, seedDecision, writeUserConfig, type Sandbox } from "./helpers-15b.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });
const FILE = ".flareplan/inputs/proposals/booking-path.json";

describe("Codex round-6 findings: init orphan publish recovery, check --changed untrusted, review --adr conflict", () => {
  let base: string;
  let repo: string;
  let home: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-cr6-proto-")));
    repo = join(base, "repo");
    home = join(base, "home");
    await cp(new URL("../../fixtures/workers/booking-kv", import.meta.url), repo, { recursive: true });
    await mkdir(home, { recursive: true });
    prevHome = process.env.FLAREPLAN_HOME;
    process.env.FLAREPLAN_HOME = home;
  });

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.FLAREPLAN_HOME;
    else process.env.FLAREPLAN_HOME = prevHome;
    await rm(base, { recursive: true, force: true });
  });

  it("R6-4 cleans a recorded dead-PID orphan publish link for flareplan.yaml before reading it in initProject", async () => {
    await rm(join(repo, ".flareplan"), { recursive: true, force: true });
    const root = await resolveStateRoot({ repo });
    expect(await initProject(root, { project: "demo" })).toEqual({ created: true, project: "demo" });

    const yamlPath = join(root.root, "flareplan.yaml");
    const orig = await readFile(yamlPath, "utf8");
    const orphanTmp = join(root.root, ".flareplan.yaml.99999999.deadbeef.tmp");
    await link(yamlPath, orphanTmp);
    expect(lstatSync(yamlPath).nlink).toBe(2);

    const journalDir = join(root.privateDir, "publish");
    await mkdir(journalDir, { recursive: true, mode: 0o700 });
    const st = lstatSync(yamlPath);
    const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
    await writeFile(
      join(journalDir, `${sha256Hex(yamlPath).slice(0, 16)}.json`),
      JSON.stringify({ path: yamlPath, tmp: orphanTmp, pid: 99999999, host: hostname(), ...(pidns ? { pidns } : {}), dev: st.dev, ino: st.ino }),
      { mode: 0o600 },
    );

    expect(await initProject(root, {})).toEqual({ created: false, project: "demo" });
    expect(lstatSync(yamlPath).nlink).toBe(1);
    expect(await readFileCapped(yamlPath, 256 * 1024)).toBe(orig);
  });

  it("R6-6 preserves configQueueUntrusted entries on check --changed when queues.consumer-dlq results are reused", async () => {
    const hostileEnv = "prod-raw-env";
    const hostileQueue = "jobs-raw-queue";
    await writeFile(
      join(repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "dlq-changed-untrusted",
        main: "src/index.ts",
        env: {
          [hostileEnv]: {
            main: "src/index.ts",
            queues: { consumers: [{ queue: hostileQueue }] },
          },
        },
      }),
    );
    await writeFile(join(repo, "src/index.ts"), "export default { async queue() {} };\n");

    const runCheck = async (args: string[]) => {
      let out = "";
      const ctx: CommandContext = {
        cwd: repo,
        now: "2026-12-08T12:00:00.000Z",
        exec: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }),
        fetcher: async () => ({ status: 200, finalUrl: "https://example.invalid", contentType: "text/plain", body: "" }),
        stdout: (s) => {
          out += s;
        },
      };
      await check(args, ctx);
      return JSON.parse(out) as {
        results: Array<{ rule: string }>;
        actions: Array<{ id: string; why: { template: string } }>;
        untrusted: Array<{ source: string; text: string }>;
      };
    };

    const first = await runCheck(["--json"]);
    expect(first.actions.some((a) => a.why.template === "consumer_without_dlq")).toBe(true);
    expect(first.untrusted.some((u) => u.text === hostileQueue)).toBe(true);
    expect(first.untrusted.some((u) => u.text === hostileEnv)).toBe(true);

    const second = await runCheck(["--changed", "--json"]);
    expect(second.results.some((r) => r.rule === "queues.consumer-dlq")).toBe(false);
    expect(second.actions.some((a) => a.why.template === "consumer_without_dlq")).toBe(true);
    expect(second.untrusted.some((u) => u.text === hostileEnv)).toBe(true);
    expect(second.untrusted.some((u) => u.text === hostileQueue)).toBe(true);
  });
});

describe("Codex round-6 findings: R6-5 attest Node alias flags", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it.each([
    ["--report-dir", ["node", "--test", "--report-dir", "reports"]],
    ["--inspect-port", ["node", "--test", "--inspect-port", "9230"]],
    ["--debug-port", ["node", "--test", "--debug-port", "9231"]],
  ])("R6-5 treats %s as a separate-argument value flag on the Node summary path", async (_label, argv) => {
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

describe("Codex round-6 findings: R6-7 strict revision check on review --adr", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("R6-7 fails with E_REVISION_CONFLICT when strictRevision is set and a newer revision superseded the loaded decision even if an ADR file already exists", async () => {
    const { newProposal } = await import("../../src/protocol/proposal.ts");
    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    p.candidates[0].claims[0].evidence.push({ code: "kv.read-then-write:src/booking.ts#claimSlot" });
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    await t.run(["review", FILE]);
    const m1 = await loadModel(t.root, { now: T1 });
    const d1 = m1.decisions[0]!;

    // Advance the decision revision concurrently while the original ADR file remains on disk.
    const { kind: _k, schema_version: _s, revision, parent_revision: _pr, updated_at: _u, updated_by: _ub, ...content } = d1;
    await (await openLedger(t.root)).write(
      "Decision",
      { ...content, title: "Updated Title", review: "reviewed" },
      { expectRevision: revision, actor: "human", now: "2026-12-08T10:00:00Z" },
    );

    // Without strictRevision (benign concurrent refresh/proposal path), existing ADR is returned.
    const nonStrict = await writeAdr(t.root, d1, m1, "keep", []);
    expect(nonStrict).toMatch(/^adr\/\d{8}-booking-path\.md$/);

    // With strictRevision (explicit `review --adr`), stale revision must fail closed with E_REVISION_CONFLICT
    // and suggest regenerating in the requested language without returning `wrote`.
    let err: unknown;
    try {
      await checkAndWriteAdr(t.root, m1, d1, "ja", { strictRevision: true });
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({
      code: "E_REVISION_CONFLICT",
      info: { fix: { do: { argv: ["flareplan", "review", "--adr", d1.id, "--lang", "ja"] } } },
    });
  });
});
