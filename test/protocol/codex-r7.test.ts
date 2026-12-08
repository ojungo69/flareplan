import { lstatSync } from "node:fs";
import { chmod, cp, link, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { evaluatePredicate } from "../../src/changes/predicates.ts";
import { paginate } from "../../src/collect/account/paginate.ts";
import type { Transport } from "../../src/collect/account/transport.ts";
import { check } from "../../src/commands/check.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { next } from "../../src/commands/next.ts";
import { report } from "../../src/commands/report.ts";
import { review } from "../../src/commands/review.ts";
import { digest, digestText, sha256Hex } from "../../src/core/canonical.ts";
import { cleanOrphanPublishLink, resolveStateRoot } from "../../src/core/paths.ts";
import type { DecisionDeps } from "../../src/core/schema/records.ts";
import { initProject } from "../../src/protocol/init.ts";
import { newProposal } from "../../src/protocol/proposal.ts";
import { model as detModel } from "../rules/deterministic-model.ts";
import { T1, tempRepo, type TempRepo } from "./proposal-path-fixture.ts";

vi.setConfig({ testTimeout: 30_000 });
const FILE = ".flareplan/inputs/proposals/booking-path.json";
const d = (s: string) => digestText(s);
const deps = (over: Partial<DecisionDeps> = {}): DecisionDeps => ({ requirements: {}, facts: {}, code: {}, snapshot: null, rules: {}, ...over });

describe("Codex round-7 findings: paginate, watches, publish safePath/unlink and DLQ untrusted", () => {
  let base: string;
  let repo: string;
  let home: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "fp-cr7-proto-")));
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

  it("R7-1 rejects any page (including the final page and deferred per_page) returning more items than per_page", async () => {
    const oversizedFinal: Transport = {
      kind: "cf",
      version: async () => "1.0.0",
      whoami: async () => ({ authenticated: true, principal: "p", accounts: [{ id: "a", name: "n" }] }),
      async page(_op, opts) {
        if (opts.page === 1) {
          return { kind: "ok", items: [{ id: "1", title: "k1" }, { id: "2", title: "k2" }], info: { page: 1, per_page: 2, total_pages: 2 } };
        }
        return { kind: "ok", items: [{ id: "3", title: "k3" }, { id: "4", title: "k4" }, { id: "5", title: "k5" }], info: { page: 2 } };
      },
    };
    expect((await paginate(oversizedFinal, "kv.namespaces.list", { accountId: "a" })).coverage).toMatchObject({
      status: "partial",
      reason: "listing_changed",
    });

    const oversizedDeferred: Transport = {
      ...oversizedFinal,
      async page(_op, opts) {
        if (opts.page === 1) {
          return { kind: "ok", items: [{ id: "1", title: "k1" }, { id: "2", title: "k2" }, { id: "3", title: "k3" }], info: { page: 1, total_pages: 2 } };
        }
        return { kind: "ok", items: [{ id: "4", title: "k4" }, { id: "5", title: "k5" }], info: { page: 2, per_page: 2, total_pages: 2 } };
      },
    };
    expect((await paginate(oversizedDeferred, "kv.namespaces.list", { accountId: "a" })).coverage).toMatchObject({
      status: "partial",
      reason: "listing_changed",
    });

    const valid: Transport = {
      ...oversizedFinal,
      async page(_op, opts) {
        if (opts.page === 1) {
          return { kind: "ok", items: [{ id: "1", title: "k1" }, { id: "2", title: "k2" }], info: { page: 1, per_page: 2, total_pages: 2 } };
        }
        return { kind: "ok", items: [{ id: "3", title: "k3" }, { id: "4", title: "k4" }], info: { page: 2 } };
      },
    };
    expect((await paginate(valid, "kv.namespaces.list", { accountId: "a" })).coverage).toMatchObject({
      status: "complete",
      reason: null,
    });
  });

  it("R7-5 keeps exact-path code_changed evaluations working for individually verified files outside walkSources", () => {
    const path = ".tests/booking.test.ts";
    const baseModel = detModel();
    const m = {
      ...baseModel,
      config: baseModel.config ? { ...baseModel.config, main: null } : null,
      code: { ...baseModel.code, files: [], scope: { examined: [], not_examined: [] } },
    };
    const prev: DecisionDeps = deps({ code: { [path]: d("same") }, code_globs: { [path]: null } });
    const same: DecisionDeps = deps({ code: { [path]: d("same") } });
    const changed: DecisionDeps = deps({ code: { [path]: d("edited") } });
    const missing: DecisionDeps = deps({ code: {} });
    const noGlobPrev: DecisionDeps = deps({ code: { [path]: d("same") } });
    const withEmptyDigestPrev: DecisionDeps = deps({ code: { [path]: d("same") }, code_globs: { [path]: digest({}) } });

    expect(evaluatePredicate({ code_changed: path }, prev, same, m)).toBe("not_fired");
    expect(evaluatePredicate({ code_changed: path }, noGlobPrev, same, m)).toBe("not_fired");
    expect(evaluatePredicate({ code_changed: path }, withEmptyDigestPrev, same, m)).toBe("not_fired");
    expect(evaluatePredicate({ code_changed: path }, prev, changed, m)).toBe("fired");
    expect(evaluatePredicate({ code_changed: path }, prev, missing, m, new Set([path]))).toBe("fired");
    expect(evaluatePredicate({ code_changed: path }, prev, missing, m, new Set())).toBe("not_evaluated");
  });

  it("R7-6 refuses symlinked publish directories via safePath in initProject", async () => {
    await rm(join(repo, ".flareplan"), { recursive: true, force: true });
    const root = await resolveStateRoot({ repo });
    const outside = join(base, "outside");
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(root.privateDir, "publish"));

    await expect(initProject(root, { project: "demo" })).rejects.toMatchObject({ code: "E_SYMLINK" });
    expect(await readdir(outside)).toEqual([]);
  });

  it("R7-7 preserves publish journal entries when unlink fails with non-ENOENT and cleans them once unlink succeeds", async () => {
    const workDir = join(base, "locked-dir");
    const journalDir = join(base, "journal");
    await mkdir(workDir, { recursive: true });
    await mkdir(journalDir, { recursive: true });
    const target = join(workDir, "target.yaml");
    const tmp = join(workDir, ".target.yaml.99999999.deadbeef.tmp");
    await writeFile(target, "project: demo\n");
    await link(target, tmp);
    const st = lstatSync(target);
    const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
    const journalFile = `${sha256Hex(target).slice(0, 16)}.json`;
    const journalPath = join(journalDir, journalFile);
    await writeFile(
      journalPath,
      JSON.stringify({ path: target, tmp, pid: 99999999, host: hostname(), ...(pidns ? { pidns } : {}), dev: st.dev, ino: st.ino }),
    );

    try {
      await chmod(workDir, 0o555);
      await cleanOrphanPublishLink(target, journalDir);
      expect(await readdir(journalDir)).toEqual([journalFile]);
      expect(lstatSync(target).nlink).toBe(2);

      await chmod(workDir, 0o755);
      await cleanOrphanPublishLink(target, journalDir);
      expect(await readdir(journalDir)).toEqual([]);
      expect(lstatSync(target).nlink).toBe(1);
    } finally {
      await chmod(workDir, 0o755).catch(() => {});
    }
  });
});

describe("Codex round-7 findings: proposal symlinked publish & DLQ untrusted mapping across commands", () => {
  let t: TempRepo;
  beforeEach(async () => {
    t = await tempRepo();
  });
  afterEach(() => t.done());

  it("R7-6 refuses symlinked publish directories via safePath in newProposal", async () => {
    const outside = await mkdtemp(join(tmpdir(), "fp-cr7-outside-"));
    try {
      await rm(join(t.root.privateDir, "publish"), { recursive: true, force: true });
      await symlink(outside, join(t.root.privateDir, "publish"));
      await expect(newProposal(t.root, "REQ-no-double-booking", "symlink-pub", T1)).rejects.toMatchObject({ code: "E_SYMLINK" });
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("R7-8 exposes Wrangler env/queue/wrangler_path mappings in untrusted[] across check, next, review and report", async () => {
    const envName = "staging-env";
    const queueName = "jobs-q";
    await writeFile(
      join(t.repo, "wrangler.jsonc"),
      JSON.stringify({
        name: "dlq-multi-env",
        main: "src/index.ts",
        env: {
          [envName]: {
            main: "src/index.ts",
            queues: { consumers: [{ queue: queueName }] },
          },
        },
      }),
    );
    await writeFile(join(t.repo, "src/index.ts"), "export default { async queue() {} };\n");

    await newProposal(t.root, "REQ-no-double-booking", "booking-path", T1);
    const p = JSON.parse(await readFile(join(t.repo, ".flareplan/inputs/proposals/booking-write-path.json"), "utf8"));
    p.decision.key = "booking-path";
    await writeFile(join(t.repo, FILE), JSON.stringify(p, null, 2));

    const runCli = async (fn: (argv: string[], ctx: CommandContext) => Promise<number>, args: string[]) => {
      let out = "";
      const ctx: CommandContext = {
        cwd: t.repo,
        now: T1,
        exec: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }),
        fetcher: async () => ({ status: 200, finalUrl: "https://example.invalid", contentType: "text/plain", body: "" }),
        stdout: (s) => {
          out += s;
        },
      };
      await fn(args, ctx);
      return JSON.parse(out) as {
        actions: Array<{ id: string; why: { template: string } }>;
        untrusted: Array<{ source: string; provenance: string; text: string }>;
      };
    };

    const assertDlqUntrusted = (env: { actions: Array<{ why: { template: string } }>; untrusted: Array<{ source: string; text: string }> }, requireAction: boolean) => {
      if (requireAction) {
        expect(env.actions.some((a) => a.why.template === "consumer_without_dlq")).toBe(true);
      }
      expect(env.untrusted).toContainEqual(
        expect.objectContaining({ source: "config wrangler.jsonc#environments[1].queues.consumers[0].env", text: envName }),
      );
      expect(env.untrusted).toContainEqual(
        expect.objectContaining({ source: "config wrangler.jsonc#environments[1].queues.consumers[0].queue", text: queueName }),
      );
      expect(env.untrusted).toContainEqual(
        expect.objectContaining({
          source: "config wrangler.jsonc#environments[1].queues.consumers[0].wrangler_path",
          text: `env[${JSON.stringify(envName)}].queues.consumers[0]`,
        }),
      );
      for (const a of env.actions) {
        const s = JSON.stringify(a);
        expect(s).not.toContain(envName);
        expect(s).not.toContain(queueName);
      }
    };

    assertDlqUntrusted(await runCli(review, [FILE, "--json"]), true);
    assertDlqUntrusted(await runCli(check, ["--json"]), true);
    assertDlqUntrusted(await runCli(next, ["--json"]), true);
    assertDlqUntrusted(await runCli(report, ["--format", "json", "--json"]), false);
  });
});
