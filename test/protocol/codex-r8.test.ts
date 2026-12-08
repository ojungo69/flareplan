import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attest } from "../../src/protocol/attest.ts";
import { fakeRunner, NOW, sandbox, seedDecision, writeUserConfig, type Sandbox } from "./helpers-15b.ts";

describe("Codex round-8 findings: R8-6 nodejs --test runner detection in attest", () => {
  let s: Sandbox;
  beforeEach(async () => {
    s = await sandbox();
  });
  afterEach(() => s.cleanup());

  it.each([
    ["nodejs --test", ["nodejs", "--test"]],
    ["/usr/bin/nodejs --test --report-dir reports", ["/usr/bin/nodejs", "--test", "--report-dir", "reports"]],
    ["NODEJS.EXE --test", ["NODEJS.EXE", "--test"]],
  ])("R8-6 treats direct %s as the Node summary runner rather than Vitest", async (_label, argv) => {
    await writeUserConfig(s, { custom: argv });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "node-pass", control: "node-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: NOW, allowRemote: [], exec });
    expect(out.reason).toBeNull();
    expect(out.obligation.status).toBe("passed");
    expect(calls[0]!.args).not.toContain("--reporter=json");
  });

  it("keeps nodejs wrapper/script invocations failing closed off the Node summary path", async () => {
    await writeUserConfig(s, { custom: ["nodejs", "script.js", "--test"] });
    const { obligation } = await seedDecision(s, { runner: "custom", file: "test/pass.test.mjs" });
    const calls: NonNullable<Parameters<typeof fakeRunner>[1]> = [];
    const exec = fakeRunner({ main: "vitest-pass", control: "vitest-fail" }, calls);
    const out = await attest(await s.root(), obligation.id, { now: NOW, allowRemote: [], exec });
    expect(out.reason).toBeNull();
    expect(calls[0]!.args).toContain("--reporter=json");
  });
});
