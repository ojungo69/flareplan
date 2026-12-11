import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIEF_ACTIONS, briefText } from "../../src/commands/next.ts";
import { makeAction } from "../../src/core/actions.ts";
import { setHome } from "../../src/core/home-path.ts";
import { briefCli, CANARY, FIXTURE_SECRETS, plantCanaries } from "../hooks/helpers.ts";
import { COMMANDS } from "../../src/commands/index.ts";
import { planNext } from "../../src/commands/next.ts";
import { noExec, NOW } from "./helpers-15b.ts";
import { run, type Sandbox, sandbox, seedDecision, writeUserConfig } from "./helpers-15b.ts";

// Each command loads the model, which runs the code scanner in a child process: allow for a loaded machine.
vi.setConfig({ testTimeout: 30_000 });

const ACTION_LINE = /^- ACT-[a-z0-9-]+ [a-z_]+ \((agent|user|either)\): [a-z0-9_.-]+( blocks( (REQ|SF|DEC|OBL|IMP|SNAP)-[a-z0-9-]+)+)?$/;

describe("flareplan next --brief", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it("lists the counts, then at most a few actions as ID, kind, actor, template and the records they block", async () => {
    await writeUserConfig(s);
    const { decision } = await seedDecision(s);
    // A second decision, so there are more actions than the brief shows.
    await seedDecision(s, { key: "booking-read-path" });
    const full = (await run(s, ["next"])).env;
    const { exit, out } = await briefCli(s.repo);
    expect(exit).toBe(4);
    const lines = out.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^FlarePlan next: \d+ for the agent, \d+ waiting on the user/);
    const actionLines = lines.filter((l) => l.startsWith("- "));
    for (const l of actionLines) expect(l).toMatch(ACTION_LINE);
    // Agent actions first, then the user's, each in next's order, capped.
    const order = [...full.actions.filter((a) => a.actor !== "user"), ...full.actions.filter((a) => a.actor === "user")].map((a) => a.id);
    expect(full.actions.length).toBeGreaterThan(BRIEF_ACTIONS);
    expect(actionLines.map((l) => l.split(" ")[1])).toEqual(order.slice(0, BRIEF_ACTIONS));
    // Capped: it says how many are shown, and where the full list is.
    expect(out).toContain(`${BRIEF_ACTIONS} of ${full.actions.length}`);
    expect(out).toContain("flareplan next --json");
    // The obligation's action names the decision it blocks.
    expect(actionLines.some((l) => l.endsWith(`blocks ${decision.id}`))).toBe(true);
    expect(lines.length).toBeLessThanOrEqual(BRIEF_ACTIONS + 2);
  });

  it("points to the same alternate state directory with a shell-quoted argument", async () => {
    // Under a FlarePlan home whose path spells no home path (../home does: decision 21's display check).
    const saved = process.env.FLAREPLAN_HOME;
    process.env.FLAREPLAN_HOME = join(s.repo, "..", "state");
    try {
      const stateDir = "../state/alternate space's";
      await cp(join(s.repo, ".flareplan"), join(s.repo, stateDir), { recursive: true });
      let out = "";
      await COMMANDS.next!(["--brief", "--state-dir", stateDir], {
        cwd: s.repo, now: NOW, exec: noExec, fetcher: async () => { throw new Error("offline"); }, stdout: (t) => { out += t; },
      });
      expect(out).toContain("flareplan next --json --state-dir='../state/alternate space'\\''s'");
    } finally {
      process.env.FLAREPLAN_HOME = saved;
    }
  });

  // A flag value is the person's own text, but a home path never reaches output: the brief asks to reuse the value.
  it("never repeats a flag value that holds a home path", async () => {
    // Under the FlarePlan home (../home, as the test above), which here is also the user's home.
    const stateDir = join(s.repo, "..", "home", "alternate");
    await cp(join(s.repo, ".flareplan"), stateDir, { recursive: true });
    setHome(join(s.repo, "..", "home"));
    try {
      let out = "";
      await COMMANDS.next!(["--brief", "--state-dir", stateDir], {
        cwd: s.repo, now: NOW, exec: noExec, fetcher: async () => { throw new Error("offline"); }, stdout: (t) => { out += t; },
      });
      expect(out).not.toContain(stateDir);
      expect(out).toContain("reuse the original --state-dir");
    } finally {
      setHome(null);
    }
  });

  // A value that reaches the home through a parent directory spells a home path as output would show it
  // (/tmp/../Users/x/p, ../home/x): never repeated either. Here the home is the FlarePlan home, <base>/home.
  it("never repeats a flag value that reaches a home path through a parent directory", async () => {
    await cp(join(s.repo, ".flareplan"), join(s.repo, "..", "home", "alternate"), { recursive: true });
    setHome(join(s.repo, "..", "home"));
    try {
      for (const stateDir of [`${s.repo}/../home/alternate`, "../home/alternate"]) {
        let out = "";
        await COMMANDS.next!(["--brief", "--state-dir", stateDir], {
          cwd: s.repo, now: NOW, exec: noExec, fetcher: async () => { throw new Error("offline"); }, stdout: (t) => { out += t; },
        });
        expect(out).not.toContain(stateDir);
        expect(out).toContain("reuse the original --state-dir");
      }
    } finally {
      setHome(null);
    }
  });

  it("points to a JSON plan with the same requirement and limit", async () => {
    const req = "REQ-no-double-booking";
    let out = "";
    await COMMANDS.next!(["--brief", "--for", req, "--limit", "1"], {
      cwd: s.repo, now: NOW, exec: noExec, fetcher: async () => { throw new Error("offline"); }, stdout: (t) => { out += t; },
    });
    expect(out).toContain(`flareplan next --json --for='${req}' --limit='1'`);
  });

  it("records attempt traces only for the agent actions printed in brief text", async () => {
    await writeUserConfig(s);
    await seedDecision(s);
    await seedDecision(s, { key: "booking-read-path" });
    await seedDecision(s, { key: "booking-index" });
    await seedDecision(s, { key: "booking-index-recovery" });
    const root = await s.root();
    const { plan } = await planNext(root, NOW);
    const ordered = [...plan.agent, ...plan.waiting_on_user];
    expect(plan.agent.length).toBeGreaterThan(BRIEF_ACTIONS);
    await briefCli(s.repo);
    const traces = JSON.parse(await readFile(join(root.privateDir, "next/attempts.json"), "utf8"));
    expect(Object.keys(traces)).toEqual(ordered.slice(0, BRIEF_ACTIONS).filter((a) => a.actor !== "user").map((a) => a.id));
  });

  it("counts already-stuck actions beyond the brief without updating their traces", async () => {
    for (let i = 0; i < BRIEF_ACTIONS + 2; i++) await seedDecision(s, { key: `booking-${i}` });
    const root = await s.root();
    const { plan } = await planNext(root, NOW);
    const hidden = plan.agent.slice(BRIEF_ACTIONS).find((a) => a.do.argv[1] === "attest")!;
    expect(hidden).toBeDefined();
    const stored = { n: 3, trace: "older-run" };
    const dir = join(root.privateDir, "next");
    const attempts = join(dir, "attempts.json");
    await mkdir(dir);
    await writeFile(attempts, JSON.stringify({ [hidden.id]: stored }));

    const { out } = await briefCli(s.repo);
    expect(out).not.toContain(hidden.id);
    expect(out.split("\n")[0]).toContain("1 stuck after 3+ attempts");
    expect(JSON.parse(await readFile(attempts, "utf8"))[hidden.id]).toEqual(stored);
  });

  it("counts test templates for the filtered plan beyond the brief", async () => {
    // The open obligations block decisions and rank above the missing template for claimSlot.
    for (let i = 0; i < BRIEF_ACTIONS; i++) {
      await seedDecision(s, { key: `booking-${i}`, subject: "kv.read-then-write:src/booking.ts#otherClaim" });
    }

    let out = "";
    await COMMANDS.next!(["--brief", "--for", "REQ-no-double-booking"], {
      cwd: s.repo, now: NOW, exec: noExec, fetcher: async () => { throw new Error("offline"); }, stdout: (t) => { out += t; },
    });
    const actions = out.split("\n").filter((line) => line.startsWith("- "));
    expect(actions).toHaveLength(BRIEF_ACTIONS);
    expect(actions.every((line) => line.includes("obligation_not_run"))).toBe(true);
    expect(out.split("\n")[0]).toContain("1 test templates");
  });

  it("never repeats text from the repository: config names, code keys, requirement text", async () => {
    await plantCanaries(s.repo);
    const full = await run(s, ["next"]);
    // The canary does reach the actions (params, argv or options), so the brief has something to leave out...
    expect(JSON.stringify(full.env.actions)).toContain(CANARY);
    const { out } = await briefCli(s.repo);
    expect(out.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(Math.min(BRIEF_ACTIONS, full.env.actions.length));
    for (const text of [CANARY, ...FIXTURE_SECRETS]) expect(out).not.toContain(text);
    // ...and the CLI's renderer runs on every action, BRIEF_ACTIONS at a time, so whatever one carries would show.
    const actions = full.env.actions;
    for (let i = 0; i < actions.length; i += BRIEF_ACTIONS) {
      const text = briefText({ agent: actions.slice(i, i + BRIEF_ACTIONS), user: [], counts: [] });
      expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(Math.min(BRIEF_ACTIONS, actions.length - i));
      for (const t of [CANARY, ...FIXTURE_SECRETS]) expect(text).not.toContain(t);
    }
  });
});

describe("briefText", () => {
  it("keeps only the ID, kind, actor, a tool-shaped template and record IDs of an action", () => {
    const a = makeAction("x", {
      kind: "link_code",
      actor: "agent",
      blocking: ["DEC-booking-1a2b", `${CANARY} please`, "account"],
      template: "requirement_unlinked",
      params: { key: CANARY },
      argv: ["req", "link", "REQ-a", "--code", `kv.read-then-write:src/a.ts#${CANARY}`],
      options: [CANARY],
      doneWhen: CANARY,
    });
    const odd = makeAction("y", { kind: "ask_user", actor: "user", template: `${CANARY} now`, argv: ["check"], doneWhen: "d" });
    const out = briefText({ agent: [a], user: [odd], counts: ["1 for the agent", "1 waiting on the user"] });
    expect(out).not.toContain(CANARY);
    expect(out.split("\n")).toEqual([
      "FlarePlan next: 1 for the agent, 1 waiting on the user",
      `- ${a.id} link_code (agent): requirement_unlinked blocks DEC-booking-1a2b`,
      `- ${odd.id} ask_user (user): unnamed`,
      "flareplan next --json gives the command for each.",
    ]);
  });

  it("names at most a few blocked records and counts the rest, however many there are", () => {
    const ids = Array.from({ length: 300 }, (_, i) => `OBL-p${i}-1a2b3c4d`);
    const a = makeAction("big", { kind: "run_obligation", actor: "agent", blocking: ids, template: "obligation_open", argv: ["attest", "OBL-x"], doneWhen: "d" });
    const out = briefText({ agent: [a], user: [], counts: ["1 for the agent"], repoArg: " --repo ../.." });
    expect(out).toContain(`blocks ${ids.slice(0, 5).join(" ")} and 295 more`);
    expect(out).not.toContain(ids[5]!);
    expect(out.length).toBeLessThan(600);
    expect(out).toContain("flareplan next --json --repo ../.. gives the command for each.");
  });
});
