import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION } from "../../src/core/output.ts";

const LAUNCHER = fileURLToPath(new URL("../../plugin/scripts/flareplan", import.meta.url));
const run = (launcher: string) => spawnSync("sh", [launcher, "--version"], { encoding: "utf8", env: { ...process.env, PATH: `${join(process.execPath, "..")}:/usr/bin:/bin` } });

describe("the launcher plugin/scripts/flareplan", () => {
  it("runs the CLI of the checkout it lives in", () => {
    const r = run(LAUNCHER);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ flareplan: VERSION });
  });

  // A marketplace install from the git repository copies only plugin/: no CLI is beside it.
  it("says how to install the CLI, and exits 127, when none is beside the plugin", async () => {
    const base = await mkdtemp(join(tmpdir(), "fp-launcher-"));
    try {
      await mkdir(join(base, "plugin", "scripts"), { recursive: true });
      const copy = join(base, "plugin", "scripts", "flareplan");
      await copyFile(LAUNCHER, copy);
      const r = run(copy);
      expect(r.status).toBe(127);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("a FlarePlan source checkout");
      expect(r.stderr).toContain("--claude-hooks");
      expect(r.stderr).toContain("claude --plugin-dir");
      // It never prints where it looked: that path is under the user's home.
      expect(r.stderr).not.toContain(base);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
