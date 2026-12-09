import { spawn } from "node:child_process";
import type { ExecFn } from "./io.ts";

// A listing page is a few hundred KB at most; the cap keeps a runaway child from filling memory.
const MAX_BUFFER = 8 * 1024 * 1024;

// A detached child is outside the terminal's foreground group, so Ctrl-C would orphan it. Track live groups and
// kill them when this process exits or gets SIGINT/SIGTERM.
const live = new Set<number>();
let hooked = false;
function killAll() {
  for (const pid of live) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
}
function hook() {
  if (hooked) return;
  hooked = true;
  process.on("exit", killAll);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      killAll();
      process.kill(process.pid, sig); // the handler is gone after once(), so this takes the default exit
    });
  }
}

/**
 * The real ExecFn (spec §8.2): no shell, stdin closed, and exactly the env the caller passes: never merged with
 * process.env, so an ambient CLOUDFLARE_API_TOKEN cannot reach cf. A timeout or an output over the cap kills the
 * child; the first resolves with `signal`, the second and a failed start reject (the caller keeps no error text).
 * Uses spawn rather than execFile because only spawn takes `stdio: "ignore"` for stdin.
 */
export const realExec: ExecFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    // detached: the child leads its own process group, so a timeout can kill grandchildren that inherited the pipes.
    const child = spawn(file, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], env: opts.env ?? {}, cwd: opts.cwd, windowsHide: true, detached: true });
    if (child.pid !== undefined) {
      hook();
      live.add(child.pid);
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let settled = false;
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const finish = (f: () => void) => {
      if (settled) return;
      settled = true;
      if (child.pid !== undefined) live.delete(child.pid);
      clearTimeout(timer);
      f();
    };
    const result = (code: number | null, signal: NodeJS.Signals | null) => ({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), code, signal });
    // The timer settles the call itself: waiting for "close" would wait for every holder of the pipes.
    const timer = setTimeout(() => {
      killGroup();
      finish(() => resolve(result(null, "SIGKILL")));
    }, opts.timeoutMs);
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BUFFER) {
        killGroup();
        finish(() => reject(new Error("output_too_large")));
      } else into.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    child.on("error", () => finish(() => reject(new Error("spawn_failed"))));
    child.on("close", (code, signal) => finish(() => resolve(result(code, signal))));
  });
