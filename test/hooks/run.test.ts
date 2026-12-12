import { spawnSync } from "node:child_process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIEF_ACTIONS, briefText } from "../../src/commands/next.ts";
import { trustRepo } from "../../src/commands/trust.ts";
import { digestText } from "../../src/core/canonical.ts";
import { DEADLINE_MS, hook, MAX_STDIN_BYTES } from "../../src/hooks/run.ts";
import { KV_SUBJECT, NOW, run, type Sandbox, sandbox, seedDecision } from "../protocol/helpers-15b.ts";
import { briefCli, CANARY, FIXTURE_SECRETS, plantCanaries } from "./helpers.ts";

// The SessionStart hook loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

it("can import the hook when argv[1] does not exist", () => {
  const url = new URL("../../src/hooks/run.ts", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `const { hook } = await import(${JSON.stringify(url.href)}); console.log(typeof hook);`, "not-an-entry-point"], { encoding: "utf8" });
  expect(child.status).toBe(0);
  expect(child.stdout.trim()).toBe("function");
});

const LAUNCHER = fileURLToPath(new URL("../../plugin/scripts/flareplan-hook", import.meta.url));
const HOOKS_JSON = fileURLToPath(new URL("../../plugin/hooks/claude.json", import.meta.url));

type Event = "SessionStart" | "PostToolUse";
const input = (event: Event, cwd: string, extra: object = {}) => JSON.stringify({ session_id: "s1", transcript_path: "/nowhere/t.jsonl", cwd, hook_event_name: event, ...extra });
const start = (cwd: string) => input("SessionStart", cwd, { source: "startup" });
const edit = (cwd: string, file_path: unknown) => input("PostToolUse", cwd, { tool_name: "Edit", tool_input: { file_path, old_string: "a", new_string: "b" }, tool_response: {} });

const fire = (raw: string | Buffer, deadlineMs = 25_000) => hook(Readable.from([Buffer.from(raw)]), { now: NOW, deadlineMs });

/** The additionalContext of one hookSpecificOutput object, or null for empty output. */
function context(out: string, event: Event): string | null {
  if (out === "") return null;
  const parsed = JSON.parse(out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(Object.keys(parsed)).toEqual(["hookSpecificOutput"]);
  expect(parsed.hookSpecificOutput.hookEventName).toBe(event);
  return parsed.hookSpecificOutput.additionalContext;
}

/** Every file under `dir` with its digest; [] when `dir` does not exist. */
async function tree(dir: string): Promise<string[]> {
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const out: string[] = [];
  for (const n of names.sort()) {
    const p = join(dir, n);
    const st = await stat(p);
    out.push(st.isFile() ? `${n} ${createHash("sha256").update(await readFile(p)).digest("hex")}` : `${n}/`);
  }
  return out;
}

/** A trusted booking-kv copy with one decision whose code deps name src/booking.ts by code key. */
async function trusted(s: Sandbox) {
  const seeded = await seedDecision(s, { codeDeps: { [KV_SUBJECT]: digestText(await readFile(join(s.repo, "src/booking.ts"), "utf8")) } });
  await trustRepo(await s.root());
  return seeded;
}

describe("hooks act only in a repository with .flareplan/flareplan.yaml that a person trusted", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("gives nothing, and writes nothing, where .flareplan is missing or the repository is not trusted", async () => {
    const bare = join(dirname(s.repo), "bare");
    await mkdir(join(bare, "src"), { recursive: true });
    await writeFile(join(bare, "src/booking.ts"), "export {};\n");
    const before = await tree(s.home);
    for (const raw of [start(bare), edit(bare, join(bare, "src/booking.ts")), start(s.repo), edit(s.repo, join(s.repo, "src/booking.ts"))]) {
      expect(await fire(raw)).toBe("");
    }
    // Not even the private state directory: an untrusted repository leaves no trace in FLAREPLAN_HOME.
    expect(await tree(s.home)).toEqual(before);
  });

  it("after trust, SessionStart gives next's brief form; PostToolUse names the decisions an edited file feeds", async () => {
    const { decision, obligation } = await trusted(s);
    const brief = context(await fire(start(s.repo)), "SessionStart");
    // The same lines as `flareplan next --brief`.
    expect(brief).toBe((await briefCli(s.repo)).out.trimEnd());
    expect(brief).toMatch(/^FlarePlan next: \d+ for the agent/);
    expect(brief).toContain(decision.id);

    // A code key's file and the obligation's test file are both inputs of the decision.
    for (const file of ["src/booking.ts", obligation.test.file]) {
      const notice = context(await fire(edit(s.repo, join(s.repo, file))), "PostToolUse");
      expect(notice).toContain(decision.id);
      expect(notice).toContain("flareplan check --json");
      // The path is not repeated: only IDs and fixed words.
      expect(notice).not.toContain(file);
    }
    // A file no decision depends on gives nothing.
    expect(await fire(edit(s.repo, join(s.repo, "src/index.ts")))).toBe("");
  });

  it("a changed flareplan.yaml makes the repository untrusted again", async () => {
    await trusted(s);
    const settings = join(s.repo, ".flareplan/flareplan.yaml");
    await writeFile(settings, `${await readFile(settings, "utf8")}# edited\n`);
    expect(await fire(start(s.repo))).toBe("");
    expect(await fire(edit(s.repo, join(s.repo, "src/booking.ts")))).toBe("");
  });

  it("finds the repository from a sub-directory and through a link to it, as Claude Code's cwd may be either", async () => {
    const { decision } = await trusted(s);
    const viaSub = context(await fire(edit(join(s.repo, "src"), join(s.repo, "src/booking.ts"))), "PostToolUse");
    expect(viaSub).toContain(decision.id);
    // The CLI never looks upward, so from src/ the named commands need --repo (fixed ".." words, never repository text).
    expect(viaSub).toContain("flareplan check --json --repo .. re-checks");
    expect(context(await fire(start(join(s.repo, "src"))), "SessionStart")).toContain("flareplan next --json --repo .. gives the command");
    expect(context(await fire(edit(s.repo, join(s.repo, "src/booking.ts"))), "PostToolUse")).toContain("flareplan check --json re-checks");
    // Paths through a symlinked directory (as /tmp is on macOS) name the same real file.
    const link = join(dirname(s.repo), "repo-link");
    await symlink(s.repo, link);
    expect(context(await fire(edit(link, join(link, "src/booking.ts"))), "PostToolUse")).toContain(decision.id);
  });

  it("skips decisions that check skips: superseded and deprecated", async () => {
    await seedDecision(s, { decision: { status: "superseded" }, codeDeps: { [KV_SUBJECT]: digestText("x") } });
    await trustRepo(await s.root());
    expect(await fire(edit(s.repo, join(s.repo, "src/booking.ts")))).toBe("");
  });

  it("never repeats text from the repository, and never writes in it", async () => {
    await plantCanaries(s.repo);
    await trustRepo(await s.root());
    let before = await tree(s.repo);
    const brief = await fire(start(s.repo));
    expect(await tree(s.repo)).toEqual(before);
    await trusted(s);
    before = await tree(s.repo);
    const notice = await fire(edit(s.repo, join(s.repo, "src/booking.ts")));
    expect(notice).not.toBe("");
    expect(await tree(s.repo)).toEqual(before);
    for (const out of [brief, notice]) for (const text of [CANARY, ...FIXTURE_SECRETS]) expect(out).not.toContain(text);
    // The canary is in what `next --json` hands the agent, so the hook did leave it out...
    const actions = (await run(s, ["next"])).env.actions;
    expect(JSON.stringify(actions)).toContain(CANARY);
    // ...and the brief's renderer runs on every action, BRIEF_ACTIONS at a time, not only on those the hook showed.
    for (let i = 0; i < actions.length; i += BRIEF_ACTIONS) {
      const text = briefText({ agent: actions.slice(i, i + BRIEF_ACTIONS), user: [], counts: [] });
      for (const t of [CANARY, ...FIXTURE_SECRETS]) expect(text).not.toContain(t);
    }
  });
});

describe("hostile or broken input gives nothing", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("invalid JSON, a non-object, an unknown event, a missing or relative cwd, a bad file_path", async () => {
    await trusted(s);
    const cases = [
      "",
      "{not json",
      "[]",
      '"SessionStart"',
      "null",
      input("Stop" as Event, s.repo),
      JSON.stringify({ hook_event_name: "SessionStart" }),
      start("repo"),
      JSON.stringify({ hook_event_name: "SessionStart", cwd: 42 }),
      edit(s.repo, 42),
      edit(s.repo, ""),
      edit(s.repo, `${join(s.repo, "src/booking.ts")}\0`),
      input("PostToolUse", s.repo, { tool_name: "Edit" }),
      input("PostToolUse", s.repo, { tool_name: "Edit", tool_input: "src/booking.ts" }),
    ];
    for (const raw of cases) expect(await fire(raw), raw).toBe("");
  });

  it("stdin over the cap is not read to the end", async () => {
    await trusted(s);
    const big = Buffer.alloc(MAX_STDIN_BYTES + 1, " ");
    const raw = Buffer.from(edit(s.repo, join(s.repo, "src/booking.ts")));
    raw.copy(big);
    expect(await fire(big)).toBe("");
  });

  it("a path outside the repository, through ../ or a symlink, or one that does not exist", async () => {
    await trusted(s);
    const outside = join(dirname(s.repo), "outside");
    await mkdir(join(outside, "src"), { recursive: true });
    await writeFile(join(outside, "src/booking.ts"), "export {};\n");
    await symlink(outside, join(s.repo, "linked"));
    await symlink(join(outside, "src/booking.ts"), join(s.repo, "src/escape.ts"));
    for (const p of [
      join(outside, "src/booking.ts"),
      `${s.repo}/src/../../outside/src/booking.ts`,
      `${s.repo}/../outside/src/booking.ts`,
      join(s.repo, "linked/src/booking.ts"),
      join(s.repo, "src/escape.ts"),
      join(s.repo, "src/missing.ts"),
      "/",
    ]) {
      expect(await fire(edit(s.repo, p)), p).toBe("");
    }
    // A link inside the repository to the dependency is that file: editing through it changes the file.
    await symlink(join(s.repo, "src/booking.ts"), join(s.repo, "alias.ts"));
    expect(await fire(edit(s.repo, join(s.repo, "alias.ts")))).not.toBe("");
    // The code key grammar lets a recorded key name ../outside; an edit there is still outside the repository.
    await seedDecision(s, { key: "booking-escape", codeDeps: { "kv.read-then-write:../outside/src/booking.ts#claimSlot": digestText("x") } });
    expect(await fire(edit(s.repo, join(outside, "src/booking.ts")))).toBe("");
  });

  it("a .flareplan that is a link is never followed, even with a trust entry for it", async () => {
    await trusted(s);
    const other = join(dirname(s.repo), "other");
    await mkdir(join(other, "src"), { recursive: true });
    await symlink(join(s.repo, ".flareplan"), join(other, ".flareplan"));
    // Forge the entry a real trust would write for `other`; the link must still stop the hook.
    const config = JSON.parse(await readFile(join(s.home, "config.json"), "utf8")) as { trusted: object[] };
    config.trusted.push({ repo: other, settings_digest: digestText(await readFile(join(s.repo, ".flareplan/flareplan.yaml"), "utf8")) });
    await writeFile(join(s.home, "config.json"), JSON.stringify(config));
    expect(await fire(start(other))).toBe("");
    expect(await fire(edit(other, join(s.repo, "src/booking.ts")))).toBe("");
  });

  it("stdin that never closes ends at the deadline with nothing", async () => {
    const t = performance.now();
    expect(await hook(new PassThrough(), { now: NOW, deadlineMs: 200 })).toBe("");
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

/** Runs the real launcher the way Claude Code does: stdin JSON in, exit code and stdout out. null stdin stays open. */
function launch(stdin: string | Buffer | null, env: NodeJS.ProcessEnv = process.env): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const t = performance.now();
    const child = spawn(LAUNCHER, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.stdin.on("error", () => {});
    child.on("error", reject);
    child.on("close", (code) => {
      child.stdin.destroy();
      resolve({ code, stdout, stderr, ms: performance.now() - t });
    });
    if (stdin !== null) child.stdin.end(stdin);
  });
}

describe("the launcher plugin/scripts/flareplan-hook", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("exits 0 with empty stdout and stderr on garbage, oversized, untrusted and node-less runs", async () => {
    for (const stdin of ["{not json", Buffer.alloc(MAX_STDIN_BYTES + 1024, "x"), start(s.repo), edit(s.repo, join(s.repo, "src/booking.ts"))]) {
      expect(await launch(stdin)).toMatchObject({ code: 0, stdout: "", stderr: "" });
    }
    expect(await launch(start(s.repo), { ...process.env, PATH: "/nonexistent" })).toMatchObject({ code: 0, stdout: "", stderr: "" });
  });

  it("prints one hookSpecificOutput object for a trusted dependency edit, and exits 0", async () => {
    const { decision } = await trusted(s);
    const r = await launch(edit(s.repo, join(s.repo, "src/booking.ts")));
    expect(r).toMatchObject({ code: 0, stderr: "" });
    expect(context(r.stdout.trim(), "PostToolUse")).toContain(decision.id);
  });

  it("gives the brief at a trusted session start, scanner children and all, well within the timeout", async () => {
    const { decision } = await trusted(s);
    const r = await launch(start(s.repo));
    expect(r).toMatchObject({ code: 0, stderr: "" });
    const brief = context(r.stdout.trim(), "SessionStart");
    expect(brief).toMatch(/^FlarePlan next: /);
    expect(brief).toContain(decision.id);
    expect(r.ms).toBeLessThan(DEADLINE_MS);
  });

  it("gives up at its own deadline when stdin never closes, before Claude Code's timeout", { timeout: 30_000 }, async () => {
    const r = await launch(null);
    expect(r).toMatchObject({ code: 0, stdout: "", stderr: "" });
    expect(r.ms).toBeLessThan(10_000);
  });
});

describe("the Claude-only hooks manifest", () => {
  it("is loaded explicitly by Claude Code and stays out of other hosts' default hook location", async () => {
    const manifest = JSON.parse(await readFile(new URL("../../plugin/.claude-plugin/plugin.json", import.meta.url), "utf8"));
    expect(manifest.hooks).toBe("./hooks/claude.json");
    await expect(stat(new URL("../../plugin/hooks/hooks.json", import.meta.url))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("registers SessionStart and PostToolUse (Edit|Write) command hooks that run the launcher by absolute path, within 10 s", async () => {
    const config = JSON.parse(await readFile(HOOKS_JSON, "utf8")) as { hooks: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> };
    expect(Object.keys(config.hooks).sort()).toEqual(["PostToolUse", "SessionStart"]);
    expect(config.hooks.PostToolUse!.map((g) => g.matcher)).toEqual(["Edit|Write"]);
    expect(config.hooks.SessionStart!.map((g) => g.matcher)).toEqual([undefined]);
    for (const h of Object.values(config.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks))) {
      expect(h).toEqual({ type: "command", command: "${CLAUDE_PLUGIN_ROOT}/scripts/flareplan-hook", args: [], timeout: 10 });
      // The hook's own deadline ends before Claude Code cancels it.
      expect(DEADLINE_MS).toBeLessThan((h.timeout as number) * 1000);
    }
    expect(await readFile(HOOKS_JSON, "utf8")).not.toMatch(/npx/);
    expect((await stat(LAUNCHER)).mode & 0o111).not.toBe(0);
  });
});
