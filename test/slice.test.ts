import { execFileSync } from "node:child_process";
import { appendFile, cp, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMANDS } from "../src/commands/index.ts";
import { digest } from "../src/core/canonical.ts";
import { openLedger } from "../src/core/ledger.ts";
import { resolveStateRoot } from "../src/core/paths.ts";
import { type Envelope, Envelope as EnvelopeSchema } from "../src/core/schema/actions.ts";
import { ProposalInput } from "../src/core/schema/inputs.ts";
import type { CheckResult, Decision } from "../src/core/schema/records.ts";
import { decisionInputsDigest } from "../src/protocol/review.ts";
import { ALL_RULES } from "../src/rules/index.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/workers/booking-kv", import.meta.url));
const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";
const CANARIES = ["FLAREPLAN_CANARY_TOKEN_0001", "00000000000000000000000000000001"];

let base: string;
let repo: string;
let outputs: string[];
const savedHome = process.env.FLAREPLAN_HOME;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "fp-slice-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  repo = join(base, "repo");
  await cp(FIXTURE, repo, { recursive: true });
  outputs = [];
});

afterEach(async () => {
  process.env.FLAREPLAN_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

const offline = {
  exec: async () => {
    throw new Error("the slice never runs cf");
  },
  fetcher: async () => {
    throw new Error("the slice never fetches");
  },
};

async function run(argv: string[], now: string): Promise<{ exit: number; out: string; env: Envelope | null }> {
  const [name, ...rest] = argv;
  let out = "";
  const exit = await COMMANDS[name!]!(rest, { cwd: repo, now, ...offline, stdout: (s) => (out += s) });
  outputs.push(out);
  return { exit, out, env: rest.includes("--json") ? EnvelopeSchema.parse(JSON.parse(out)) : null };
}

const checks = (env: Envelope | null) => (env?.results ?? []).filter((r): r is CheckResult => typeof r === "object" && r !== null && "rule" in r);
const byRule = (env: Envelope | null, rule: string) => checks(env).filter((r) => r.rule === rule);

async function decisionFiles(): Promise<string[]> {
  return (await readdir(join(repo, ".flareplan/ledger/decisions"))).filter((n) => n.endsWith(".json"));
}

async function readDecision(): Promise<Decision> {
  const ledger = await openLedger(await resolveStateRoot({ repo }));
  const [file] = await decisionFiles();
  return (await ledger.read("Decision", file!.slice(0, -".json".length)))!;
}

function git(...args: string[]): string {
  // Isolated from the user's git config (hooks, signing) so the test only ever touches its temp repo.
  return execFileSync("git", ["-c", "user.name=flareplan-test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
}

describe("vertical slice on booking-kv", () => {
  it("review records a Decision whose deps and inputs_digest cover what the proposal cites", async () => {
    const { exit, env } = await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    // No account snapshot: snapshot.coverage stays unknown with an action, so the decision is not done.
    expect(exit).toBe(4);
    expect(env?.state).toBe("needs_input");
    const d = await readDecision();
    expect(d).toMatchObject({ kind: "Decision", key: "booking-write-path", status: "proposed", review: "draft", updated_by: "agent", parent_revision: null });
    expect(d.id).toMatch(/^DEC-booking-write-path-[0-9a-f]{8}$/);
    expect(d.inputs_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(Object.keys(d.deps.requirements)).toEqual(["REQ-no-double-booking"]);
    expect(Object.keys(d.deps.facts).sort()).toEqual(["SF-d1-conditional-update", "SF-kv-last-write-wins", "SF-kv-no-atomic"]);
    expect(d.deps.rules).toEqual(Object.fromEntries(ALL_RULES.map((r) => [r.id, r.version])));
    expect(d.inputs_digest).toBe(decisionInputsDigest(digest(ProposalInput.parse(JSON.parse(await readFile(join(repo, PROPOSAL), "utf8")))), d.deps));
    expect(d.candidates[0]?.claims[0]).toMatchObject({ by: "agent", provenance: "inferred" });
    expect(env?.results[0]).toEqual({ decision: { id: d.id, revision: d.revision, inputs_digest: d.inputs_digest, status: "proposed", review: "draft" } });
    // The proposal cites only seeded, current facts, so nothing it cites can be missing.
    expect(byRule(env, "evidence.integrity").length).toBeGreaterThan(0);
    expect(byRule(env, "evidence.integrity").some((r) => r.status === "fail")).toBe(false);
    expect(await (await openLedger(await resolveStateRoot({ repo }))).verify()).toEqual([]);
  });

  it("a later check with unchanged inputs reuses every result, whatever the clock says", async () => {
    await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    const { env } = await run(["check", "--json"], "2026-12-07T09:30:00.000Z");
    expect(checks(env).length).toBeGreaterThan(0);
    expect(checks(env).every((r) => r.reused)).toBe(true);
  });

  it("an uncommitted edit recomputes the checks that read code and reuses the rest", async () => {
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "fixture");
    const head = git("rev-parse", "HEAD");
    await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    const before = (await run(["check", "--json"], "2026-12-06T10:01:00.000Z")).env;
    await appendFile(join(repo, "src/booking.ts"), "\n// edited, not committed\n");
    expect(git("status", "--porcelain", "--", "src")).toContain("src/booking.ts");
    expect(git("rev-parse", "HEAD")).toBe(head);
    const after = (await run(["check", "--json"], "2026-12-06T10:02:00.000Z")).env;
    for (const rule of ["binding.declared-vs-used", "evidence.integrity"]) {
      expect(byRule(after, rule).length).toBeGreaterThan(0);
      expect(byRule(after, rule).every((r) => !r.reused)).toBe(true);
      expect(byRule(after, rule)[0]?.inputs_digest).not.toBe(byRule(before, rule)[0]?.inputs_digest);
    }
    expect(byRule(after, "snapshot.coverage").every((r) => r.reused)).toBe(true);
  });

  it("reviewing the same proposal again writes nothing, even after the rule set changed", async () => {
    const first = await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    const events = () => readFile(join(repo, ".flareplan/ledger/events.jsonl"), "utf8");
    const before = await events();
    const second = await run(["review", PROPOSAL, "--json"], "2026-12-06T11:00:00.000Z");
    expect(second.exit).toBe(first.exit);
    expect(second.env?.results[0]).toEqual(first.env?.results[0]);
    expect(await events()).toBe(before);
    expect(await decisionFiles()).toHaveLength(1);

    // Simulate a decision recorded under an older rule set: a later tool version must not refuse the same proposal.
    const ledger = await openLedger(await resolveStateRoot({ repo }));
    const d = await readDecision();
    const { kind: _k, schema_version: _s, revision: _r, parent_revision: _p, updated_at: _u, updated_by: _b, ...content } = d;
    const deps = { ...d.deps, rules: { "binding.declared-vs-used": 0 } };
    const proposalDigest = digest(ProposalInput.parse(JSON.parse(await readFile(join(repo, PROPOSAL), "utf8"))));
    const older = await ledger.write("Decision", { ...content, deps, inputs_digest: decisionInputsDigest(proposalDigest, deps) }, {
      expectRevision: d.revision,
      actor: "flareplan",
      now: "2026-12-06T11:30:00.000Z",
    });
    const third = await run(["review", PROPOSAL, "--json"], "2026-12-06T12:00:00.000Z");
    expect(third.exit).toBe(first.exit);
    expect(third.env?.results[0]).toMatchObject({ decision: { revision: older.revision } });
  });

  it("an update from a stale revision is refused with exit 3; from the current one it chains the revision", async () => {
    await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    const d = await readDecision();
    const proposal = JSON.parse(await readFile(join(repo, PROPOSAL), "utf8"));
    const update = (rev: string) => ({ ...proposal, decision: { key: d.key, existing: d.id, expect_revision: rev }, drivers: [...proposal.drivers, "運用を単純に保つ"] });
    await writeFile(join(repo, PROPOSAL), JSON.stringify(update(`sha256:${"1".repeat(64)}`)));
    const stale = await run(["review", PROPOSAL, "--json"], "2026-12-06T10:05:00.000Z");
    expect(stale.exit).toBe(3);
    expect(stale.env?.errors[0]).toMatchObject({ code: "E_REVISION_CONFLICT", got: d.revision });
    await writeFile(join(repo, PROPOSAL), JSON.stringify(update(d.revision)));
    expect((await run(["review", PROPOSAL, "--json"], "2026-12-06T10:06:00.000Z")).exit).toBe(4);
    const updated = await readDecision();
    expect(updated.parent_revision).toBe(d.revision);
    expect(updated.drivers).toContain("運用を単純に保つ");
  });

  it("rejects bad input with exit 2 and a precise error", async () => {
    const proposal = JSON.parse(await readFile(join(repo, PROPOSAL), "utf8"));
    await writeFile(join(repo, PROPOSAL), JSON.stringify({ ...proposal, requirements: ["REQ-no-double-bookng"] }));
    const unknownReq = await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    expect(unknownReq.exit).toBe(2);
    expect(unknownReq.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", path: "/requirements/0", did_you_mean: ["REQ-no-double-booking"] });

    await writeFile(join(repo, PROPOSAL), JSON.stringify({ ...proposal, revision: digest("x") }));
    expect((await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z")).env?.errors[0]).toMatchObject({ code: "E_DERIVED_FIELD", path: "/revision" });

    const flag = await run(["check", "--jsn", "--json"], "2026-12-06T10:00:00.000Z");
    expect(flag.exit).toBe(2);
    expect(flag.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "--jsn", did_you_mean: ["--json"] });

    const outside = join(base, "outside.json");
    await writeFile(outside, JSON.stringify(proposal));
    expect((await run(["review", outside, "--json"], "2026-12-06T10:00:00.000Z")).env?.errors[0]).toMatchObject({ code: "E_OUT_OF_ROOT" });

    await writeFile(join(repo, ".dev.vars"), "API_TOKEN=FLAREPLAN_CANARY_TOKEN_0001\n");
    expect((await run(["review", ".dev.vars", "--json"], "2026-12-06T10:00:00.000Z")).env?.errors[0]).toMatchObject({ code: "E_NOT_ALLOWED" });
  });

  it("prints a Markdown summary without --json; --allow-needs keeps a counted fail and clears needs alone", async () => {
    await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    const text = await run(["check"], "2026-12-06T10:01:00.000Z");
    // Needs outrank a fail in the exit code (precedence in src/core/output.ts).
    expect(text.exit).toBe(4);
    expect(text.out).toContain("| Rule | Subject | Status | Freshness | Provenance | Severity | Reused | Message | Actions |");
    expect(text.out).toMatch(/^\| snapshot\.coverage \| kv\.namespaces\.list \| unknown \|/m);
    expect(text.out).toMatch(/^\| kv\.atomic-requirement \| kv\.read-then-write:src\/booking\.ts#claimSlot \| fail \|/m);
    expect(text.out).toContain("flareplan inspect --account");
    // booking-kv is the KV-only booking of case 04: its fail is real, so --allow-needs exits 1, not 0.
    expect((await run(["check", "--allow-needs", "--json"], "2026-12-06T10:02:00.000Z")).exit).toBe(1);
    // Without the requirement's code link nothing fails and only needs remain; --allow-needs turns those into 0.
    const req = join(repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace(/^links:\n {2}code: \[.*\]$/m, "links:\n  code: []"));
    const needsOnly = await run(["check", "--json"], "2026-12-06T10:03:00.000Z");
    expect(checks(needsOnly.env).filter((r) => r.status === "fail")).toEqual([]);
    expect(needsOnly.exit).toBe(4);
    expect((await run(["check", "--allow-needs", "--json"], "2026-12-06T10:04:00.000Z")).exit).toBe(0);
  });

  it("never prints or writes the planted canaries", async () => {
    await run(["review", PROPOSAL, "--json"], "2026-12-06T10:00:00.000Z");
    await run(["check", "--json"], "2026-12-06T10:01:00.000Z");
    await run(["check"], "2026-12-06T10:02:00.000Z");
    const written: { path: string; text: string }[] = [];
    for (const dir of [join(repo, ".flareplan"), join(base, "home")]) {
      for (const e of await readdir(dir, { recursive: true, withFileTypes: true })) {
        if (e.isFile()) written.push({ path: join(e.parentPath, e.name), text: await readFile(join(e.parentPath, e.name), "utf8") });
      }
    }
    // Control: the scan really covers the ledger record and the private check cache.
    const id = (await readDecision()).id;
    expect(written.some((w) => w.path.includes("/ledger/decisions/") && w.text.includes(id))).toBe(true);
    expect(written.some((w) => w.path.includes("/checks/evidence.integrity/") && w.text.includes(id))).toBe(true);
    for (const text of [...outputs, ...written.map((w) => w.text)]) for (const canary of CANARIES) expect(text).not.toContain(canary);
  });
});
