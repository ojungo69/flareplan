import { cp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRIEF_ACTIONS, briefText } from "../../src/commands/next.ts";
import { makeAction } from "../../src/core/actions.ts";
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
    const stateDir = "../home/alternate space's";
    await cp(join(s.repo, ".flareplan"), join(s.repo, stateDir), { recursive: true });
    let out = "";
    await COMMANDS.next!(["--brief", "--state-dir", stateDir], {
      cwd: s.repo, now: NOW, exec: noExec, fetcher: async () => { throw new Error("offline"); }, stdout: (t) => { out += t; },
    });
    expect(out).toContain("flareplan next --json --state-dir='../home/alternate space'\\''s'");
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

  it("never repeats text from the repository: config names, code keys, requirement text", async () => {
    await plantCanaries(s.repo);
    const full = await run(s, ["next"]);
    // The canary does reach the actions (params, argv or options), so the brief has something to leave out...
    expect(JSON.stringify(full.env.actions)).toContain(CANARY);
    const { out } = await briefCli(s.repo);
    // ...and every action is listed, so whatever one carries would show.
    expect(full.env.actions.length).toBeLessThanOrEqual(BRIEF_ACTIONS);
    expect(out.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(full.env.actions.length);
    for (const text of [CANARY, ...FIXTURE_SECRETS]) expect(out).not.toContain(text);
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
