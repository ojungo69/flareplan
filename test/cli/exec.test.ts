import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realExec } from "../../src/core/exec.ts";

let dir: string;
const saved = process.env.CLOUDFLARE_API_TOKEN;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fp-exec-"));
});
afterEach(async () => {
  if (saved === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
  else process.env.CLOUDFLARE_API_TOKEN = saved;
  await rm(dir, { recursive: true, force: true });
});

async function script(body: string): Promise<string> {
  const path = join(dir, "s.mjs");
  await writeFile(path, body);
  return path;
}

describe("realExec", () => {
  it("passes the given env as is: an ambient CLOUDFLARE_API_TOKEN never reaches the child", async () => {
    process.env.CLOUDFLARE_API_TOKEN = "fake-token-for-test";
    const s = await script("process.stdout.write(JSON.stringify(Object.keys(process.env)));");
    const r = await realExec(process.execPath, [s], { timeoutMs: 10_000, env: { ONLY_THIS: "1" } });
    expect(r.code).toBe(0);
    const keys = JSON.parse(r.stdout) as string[];
    expect(keys).toContain("ONLY_THIS");
    expect(keys).not.toContain("CLOUDFLARE_API_TOKEN");
    // Without an env nothing is inherited either.
    const bare = await realExec(process.execPath, [s], { timeoutMs: 10_000 });
    expect(JSON.parse(bare.stdout)).not.toContain("CLOUDFLARE_API_TOKEN");
  });

  it("returns stdout, stderr and the exit code, and closes stdin", async () => {
    const s = await script("process.stdin.on('end', () => { process.stdout.write('out'); process.stderr.write('err'); process.exit(3); }); process.stdin.resume();");
    expect(await realExec(process.execPath, [s], { timeoutMs: 10_000, env: {} })).toEqual({ stdout: "out", stderr: "err", code: 3, signal: null });
  });

  it("kills a child that outlives the timeout and reports the signal", async () => {
    const s = await script("setInterval(() => {}, 1000);");
    const r = await realExec(process.execPath, [s], { timeoutMs: 300, env: {} });
    expect(r.code).toBeNull();
    expect(r.signal).toBe("SIGKILL");
  });

  it("settles at the timeout even when a grandchild keeps the pipes open, and kills the whole group", async () => {
    const s = await script(
      "import { spawn } from 'node:child_process';" +
        "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });" +
        "process.stdout.write(String(g.pid)); setInterval(() => {}, 1000);",
    );
    const started = Date.now();
    const r = await realExec(process.execPath, [s], { timeoutMs: 300, env: {} });
    expect(Date.now() - started).toBeLessThan(800);
    expect(r.signal).toBe("SIGKILL");
    const grandchild = Number(r.stdout);
    await new Promise((res) => setTimeout(res, 100));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });

  it("rejects when the output passes the cap, and when the program cannot start", async () => {
    const s = await script("const b = Buffer.alloc(1024 * 1024, 97); for (let i = 0; i < 12; i++) process.stdout.write(b);");
    await expect(realExec(process.execPath, [s], { timeoutMs: 10_000, env: {} })).rejects.toThrow("output_too_large");
    await expect(realExec(join(dir, "no-such-program"), [], { timeoutMs: 10_000, env: {} })).rejects.toThrow("spawn_failed");
  });

  it("does not use a shell: metacharacters in an argument stay literal", async () => {
    const s = await script("process.stdout.write(process.argv[2]);");
    const r = await realExec(process.execPath, [s, "a; echo injected $(id)"], { timeoutMs: 10_000, env: {} });
    expect(r.stdout).toBe("a; echo injected $(id)");
  });
});
