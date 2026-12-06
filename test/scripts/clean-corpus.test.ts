import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../scripts/clean-corpus.sh", import.meta.url));

describe("scripts/clean-corpus.sh", () => {
  it("exits non-zero, and says which step, when a template's init fails", async () => {
    const bin = await mkdtemp(join(tmpdir(), "fp-corpus-"));
    try {
      await writeFile(join(bin, "node"), "#!/bin/sh\nexit 3\n");
      await chmod(join(bin, "node"), 0o755);
      const r = spawnSync("zsh", [SCRIPT], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/clean-corpus: init of .+ failed/);
      expect(r.stdout).toBe("");
    } finally {
      await rm(bin, { recursive: true, force: true });
    }
  });
});
