import { spawn } from "node:child_process";
import type { ExecFn } from "./io.ts";

// A listing page is a few hundred KB at most; the cap keeps a runaway child from filling memory.
const MAX_BUFFER = 8 * 1024 * 1024;

/**
 * The real ExecFn (spec §8.2): no shell, stdin closed, and exactly the env the caller passes: never merged with
 * process.env, so an ambient CLOUDFLARE_API_TOKEN cannot reach cf. A timeout or an output over the cap kills the
 * child; the first resolves with `signal`, the second and a failed start reject (the caller keeps no error text).
 * Uses spawn rather than execFile because only spawn takes `stdio: "ignore"` for stdin.
 */
export const realExec: ExecFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], env: opts.env ?? {}, cwd: opts.cwd, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (f: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      f();
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BUFFER) {
        child.kill("SIGKILL");
        finish(() => reject(new Error("output_too_large")));
      } else into.push(chunk);
    };
    child.stdout.on("data", collect(out));
    child.stderr.on("data", collect(err));
    child.on("error", () => finish(() => reject(new Error("spawn_failed"))));
    child.on("close", (code, signal) =>
      finish(() => resolve({ stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), code, signal })),
    );
  });
