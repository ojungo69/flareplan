import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../../src/cli.ts";
import { COMMANDS } from "../../src/commands/index.ts";
import { digest } from "../../src/core/canonical.ts";
import { VERSION } from "../../src/core/output.ts";
import { projectKeyFrom } from "../../src/protocol/init.ts";
import { BOOKING_KV, NOW, PROPOSAL, sandbox, type Sandbox } from "./helpers.ts";

let sb: Sandbox;
beforeEach(async () => {
  sb = await sandbox(BOOKING_KV);
});
afterEach(() => sb.cleanup());

describe("dispatch", { timeout: 30_000 }, () => {
  it("prints the version", async () => {
    const r = await sb.run(["--version"]);
    expect(r.exit).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ flareplan: VERSION });
  });

  it("an unknown command exits 2 with did_you_mean and the command list", async () => {
    const r = await sb.run(["chek", "--json"]);
    expect(r.exit).toBe(2);
    expect(r.env?.command).toBe("chek");
    expect(r.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "chek", did_you_mean: ["check"] });
    expect(r.env?.errors[0]?.allowed).toEqual(Object.keys(COMMANDS));
  });

  it("no command and a name from Object.prototype are usage errors too", async () => {
    expect((await sb.run(["--json"])).exit).toBe(2);
    const r = await sb.run(["constructor", "--json"]);
    expect(r.exit).toBe(2);
    expect(r.env?.errors[0]?.got).toBe("constructor");
  });

  it("an unknown flag next to an unknown command still reports the command", async () => {
    const r = await sb.run(["nope", "--wat", "--json"]);
    expect(r.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", path: "argv", expected: "a command" });
  });

  it.each(Object.keys(COMMANDS))("%s prints one valid Envelope with --json, whatever the arguments are", async (name) => {
    const r = await sb.run([name, "--json"]);
    expect(r.env?.command).toBe(name);
    expect([0, 1, 2, 3, 4, 5]).toContain(r.exit);
    // Exit 5 is allowed only for commands that are still stubs: row 16's own commands must never crash.
    if (["init", "doctor", "report", "explain-code", "check"].includes(name)) {
      expect(r.exit).not.toBe(5);
      expect(r.env?.errors.map((e) => e.code)).not.toContain("E_INTERNAL");
    }
    expect(JSON.parse(r.out)).toEqual(r.env);
  });

  it("--lang accepts en and ja only", async () => {
    const r = await sb.run(["explain-code", "E_INTERNAL", "--lang", "fr", "--json"]);
    expect(r.exit).toBe(2);
    expect(r.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "fr", allowed: ["en", "ja"] });
  });
});

describe("exit codes", { timeout: 30_000 }, () => {
  it("a needs-only review exits 4, and 0 with --allow-needs", async () => {
    // Without the requirement's code link nothing fails (as in the slice test); only the missing account snapshot remains.
    const req = join(sb.repo, ".flareplan/inputs/requirements/no-double-booking.yaml");
    await writeFile(req, (await readFile(req, "utf8")).replace(/^links:\n {2}code: \[.*\]$/m, "links:\n  code: []"));
    const needs = await sb.run(["review", PROPOSAL, "--json"]);
    expect(needs.env?.results.filter((r) => typeof r === "object" && r !== null && "status" in r && (r as { status: string }).status === "fail")).toEqual([]);
    expect(needs.exit).toBe(4);
    expect(needs.env?.state).toBe("needs_input");
    expect((await sb.run(["review", PROPOSAL, "--allow-needs", "--json"])).exit).toBe(0);
  });

  it("a stale revision is a conflict: exit 3", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    const proposal = JSON.parse(await readFile(join(sb.repo, PROPOSAL), "utf8"));
    const decisions = (await sb.run(["check", "--full", "--json"])).env?.results[0] as { full_review: { decisions: { id: string }[] } };
    const id = decisions.full_review.decisions[0]!.id;
    await writeFile(join(sb.repo, PROPOSAL), JSON.stringify({ ...proposal, decision: { key: "booking-write-path", existing: id, expect_revision: digest("stale") } }));
    const r = await sb.run(["review", PROPOSAL, "--json"], "2026-12-06T10:05:00.000Z");
    expect(r.exit).toBe(3);
    expect(r.env?.errors[0]?.code).toBe("E_REVISION_CONFLICT");
  });
});

describe("check", { timeout: 30_000 }, () => {
  it("--changed lists only what was recomputed, but counts every result", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    const all = await sb.run(["check", "--json"], "2026-12-06T10:01:00.000Z");
    const changed = await sb.run(["check", "--changed", "--json"], "2026-12-06T10:02:00.000Z");
    expect(all.env!.results.length).toBeGreaterThan(0);
    expect(changed.env!.results).toEqual([]);
    expect(changed.exit).toBe(all.exit);
    expect(changed.env!.actions).toEqual(all.env!.actions);
    expect(changed.env!.summary).toContain(`showing 0 changed of ${all.env!.results.length}`);
  });

  it("--changed lists the recomputed results after a source edit, and its actions still match a full check", async () => {
    await sb.run(["review", PROPOSAL, "--json"]);
    await sb.run(["check", "--json"], "2026-12-06T10:01:00.000Z");
    const src = join(sb.repo, "src/booking.ts");
    await writeFile(src, `${await readFile(src, "utf8")}\n// edited\n`);
    const changed = await sb.run(["check", "--changed", "--json"], "2026-12-06T10:02:00.000Z");
    const full = await sb.run(["check", "--json"], "2026-12-06T10:03:00.000Z");
    const listed = changed.env!.results as { reused: boolean }[];
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((r) => r.reused === false)).toBe(true);
    expect(changed.env!.actions).toEqual(full.env!.actions);
  });
});

describe("init", { timeout: 30_000 }, () => {
  it("creates the layout, a template without raw IDs, and the registry entry; a second run changes nothing", async () => {
    const empty = await sandbox(null);
    try {
      const first = await empty.run(["init", "--json"]);
      expect(first.exit).toBe(0);
      expect(first.env?.results).toEqual([{ init: { created: true, project: "repo", state_root: ".flareplan" } }]);
      const yaml = await readFile(join(empty.repo, ".flareplan/flareplan.yaml"), "utf8");
      expect(yaml).toMatch(/^project: repo$/m);
      expect(yaml).not.toMatch(/[0-9a-f]{32}/);
      for (const dir of ["inputs/requirements", "inputs/proposals", "ledger/facts", "ledger/decisions", "ledger/impacts", "adr"]) {
        expect((await stat(join(empty.repo, ".flareplan", dir))).isDirectory()).toBe(true);
      }
      expect(await readFile(join(empty.repo, ".flareplan/.gitattributes"), "utf8")).toContain("ledger/events.jsonl merge=union");
      const registryPath = join(empty.base, "home/registry.json");
      const registry = JSON.parse(await readFile(registryPath, "utf8"));
      expect(registry.projects).toEqual([{ repo: empty.repo, project: "repo", account_label: "" }]);
      const again = await empty.run(["init", "--json"]);
      expect(again.env?.results).toEqual([{ init: { created: false, project: "repo", state_root: ".flareplan" } }]);
      expect(JSON.parse(await readFile(registryPath, "utf8"))).toEqual(registry);
      // The new state root works with the other commands and passes doctor.
      expect((await empty.run(["doctor", "--json"])).exit).toBe(0);
      expect((await empty.run(["check", "--json"])).env?.command).toBe("check");
    } finally {
      await empty.cleanup();
    }
  });

  it("registers the settings' account label and keeps an existing flareplan.yaml", async () => {
    const before = await readFile(join(sb.repo, ".flareplan/flareplan.yaml"), "utf8");
    const r = await sb.run(["init", "--json"]);
    expect(r.env?.results).toEqual([{ init: { created: false, project: "booking-app", state_root: ".flareplan" } }]);
    expect(await readFile(join(sb.repo, ".flareplan/flareplan.yaml"), "utf8")).toBe(before);
    expect(JSON.parse(await readFile(join(sb.base, "home/registry.json"), "utf8")).projects).toEqual([{ repo: sb.repo, project: "booking-app", account_label: "main" }]);
  });

  it("refuses a --project that differs from the existing flareplan.yaml, and never registers a non-key label", async () => {
    const other = await sb.run(["init", "--project", "other-app", "--json"]);
    expect(other.exit).toBe(2);
    expect(other.env?.errors[0]).toMatchObject({ code: "E_VALIDATION", got: "other-app" });
    expect((await sb.run(["init", "--project", "booking-app", "--json"])).exit).toBe(0);
    const yamlPath = join(sb.repo, ".flareplan/flareplan.yaml");
    await writeFile(yamlPath, (await readFile(yamlPath, "utf8")).replace(/account: main/g, "account: Some.Person@example.com"));
    const r = await sb.run(["init", "--json"]);
    const registry = JSON.parse(await readFile(join(sb.base, "home/registry.json"), "utf8"));
    expect(r.exit).toBe(0);
    expect(registry.projects[0].account_label).toBe("");
    expect(JSON.stringify(registry)).not.toContain("example.com");
  });

  it("rejects a bad --project and a --state-dir outside the repo and the home", async () => {
    const bad = await sb.run(["init", "--project", "Bad Key", "--json"]);
    expect(bad.exit).toBe(2);
    expect(bad.env?.errors[0]?.code).toBe("E_BAD_KEY");
    const outside = await sb.run(["init", "--state-dir", join(sb.base, "elsewhere"), "--json"]);
    expect(outside.exit).toBe(2);
    expect(outside.env?.errors[0]?.code).toBe("E_STATE_ROOT");
  });

  it("--state-dir under the home keeps the state outside the repository", async () => {
    const dir = join(sb.base, "home/states/booking");
    const r = await sb.run(["init", "--state-dir", dir, "--project", "booking-app", "--json"]);
    expect(r.exit).toBe(0);
    expect(await readFile(join(dir, "flareplan.yaml"), "utf8")).toContain("project: booking-app");
    // Inside the private home the modes follow spec section 6.1, so doctor is clean right after init.
    expect((await stat(dir)).mode & 0o077).toBe(0);
    expect((await stat(join(dir, "flareplan.yaml"))).mode & 0o077).toBe(0);
    const d = await sb.run(["doctor", "--state-dir", dir, "--json"]);
    expect(d.env?.results).toEqual([]);
    expect(d.exit).toBe(0);
  });

  it("parallel inits in different repos sharing one home keep every registry entry", async () => {
    const repos = await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const repo = join(sb.base, `par-${i}`);
        await mkdir(repo);
        return repo;
      }),
    );
    const results = await Promise.all(repos.map((cwd) => main(["init", "--json"], { cwd, now: NOW, exec: async () => { throw new Error("offline"); }, fetcher: async () => { throw new Error("offline"); }, stdout: () => {} })));
    expect(results).toEqual([0, 0, 0, 0, 0, 0]);
    const registry = JSON.parse(await readFile(join(sb.base, "home/registry.json"), "utf8"));
    expect(registry.projects.map((p: { repo: string }) => p.repo).sort()).toEqual([...repos].sort());
  });
});

describe("projectKeyFrom", { timeout: 30_000 }, () => {
  it("turns a directory name into a valid key", () => {
    expect(projectKeyFrom("My Repo_2!")).toBe("my-repo-2");
    expect(projectKeyFrom("a-b-c-d-e-f-g-h-i")).toBe("a-b-c-d-e-f-g");
    expect(projectKeyFrom("日本語")).toBe("project");
    expect(projectKeyFrom("x".repeat(100))).toBe("x".repeat(60));
  });
});
