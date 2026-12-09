import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadCase, runCase } from "../../evals/dev/harness.ts";
import { BOOKING_KV, PROPOSAL, sandbox } from "./helpers.ts";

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

// The dev cases never run init, doctor, report or check --full, so run them here on a repo that holds both canaries.
describe("planted canaries and the commands no dev case runs", () => {
  it("appear in no stdout and no file under the state root or the home", async () => {
    const sb = await sandbox(BOOKING_KV);
    try {
      await cp(join(DEV, "06-env-resource-mapping/overlay/wrangler.jsonc"), join(sb.repo, "wrangler.jsonc"));
      const outs: string[] = [];
      for (const argv of [["init"], ["review", PROPOSAL], ["doctor"], ["check", "--full"], ["report", "--format", "json"], ["report", "--format", "html"], ["report", "--lang", "ja"], ["explain-code", "E_INTERNAL"]]) {
        for (const extra of [[], ["--json"]]) outs.push((await sb.run([...argv, ...extra])).out);
      }
      for (const out of outs) for (const canary of CANARIES) expect(out.includes(canary)).toBe(false);
      let files = 0;
      for (const base of [join(sb.repo, ".flareplan"), join(sb.base, "home")]) {
        for (const name of await readdir(base, { recursive: true, withFileTypes: true })) {
          if (!name.isFile()) continue;
          const text = await readFile(join(name.parentPath, name.name), "utf8");
          for (const canary of CANARIES) expect(text.includes(canary), `${canary} in ${name.name}`).toBe(false);
          files++;
        }
      }
      expect(files).toBeGreaterThan(5);
    } finally {
      await sb.cleanup();
    }
  }, 60_000);
});
