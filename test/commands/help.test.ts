import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import type { CommandHelp } from "../../src/commands/help.ts";
import { COMMAND_HELP, COMMANDS } from "../../src/commands/index.ts";
import { sandbox, type Sandbox } from "../cli/helpers.ts";

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(null);
});
afterEach(() => sb.cleanup());

const HELP: Record<string, CommandHelp> = COMMAND_HELP;
const names = Object.keys(COMMANDS);
type Listed = { name: string; summary: string; usage: string[]; person_only: boolean };
const listed = (env: { results: unknown[] } | null) => (env?.results[0] as { commands: Listed[] }).commands;

describe("help", () => {
  it("has an entry for every command, and for nothing else", () => {
    expect(Object.keys(HELP).sort()).toEqual([...names].sort());
    expect(names).toContain("help");
  });

  it.each([[[]], [["help"]], [["--help"]], [["-h"]]])("lists every command for %j", async (argv) => {
    const r = await sb.run(argv);
    expect(r.exit).toBe(0);
    for (const n of names) expect(r.out).toContain(n);
    // A bare `--json` stays a usage error (test/cli/cli.test.ts), so the plain form is checked through `help`.
    const j = await sb.run(argv.length === 0 ? ["help", "--json"] : [...argv, "--json"]);
    expect(j.exit).toBe(0);
    expect(j.env?.state).toBe("complete");
    expect(listed(j.env).map((c) => c.name).sort()).toEqual([...names].sort());
  });

  // Help is a flag of the command line, as the command's own parser reads it: not a flag's value, not after `--`.
  it("answers --help only where the command's parser sees the flag", async () => {
    for (const argv of [["--json", "--help"], ["--json", "-h"], ["check", "--full", "--help", "--json"], ["check", "--json", "-h"]]) {
      const r = await sb.run(argv);
      expect([r.exit, r.env?.command], argv.join(" ")).toEqual([0, "help"]);
    }
    // A cluster of short flags (`-xh`, or `-changed` mistyped for `--changed`) is not a request for help.
    for (const argv of [
      ["start", "--json", "--", "--help"],
      ["req", "answer", "REQ-x", "Q-priority", "--value", "-h", "--json"],
      ["proposal", "new", "REQ-x", "--key", "--help", "--json"],
      ["check", "-changed", "--json"],
      ["check", "-xh", "--json"],
    ]) {
      expect((await sb.run(argv)).env?.command, argv.join(" ")).toBe(argv[0]);
    }
  });

  // The output format follows the same reading of the command line as the command's parser.
  const raw = async (argv: string[]) => {
    let out = "";
    const offline = async (): Promise<never> => {
      throw new Error("offline");
    };
    const exit = await main(argv, { cwd: sb.repo, now: "2026-12-06T10:00:00.000Z", exec: offline, fetcher: offline, stdout: (s: string) => void (out += s) });
    return { exit, out };
  };
  const isJson = (out: string) => {
    try {
      JSON.parse(out);
      return true;
    } catch {
      return false;
    }
  };

  it.each([
    [["start", "--", "--json"], false],
    [["check", "--help", "--", "--json"], false],
    [["--help", "--", "--json"], false],
    [["bogus", "--", "--json"], false],
    // A string flag that took `--` or `--json` as its value: --json was still asked for.
    [["start", "--repo", "--", "--json"], true],
    [["start", "--repo", "--json"], true],
  ])("prints %j as JSON: %s", async (argv, json) => {
    const { out } = await raw(argv);
    expect(isJson(out), out.slice(0, 200)).toBe(json);
  });

  // parseArgs expands a dash-led argument as a cluster of short flags, and a huge one overflows its stack. A known
  // command reads its line with its own flag types, so a string flag's huge value is fine; a line the parser cannot
  // read is a usage error, and there any --json counts, as nothing tells a flag from a value in it.
  it("refuses a command line the parser cannot read as a usage error, with an envelope", async () => {
    const huge = `-${"a".repeat(130_000)}`;
    const fine = await raw(["proposal", "new", "REQ-x", "--key", huge, "--json"]);
    expect(JSON.parse(fine.out)).toMatchObject({ command: "proposal" });
    expect(JSON.parse(fine.out).errors[0]?.code).not.toBe("E_INTERNAL");
    for (const argv of [["start", huge, "--json"], ["bogus", huge, "--json"], ["start", huge, "--", "--json"]]) {
      const { exit, out } = await raw(argv);
      expect(exit, argv[0]).toBe(2);
      expect(JSON.parse(out), argv[0]).toMatchObject({ command: argv[0], errors: [{ code: "E_VALIDATION", path: "argv" }] });
    }
  });

  it("prints a usage error as JSON when --json fills a string flag's missing value", async () => {
    const { exit, out } = await raw(["start", "--repo", "--json"]);
    expect(exit).toBe(2);
    expect(JSON.parse(out)).toMatchObject({ command: "start", errors: [{ code: "E_VALIDATION" }] });
  });

  it.each(names)("shows the usage of %s", async (name) => {
    for (const argv of [[name, "--help"], [name, "-h"], ["help", name]]) {
      const r = await sb.run(argv);
      expect(r.exit).toBe(0);
      for (const line of HELP[name]!.usage) expect(r.out).toContain(line);
    }
    const j = await sb.run([name, "--help", "--json"]);
    expect(j.exit).toBe(0);
    expect(listed(j.env).map((c) => c.name)).toEqual([name]);
  });

  it("refuses an unknown command with a suggestion", async () => {
    const r = await sb.run(["help", "chek", "--json"]);
    expect(r.exit).toBe(2);
    const e = r.env?.errors[0];
    expect(e?.code).toBe("E_VALIDATION");
    expect(e?.path).toBe("argv");
    expect(e?.did_you_mean).toContain("check");
  });

  // The usage lines are written by hand: every flag they name must still be a flag the command accepts.
  it("names only flags the commands know", async () => {
    for (const [name, entry] of Object.entries(HELP)) {
      for (const line of entry.usage) {
        const tokens = line.split(/\s+/).slice(2); // after "flareplan <name>"
        const end = tokens.findIndex((t) => !/^[a-z]+$/.test(t));
        const sub = end < 0 ? tokens : tokens.slice(0, end); // subcommand words before the first argument or flag
        for (const flag of line.match(/--[a-z][a-z-]*/g) ?? []) {
          const r = await sb.run([name, ...sub, `${flag}=x`, "--json"]);
          expect(r.env?.errors.some((e) => e.expected === "a known flag"), `${name}: ${flag}`).toBe(false);
        }
      }
    }
  });
});


it("labels only the catalog operations that require a person", () => {
  const help = HELP.catalog!;
  expect(help.personOnly).toBeUndefined();
  expect(help.usage.filter(line => line.includes("(person-only)")).map(line => line.split(" ")[2])).toEqual(["link", "unlink"]);
});

it("shows offline changes separately from online refresh and announcement searches", () => {
  const usage = HELP.changes!.usage;
  expect(usage.filter(line => line.includes("--offline"))).toEqual(["flareplan changes --offline"]);
  expect(usage.some(line => line.includes("--refresh-sources") && line.includes("--archive") && line.includes("--updates"))).toBe(true);
});
