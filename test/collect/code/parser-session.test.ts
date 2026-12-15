import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfig, parseSources, parserCancellation, type SourceFile, withParserSession } from "../../../src/collect/code/scan.ts";
import { buildCodeSnapshot } from "../../../src/collect/code/snapshot.ts";

const file = (path: string, text: string): SourceFile => ({ path, text, lang: "ts" });
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function createFakePersistentWorker(): string {
  const dir = makeTempDir("fp-fake-persistent-");
  const workerFile = join(dir, "worker.mjs");
  writeFileSync(
    workerFile,
    `
process.stdout.on("error", () => process.exit(1));

async function writeLine(line) {
  if (!process.stdout.write(line + "\\n")) {
    await new Promise((resolve) => process.stdout.once("drain", resolve));
  }
}

async function handle(request, persistent) {
  const items = request.mode === "config" ? [request.file] : request.files;
  for (const item of items) {
    if (item.text.includes("CRASH")) process.exit(70);
    if (item.text.includes("HANG")) {
      setInterval(() => {}, 60_000);
      await new Promise(() => {});
    }
    if (item.text.includes("OVERFLOW")) {
      const chunk = "x".repeat(1024 * 1024);
      for (let i = 0; i < 66; i++) {
        await writeLine(JSON.stringify({ path: item.path, noise: chunk }));
      }
    }
    const imports = item.text.includes("ENV") ? Object.keys(process.env).sort() : [];
    const result =
      request.mode === "config"
        ? { ok: true, value: {}, dynamic: [], lines: {} }
        : { path: item.path, ok: true, imports, facts: [] };
    await writeLine(JSON.stringify(result));
  }
  if (persistent) {
    await writeLine(JSON.stringify({ done: true, id: request.id }));
  }
}

process.stdin.setEncoding("utf8");
if (process.argv.includes("--persistent")) {
  let buf = "";
  for await (const chunk of process.stdin) {
    buf += chunk;
    let nl = buf.indexOf("\\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) await handle(JSON.parse(line), true);
      nl = buf.indexOf("\\n");
    }
  }
} else {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  await handle(JSON.parse(input), false);
}
`,
  );
  return workerFile;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe("persistent parser session", () => {
  it("spawns at most one parser child across config, multi-level BFS, and .d.ts scanning", async () => {
    const repo = makeTempDir("fp-session-multi-");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(
      join(repo, "cloudflare.config.ts"),
      [
        'import { defineConfig } from "cf/config";',
        "export default defineConfig({",
        '  name: "deep-worker",',
        '  main: "src/index.ts",',
        '  compatibility_date: "2026-11-01",',
        '  kv_namespaces: [{ binding: "KV", id: "0000000000000000000000000000a001" }],',
        "});",
      ].join("\n"),
    );
    writeFileSync(join(repo, "src", "index.ts"), 'import { step1 } from "./step1.ts";\nexport default { fetch(_r: Request, env: Env) { return step1(env); } };\n');
    writeFileSync(join(repo, "src", "step1.ts"), 'import { step2 } from "./step2.ts";\nexport function step1(env: Env) { return step2(env); }\n');
    writeFileSync(join(repo, "src", "step2.ts"), 'import { step3 } from "./step3.ts";\nexport function step2(env: Env) { return step3(env); }\n');
    writeFileSync(join(repo, "src", "step3.ts"), 'export async function step3(env: Env) { return env.KV.get("k"); }\n');
    writeFileSync(join(repo, "src", "env.d.ts"), "interface Env { KV: KVNamespace; API_TOKEN: string; }\n");

    const spawns: { worker: string; persistent: boolean; pid?: number }[] = [];
    const snap = await withParserSession(
      () => buildCodeSnapshot(repo, { project: "deep-worker" }, "2026-12-12T00:00:00Z"),
      { onSpawn: (info) => spawns.push(info) },
    );

    expect(spawns).toHaveLength(1);
    expect(spawns[0]?.persistent).toBe(true);
    expect(snap.config?.environments[0]?.worker_name).toBe("deep-worker");
    expect(snap.facts.some((f) => f.key === "kv.op:src/step3.ts#step3")).toBe(true);
    expect(snap.secret_names.map((s) => s.name)).toContain("API_TOKEN");
    expect(spawns[0]?.pid).toBeTypeOf("number");
    expect(isProcessAlive(spawns[0]!.pid!)).toBe(false);
  });

  it("gives the persistent child only PATH and NAPI_RS_ENFORCE_VERSION_CHECK", async () => {
    const worker = createFakePersistentWorker();
    process.env.FLAREPLAN_SESSION_CANARY = "must-not-leak";
    try {
      const spawns: { worker: string; persistent: boolean; pid?: number }[] = [];
      const res = await withParserSession(
        async () => {
          const cfg = await parseConfig({ path: "cloudflare.config.ts", text: "export default {};\n" }, { timeoutMs: 10_000, worker });
          const [r] = await parseSources([file("a.ts", "ENV")], { timeoutMs: 10_000, worker });
          return { cfg, r };
        },
        { persistentWorker: worker, onSpawn: (info) => spawns.push(info) },
      );
      expect(spawns).toHaveLength(1);
      expect(spawns[0]?.persistent).toBe(true);
      expect(res.cfg.ok).toBe(true);
      expect(res.r?.imports.filter((k) => !k.startsWith("__CF_"))).toEqual(["NAPI_RS_ENFORCE_VERSION_CHECK", "PATH"]);
      expect(isProcessAlive(spawns[0]!.pid!)).toBe(false);
    } finally {
      delete process.env.FLAREPLAN_SESSION_CANARY;
    }
  });

  it("recovers from a mid-session crash, preserves prior valid lines, retries solo, and leaves zero lingering processes", async () => {
    const worker = createFakePersistentWorker();
    const spawns: { worker: string; persistent: boolean; pid?: number }[] = [];
    const results = await withParserSession(
      async () => {
        const first = await parseSources([file("first.ts", "ok")], { timeoutMs: 10_000, worker });
        const second = await parseSources([file("a.ts", "ok"), file("b.ts", "CRASH"), file("c.ts", "ok")], { timeoutMs: 10_000, worker });
        const third = await parseSources([file("after.ts", "ok")], { timeoutMs: 10_000, worker });
        return { first, second, third };
      },
      { persistentWorker: worker, onSpawn: (info) => spawns.push(info) },
    );

    expect(results.first.map((f) => [f.path, f.ok, f.reason])).toEqual([["first.ts", true, undefined]]);
    expect(results.second.map((f) => [f.path, f.ok, f.reason])).toEqual([
      ["a.ts", true, undefined],
      ["b.ts", false, "parser_crash"],
      ["c.ts", true, undefined],
    ]);
    expect(results.third.map((f) => [f.path, f.ok, f.reason])).toEqual([["after.ts", true, undefined]]);
    // 1 initial persistent child + 2 isolated solo retries (b.ts, c.ts) + 1 fresh persistent child for third request
    expect(spawns.filter((s) => s.persistent)).toHaveLength(2);
    expect(spawns.filter((s) => !s.persistent)).toHaveLength(2);
    for (const s of spawns) {
      expect(isProcessAlive(s.pid!)).toBe(false);
    }
  });

  it("kills a hanging persistent child on timeout, preserves prior valid lines, and isolates the hanging file", async () => {
    const worker = createFakePersistentWorker();
    const spawns: { worker: string; persistent: boolean; pid?: number }[] = [];
    const results = await withParserSession(
      async () => {
        const first = await parseSources([file("ok1.ts", "ok")], { timeoutMs: 5_000, worker });
        const second = await parseSources([file("a.ts", "ok"), file("h.ts", "HANG")], { timeoutMs: 400, worker });
        return { first, second };
      },
      { persistentWorker: worker, onSpawn: (info) => spawns.push(info) },
    );

    expect(results.first[0]?.ok).toBe(true);
    expect(results.second.map((f) => [f.path, f.ok, f.reason])).toEqual([
      ["a.ts", true, undefined],
      ["h.ts", false, "timeout"],
    ]);
    for (const s of spawns) {
      expect(isProcessAlive(s.pid!)).toBe(false);
    }
  });

  it("kills a persistent child exceeding MAX_OUTPUT_BYTES, preserves prior valid lines, and isolates the overflowing file", async () => {
    const worker = createFakePersistentWorker();
    const spawns: { worker: string; persistent: boolean; pid?: number }[] = [];
    const results = await withParserSession(
      async () => {
        const first = await parseSources([file("ok1.ts", "ok")], { timeoutMs: 20_000, worker });
        const second = await parseSources([file("a.ts", "ok"), file("big.ts", "OVERFLOW"), file("c.ts", "ok")], { timeoutMs: 20_000, worker });
        return { first, second };
      },
      { persistentWorker: worker, onSpawn: (info) => spawns.push(info) },
    );

    expect(results.first[0]?.ok).toBe(true);
    expect(results.second.map((f) => [f.path, f.ok, f.reason])).toEqual([
      ["a.ts", true, undefined],
      ["big.ts", false, "parser_crash"],
      ["c.ts", true, undefined],
    ]);
    for (const s of spawns) {
      expect(isProcessAlive(s.pid!)).toBe(false);
    }
  });

  it("kills the persistent child immediately on parserCancellation abort (in-flight and idle)", async () => {
    const worker = createFakePersistentWorker();

    // Case 1: in-flight abort
    const inFlightSpawns: { worker: string; persistent: boolean; pid?: number }[] = [];
    const c1 = new AbortController();
    const t1 = setTimeout(() => c1.abort(new Error("deadline")), 150);
    await expect(
      parserCancellation.run(c1.signal, () =>
        withParserSession(
          async () => {
            await parseSources([file("ok.ts", "ok")], { timeoutMs: 10_000, worker });
            return parseSources([file("a.ts", "ok"), file("h.ts", "HANG")], { timeoutMs: 10_000, worker });
          },
          { persistentWorker: worker, onSpawn: (info) => inFlightSpawns.push(info) },
        ),
      ),
    ).rejects.toThrow("deadline");
    clearTimeout(t1);
    expect(inFlightSpawns).toHaveLength(1);
    expect(isProcessAlive(inFlightSpawns[0]!.pid!)).toBe(false);

    // Case 2: idle abort between requests
    const idleSpawns: { worker: string; persistent: boolean; pid?: number }[] = [];
    const c2 = new AbortController();
    await expect(
      parserCancellation.run(c2.signal, () =>
        withParserSession(
          async () => {
            await parseSources([file("ok.ts", "ok")], { timeoutMs: 10_000, worker });
            c2.abort(new Error("idle-deadline"));
            return parseSources([file("next.ts", "ok")], { timeoutMs: 10_000, worker });
          },
          { persistentWorker: worker, onSpawn: (info) => idleSpawns.push(info) },
        ),
      ),
    ).rejects.toThrow("idle-deadline");
    expect(idleSpawns).toHaveLength(1);
    expect(isProcessAlive(idleSpawns[0]!.pid!)).toBe(false);
  });
});
