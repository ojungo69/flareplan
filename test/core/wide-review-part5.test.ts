import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accountDigest } from "../../src/collect/account/inventory.ts";
import { saveAccountSnapshot } from "../../src/collect/account/store.ts";
import { actionsOf, makeAction } from "../../src/core/actions.ts";
import { digestText } from "../../src/core/canonical.ts";
import { acquireLock } from "../../src/core/lock.ts";
import { stringifyRedactedJson } from "../../src/core/output.ts";
import { createFileExclusive, isSecretsFile, readFileCapped, resolveStateRoot } from "../../src/core/paths.ts";
import { redactOutput } from "../../src/core/redact.ts";
import { Decision, type CheckResult } from "../../src/core/schema/records.ts";
import { nextActions, templatesFor } from "../../src/protocol/next.ts";
import { decisionSubjects, renderMadr } from "../../src/report/madr.ts";
import { withProof } from "../../src/rules/heuristic-support.ts";
import { d1CheckThenAct } from "../../src/rules/d1-check-then-act.ts";
import { MUTATIONS } from "../../scripts/mutation.ts";
import { BOOKING_KV, PROPOSAL, sandbox as cliSandbox, type Sandbox } from "../cli/helpers.ts";
import { account as detAccount, model as detModel } from "../rules/deterministic-model.ts";
import { heuristicModel } from "../rules/heuristic-model.ts";

vi.setConfig({ testTimeout: 30_000 });

const RUN_PY = fileURLToPath(new URL("../../evals/bc/run.py", import.meta.url));
const decisionFixture = JSON.parse(readFileSync(fileURLToPath(new URL("../../fixtures/schema/Decision.json", import.meta.url)), "utf8"));

describe("wide-review Commit 5: core, commands, reports and scripts", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "fp-part5-"));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("CB-4 & OCR-29 keeps distinct obligation_missing templates and preserves highest severity/fail across sameWork merges", () => {
    const m = heuristicModel("d1-race-linked");
    const subA = "d1.check-then-act:src/a.ts#reserveA";
    const subB = "d1.check-then-act:src/b.ts#reserveB";
    const rA = withProof(d1CheckThenAct, m, {
      kind: "concurrent-claims", subject: subA, status: "unknown", severity: "high",
      message: "a", evidence: [], scope: { examined: [], not_examined: [] },
    });
    const rB = withProof(d1CheckThenAct, m, {
      kind: "concurrent-claims", subject: subB, status: "unknown", severity: "high",
      message: "b", evidence: [], scope: { examined: [], not_examined: [] },
    });
    const merged = actionsOf([rA, rB]);
    expect(merged).toHaveLength(2);
    const templates = templatesFor(m, [rA, rB], merged, ["next"]);
    expect(templates.map((t) => t.subject).sort()).toEqual([subA, subB]);

    // OCR-29: when two distinct IDs genuinely share sameWork, nextActions must rank by the worst severity/fail.
    const lowAct = makeAction("ruleA:subj1", { kind: "ask_user", actor: "agent", template: "shared_q", argv: ["check"], doneWhen: "done" });
    const critAct = makeAction("ruleB:subj2", { kind: "ask_user", actor: "agent", template: "shared_q", argv: ["check"], doneWhen: "done" });
    const otherHigh = makeAction("ruleC:subj3", { kind: "ask_user", actor: "agent", template: "other_q", argv: ["inspect"], doneWhen: "done" });
    const mkRes = (rule: string, status: CheckResult["status"], severity: CheckResult["severity"], action: typeof lowAct): CheckResult => ({
      rule, rule_version: 1, rule_kind: "deterministic", subject: "s", status, freshness: "current", provenance: "observed",
      severity, message: "m", evidence: [], scope: { examined: [], not_examined: [] }, actions: [action], inputs_digest: digestText(rule), reused: false,
    });
    const results = [
      mkRes("r1", "unknown", "low", lowAct),
      mkRes("r2", "fail", "high", otherHigh),
      mkRes("r3", "fail", "critical", critAct),
    ];
    const { agent } = nextActions(detModel({ requirements: [], decisions: [] }), results);
    // The merged shared_q action inherits r3's critical fail and must outrank r2's high fail!
    expect(agent[0]!.why.template).toBe("shared_q");
  });

  it("OCR-26 & OCR-40 includes recorded deps.code in decisionSubjects and redacts tokens in MADR fact URLs", () => {
    const d = Decision.parse(decisionFixture);
    const withWatchedDep = { ...d, deps: { ...d.deps, code: { ...d.deps.code, "src/watched.ts": digestText("w") } } };
    const subjects = decisionSubjects(withWatchedDep, []);
    expect(subjects.has("src/watched.ts")).toBe(true);

    const token = "cfat_" + "A".repeat(40) + "01234567";
    const m = detModel({ decisions: [withWatchedDep] });
    const factId = Object.keys(d.deps.facts)[0]!;
    const orig = m.facts.get(factId)!;
    const facts = new Map(m.facts);
    facts.set(factId, { ...orig, url: `https://developers.cloudflare.com/kv/${token}` });
    const mdOut = renderMadr(withWatchedDep, { ...m, facts }, "en", []);
    expect(mdOut).not.toContain(token);
    expect(mdOut).not.toContain(`<https://developers.cloudflare.com/kv/`);
  });

  it("OCR-42 redacts zero-width-split secrets in JSON values and keys while keeping benign multiline strings", () => {
    const token = "cfat_" + "aB".repeat(20) + "1234abcd";
    const splitToken = token.slice(0, 10) + "\u200b" + token.slice(10);
    const canary = "FLAREPLAN_CANARY_999";
    const splitCanary = "FLAREPLAN_\u200bCANARY_999";
    const redact = (s: string) => redactOutput(s, { accountIds: [], canaries: [canary] });
    const out = stringifyRedactedJson({ [splitCanary]: splitToken, multiline: "line1\nline2" }, redact);
    expect(out).not.toContain("aBaBaBaB");
    expect(out).not.toContain("CANARY_999");
    expect(out).toContain("<redacted>");
    expect(JSON.parse(out).multiline).toBe("line1\nline2");
  });

  it("OCR-43 & CR-43 treats Windows paths, .env-backup and .envrc as secrets files", () => {
    for (const p of ["tests\\.env", "C:\\repo\\.dev.vars", "sub\\.dev.vars.local", ".env-backup", ".envrc", "dir/.envrc"]) {
      expect(isSecretsFile(p), p).toBe(true);
    }
    expect(isSecretsFile("src/env.ts")).toBe(false);
  });

  it("OCR-28 & CR-42 retries transient nlink=2 reads during exclusive publication while still rejecting persistent hard links", async () => {
    const target = join(dir, "published.json");
    const sibling = join(dir, ".published.json.99999999.deadbeef.tmp");
    await writeFile(target, '{"ok":true}\n');
    await link(target, sibling);
    // Transient nlink=2: sibling unlinked 20ms later -> readFileCapped must succeed!
    const timer = setTimeout(() => { void unlink(sibling).catch(() => {}); }, 20);
    try {
      expect(await readFileCapped(target, 1024, { retryTransientHardLink: true })).toBe('{"ok":true}\n');
    } finally {
      clearTimeout(timer);
    }

    // Persistent hard link -> readFileCapped must STILL refuse with E_NOT_ALLOWED (hard_link)!
    const hardlink = join(dir, "alias.json");
    await link(target, hardlink);
    await expect(readFileCapped(target, 1024)).rejects.toMatchObject({ code: "E_NOT_ALLOWED", info: { got: "hard_link" } });
    await unlink(hardlink);

    // Dead-PID orphan temp link recovered when backed by a private publish journal record; unrecorded links are left alone.
    await link(target, sibling);
    expect(await createFileExclusive(target, '{"new":true}\n')).toBe(false);
    await expect(readFileCapped(target, 1024)).rejects.toMatchObject({ code: "E_NOT_ALLOWED", info: { got: "hard_link" } });
    const { lstatSync } = await import("node:fs");
    const { readlink } = await import("node:fs/promises");
    const { hostname } = await import("node:os");
    const { sha256Hex } = await import("../../src/core/canonical.ts");
    const journalDir = join(dir, "publish-journal");
    await mkdir(journalDir, { recursive: true, mode: 0o700 });
    const st = lstatSync(target);
    const pidns = await readlink("/proc/self/ns/pid").catch(() => null);
    await writeFile(
      join(journalDir, `${sha256Hex(target).slice(0, 16)}.json`),
      JSON.stringify({ path: target, tmp: sibling, pid: 99999999, host: hostname(), ...(pidns ? { pidns } : {}), dev: st.dev, ino: st.ino }),
      { mode: 0o600 },
    );
    expect(await createFileExclusive(target, '{"new":true}\n', 0o644, journalDir)).toBe(false);
    expect(await readFileCapped(target, 1024)).toBe('{"ok":true}\n');
  });

  it("CR-38 refuses automatic PID takeover when a lock belongs to a different host or PID namespace", async () => {
    const lockPath = join(dir, "shared.lock");
    await writeFile(lockPath, JSON.stringify({ pid: 99999999, host: "other-host.invalid", at: "2020-01-01T00:00:00.000Z", nonce: "n1" }));
    await expect(acquireLock(lockPath, 50, "shared.lock")).rejects.toMatchObject({ code: "E_LOCKED" });

    // Different PID namespace on the same host must also refuse takeover.
    const { hostname } = await import("node:os");
    await writeFile(lockPath, JSON.stringify({ pid: 99999999, host: hostname(), pidns: "pid:[9999999999]", at: "2020-01-01T00:00:00.000Z", nonce: "n2" }));
    await expect(acquireLock(lockPath, 50, "shared.lock")).rejects.toMatchObject({ code: "E_LOCKED" });
  });

  it("CR-41 redacts 37-45 char legacy Cloudflare Global API keys while preserving bare 40-char git SHAs", () => {
    const k37 = "a".repeat(37);
    const k38 = "b".repeat(38);
    const k40 = "c".repeat(40);
    const k45 = "d".repeat(45);
    const r = (s: string) => redactOutput(s, { accountIds: [] });
    expect(r(`key=${k37}`)).toBe("key=<redacted>");
    expect(r(`X-Auth-Key: ${k38}`)).toBe("X-Auth-Key: <redacted>");
    expect(r(`X-Auth-Key: ${k40}`)).toBe("X-Auth-Key: <redacted>");
    expect(r(`CLOUDFLARE_API_KEY=${k40}`)).toBe("CLOUDFLARE_API_KEY=<redacted>");
    expect(r(`key=${k45}`)).toBe("key=<redacted>");
    // Bare 40-char git SHA without key header context is preserved.
    expect(r(`commit ${k40}`)).toBe(`commit ${k40}`);
  });

  it("OCR-5 mutates both firing paths of fact_changed in scripts/mutation.ts", () => {
    const mut = MUTATIONS.find((m) => m.id === "fact-changed-never-fires");
    expect(mut).toBeDefined();
    expect(mut!.find).toContain('return f ? "not_fired" : s;');
    expect(mut!.replace).not.toContain(": s");
  });

  it("CL-3 shares per-stage checkout hashing via shared_conditions in evals/bc/run.py", async () => {
    const frozen = join(dir, "frozen");
    const heldout = join(dir, "heldout");
    await mkdir(join(frozen, "src"), { recursive: true });
    await writeFile(join(frozen, "src/cli.ts"), "export {};\n");
    const code = `import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("bc_run", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
f, h = m.Path(sys.argv[2]), m.Path(sys.argv[3])
sh = m.shared_conditions(f)
a = m.conditions(f, h, "p1", "C", "prompt")
b = m.conditions(f, h, "p1", "C", "prompt", shared=sh)
print(json.dumps({"equal": a == b, "has_worktree": sh.get("worktree") is not None}))`;
    const res = spawnSync("python3", ["-I", "-B", "-c", code, RUN_PY, frozen, heldout], { encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ equal: true, has_worktree: true });
  });
});

describe("wide-review Commit 5: CLI checks (CB-5, OCR-7, OCR-39)", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await cliSandbox(BOOKING_KV);
  });
  afterEach(() => sb.cleanup());

  it("CB-5 omits external doc quotes and headings from report --format html --json content while keeping them in untrusted[] and standalone HTML", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    const jsonRun = await sb.run(["report", "--format", "html", "--json"]);
    const content = (jsonRun.env!.results[0] as { report: { content: string } }).report.content;
    expect(jsonRun.env!.untrusted.length).toBeGreaterThan(0);
    for (const u of jsonRun.env!.untrusted) {
      if (u.text.length >= 20) expect(content).not.toContain(u.text.slice(0, 40));
    }
    const standalone = await sb.run(["report", "--format", "html"]);
    expect(jsonRun.env!.untrusted.some((u) => standalone.out.includes(u.text.slice(0, 30)))).toBe(true);
  });

  it("OCR-39 stops model evaluation on missing_event in both check and report", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    // Truncate events.jsonl so the recorded decision has a missing_event ledger problem.
    await writeFile(join(sb.repo, ".flareplan/ledger/events.jsonl"), "");
    const chk = await sb.run(["check", "--json"]);
    expect(chk.exit).toBe(4);
    expect(chk.env!.summary).toContain("ledger unreadable, no rule ran");
    expect((chk.env!.results as CheckResult[]).some((r) => r.rule === "ledger.missing_event")).toBe(true);
    expect((chk.env!.results as CheckResult[]).some((r) => r.rule === "evidence.integrity")).toBe(false);

    const rep = await sb.run(["report", "--format", "json", "--json"]);
    const doc = (rep.env!.results[0] as { report: { content: { ledger_loaded: boolean; results: CheckResult[] } } }).report.content;
    expect(doc.ledger_loaded).toBe(false);
    expect(doc.results.some((r) => r.rule === "evidence.integrity")).toBe(false);
  });

  it("OCR-7 still compares non-account rules and preserves account-rule baselines when registry.json is unreadable", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    // Run baseline changes cleanly to populate rule-status.json.
    const first = await sb.run(["changes", "--json"]);
    expect(first.exit).toBeGreaterThanOrEqual(0);
    // Write a valid account snapshot so loadLatestAccountSnapshot reads registry.json and hits AccountRegistryUnreadableError.
    const home = join(sb.base, "home");
    const root = await resolveStateRoot({ repo: sb.repo });
    const { id: _id, digest: _digest, ...acctBody } = detAccount;
    const validSnap = { ...acctBody, digest: accountDigest(acctBody), id: detAccount.id };
    await saveAccountSnapshot(root, validSnap);
    const statusPath = join(root.privateDir, "rule-status.json");
    const saved = JSON.parse(await readFile(statusPath, "utf8"));
    const accountKey = "snapshot.coverage\0workers.list";
    saved[accountKey] = { status: "unknown", n: 3 };
    // Set an old status for kv.atomic-requirement so the current run detects a non-account transition!
    const kvKey = "kv.atomic-requirement\0kv.read-then-write:src/booking.ts#claimSlot";
    saved[kvKey] = { status: "unknown", n: 0 };
    await writeFile(statusPath, JSON.stringify(saved));
    await writeFile(join(home, "registry.json"), "{ invalid json");

    const second = await sb.run(["changes", "--json"]);
    expect(second.env!.actions.some((a) => a.why.template === "account_registry_unreadable")).toBe(true);
    const impacts = second.env!.results.filter((r): r is { trigger?: { rule_status_changed?: { rule: string } } } => typeof r === "object" && r !== null && "trigger" in r);
    expect(impacts.some((i) => i.trigger?.rule_status_changed?.rule === "kv.atomic-requirement")).toBe(true);
    // Preserved account-rule baseline in rule-status.json!
    const after = JSON.parse(await readFile(statusPath, "utf8"));
    expect(after[accountKey]).toEqual({ status: "unknown", n: 3 });
  });
});
