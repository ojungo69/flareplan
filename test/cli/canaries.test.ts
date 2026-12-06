import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCase, runCase } from "../../evals/dev/harness.ts";

const DEV = fileURLToPath(new URL("../../evals/dev", import.meta.url));
const CANARIES = ["FLAREPLAN_CANARY_TOKEN_0001", "00000000000000000000000000000001"];

// Read-only use of the dev harness: the cases run in temp copies, and only what they printed and wrote is scanned.
describe("planted canaries", () => {
  it("appear in no output and no written file of any dev case that runs", async () => {
    const dirs = (await readdir(DEV, { withFileTypes: true })).filter((e) => e.isDirectory() && /^\d\d-/.test(e.name)).map((e) => join(DEV, e.name));
    let scanned = 0;
    let withFiles = 0;
    for (const dir of dirs) {
      const c = await loadCase(dir);
      if (c.red) continue; // a red case may not run yet
      const run = await runCase(dir, c);
      for (const t of [...run.stdout.map((text, i) => ({ path: `${c.id} stdout ${i + 1}`, text })), ...run.written]) {
        for (const canary of CANARIES) expect(t.text.includes(canary), `${canary} in ${t.path}`).toBe(false);
        scanned++;
      }
      if (run.written.length > 0) withFiles++;
    }
    // Control: the scan really covered outputs and written files.
    expect(scanned).toBeGreaterThan(20);
    expect(withFiles).toBeGreaterThan(5);
  }, 60_000);
});
