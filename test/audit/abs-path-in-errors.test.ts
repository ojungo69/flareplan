import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { run, sandbox } from "../protocol/helpers-15b.ts";

vi.setConfig({ testTimeout: 60_000 });

// Audit: paths.ts readFileCapped/openReadableFile put the absolute path they were given into the error (`path`), and
// loadRequirements (engine.ts readInput) passes it on unwrapped, so a committed oversized input file makes every
// command print the checkout's absolute location. A repository normally lives under the user's home directory, so
// that path names the user; output.ts redactOutput does not remove home paths.
it.each([["check"], ["next"]])("%s names an oversized input without the absolute path of the checkout", async (command) => {
  const s = await sandbox("booking-kv");
  try {
    // Over engine.ts MAX_INPUT_BYTES: a file a pull request can add.
    await writeFile(join(s.repo, ".flareplan/inputs/requirements/huge.yaml"), `key: huge\n# ${"x".repeat(2 * 1024 * 1024)}\n`);
    const { raw, env } = await run(s, [command]);
    expect(env.errors.map((e) => e.got)).toContain("too_large");
    expect(raw).not.toContain(s.repo);
  } finally {
    await s.cleanup();
  }
});

it("shows a path relative to the working directory, under ~ in the home directory, and leaves other paths as they are", async () => {
  const { shownPath } = await import("../../src/commands/context.ts");
  const cwds = ["/work/repo", "/private/work/repo"];
  expect(shownPath("/work/repo/.flareplan/inputs/x.yaml", cwds, "/home/u")).toBe(".flareplan/inputs/x.yaml");
  expect(shownPath("/private/work/repo/wrangler.jsonc", cwds, "/home/u")).toBe("wrangler.jsonc");
  expect(shownPath("/work/repo", cwds, "/home/u")).toBe(".");
  expect(shownPath("/work/repository-other/a", cwds, "/home/u")).toBe("/work/repository-other/a");
  expect(shownPath("/home/u/.flareplan/state/x.json", cwds, "/home/u")).toBe("~/.flareplan/state/x.json");
  // JSON pointers and labels start with neither base.
  expect(shownPath("/links/code (inputs/requirements/a.yaml:3:5)", cwds, "/home/u")).toBe("/links/code (inputs/requirements/a.yaml:3:5)");
  expect(shownPath("argv", cwds, "/home/u")).toBe("argv");
  // The root directory is never a base: every absolute path starts with it, a JSON pointer included.
  expect(shownPath("/links/code", ["/"], "/home/u")).toBe("/links/code");
  expect(shownPath("/home/u/repo/a.json", ["/"], "/home/u")).toBe("~/repo/a.json");
});
