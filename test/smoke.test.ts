import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { VERSION } from "../src/core/output.ts";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

describe("cli smoke", () => {
  it("prints the version as JSON and exits 0", () => {
    // process.execPath avoids version-manager shims resolving a different node.
    const r = spawnSync(process.execPath, ["src/cli.ts", "--version"], { cwd: repoRoot, encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ flareplan: VERSION });
  });
});
