import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { type ExecCall, fakeRunner, run, RUNNERS, sandbox, seedDecision, writeUserConfig } from "./helpers-15b.ts";

it("checks that Vitest actually loads the reviewed file when two config names coincide", async () => {
  const s = await sandbox();
  try {
    const root = "suite/tests";
    const selected = join(s.repo, root, "chosen.mjs");
    const other = join(s.repo, "suite/chosen.mjs");
    await mkdir(join(s.repo, root), { recursive: true });
    await writeFile(selected, "export default { test: { globals: true } };");
    await writeFile(other, "export default { test: { globals: false } };");
    const { obligation } = await seedDecision(s, {
      file: "suite/tests/probe.test.js",
      testText: 'test("uses reviewed globals", () => expect(1).toBe(1));',
    });
    await writeUserConfig(s, { vitest: [...RUNNERS.vitest, "--root", root, "--config", "./chosen.mjs"] });
    const calls: ExecCall[] = [];
    const checked = await run(s, ["attest", obligation.id], fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls));
    expect(checked.exit).toBe(0);
    const args = calls[0]!.args;
    const config = args[args.indexOf("--config") + 1]!;
    expect(config).toBe(selected);

    // These two configs and the probe are authored above. Only the reviewed root and config are replayed.
    const vitest = join(import.meta.dirname, "../../node_modules/vitest/vitest.mjs");
    const probe = (choice: string) => spawnSync(process.execPath, [
      vitest, "run", "--root", root, "--config", choice, "--maxWorkers=1", "probe.test.js",
    ], { cwd: s.repo, env: { HOME: s.home, CI: "true" }, encoding: "utf8", timeout: 45_000 });
    expect(probe(config).status).toBe(0);
    const control = probe(other);
    expect(control.status).toBe(1);
    expect(control.stdout + control.stderr).toContain("test is not defined");
  } finally {
    await s.cleanup();
  }
}, 120_000);
