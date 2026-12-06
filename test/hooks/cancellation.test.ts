import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { trustRepo } from "../../src/commands/trust.ts";
import { hook } from "../../src/hooks/run.ts";
import { NOW, sandbox } from "../protocol/helpers-15b.ts";

vi.mock("node:child_process", async (original) => {
  const real = await original<typeof import("node:child_process")>();
  return { ...real, spawn: vi.fn(real.spawn) };
});

it("kills the active parser at the SessionStart deadline", async () => {
  const s = await sandbox();
  const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  let child: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await trustRepo(await s.root());
    const { promise: started, resolve: parserStarted } = Promise.withResolvers<void>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.mocked(spawn).mockImplementationOnce((_file, _args, opts) => {
      // Stand in for a parser stuck in native code. No files from the project are executed.
      child = real.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], opts);
      exited = once(child, "exit");
      parserStarted();
      return child;
    });
    const input = Readable.from([JSON.stringify({ hook_event_name: "SessionStart", cwd: s.repo })]);
    const output = hook(input, { now: NOW, deadlineMs: 1000 });
    await started;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await output).toBe("");
    vi.useRealTimers();
    const timeout = new Promise((done) => { timer = setTimeout(() => done("still running"), 1000); });
    expect(await Promise.race([exited!, timeout])).toEqual([null, "SIGKILL"]);
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    clearTimeout(timer);
    child?.kill("SIGKILL");
    await exited;
    vi.mocked(spawn).mockReset();
    await s.cleanup();
  }
});
