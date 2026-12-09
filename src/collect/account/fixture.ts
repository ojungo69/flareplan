import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ExecFn } from "../../core/io.ts";
import { type CfOptions, cfTransport } from "./cf.ts";
import type { Transport } from "./transport.ts";

const readOr = (path: string, fallback: string) => readFile(path, "utf8").catch(() => fallback);

/**
 * Replays recorded cf runs (fixtures/cf layout: argv.json, stdout.json, stderr.txt, exit.txt or signal.txt) by
 * exact argv; an unrecorded argv answers exit 1 with empty output, like evals/dev/harness.ts.
 */
export function replayExec(dir: string): ExecFn {
  return async (_file, args) => {
    for (const name of await readdir(dir, { recursive: true })) {
      if (basename(name) !== "argv.json" || !isDeepStrictEqual(JSON.parse(await readFile(join(dir, name), "utf8")), args)) continue;
      const hit = join(dir, dirname(name));
      const signal = (await readOr(join(hit, "signal.txt"), "")).trim();
      return {
        stdout: await readOr(join(hit, "stdout.json"), ""),
        stderr: await readOr(join(hit, "stderr.txt"), ""),
        code: signal ? null : Number((await readOr(join(hit, "exit.txt"), "1")).trim()),
        signal: signal || null,
      };
    }
    return { stdout: "", stderr: "", code: 1, signal: null };
  };
}

/**
 * Recorded runs read through the same strict parser as cf, so a fixture can never be more complete than cf.
 * Nothing runs, so the fixture directory stands in for cf's private working directory.
 */
export function fixtureTransport(dir: string, opts: Omit<CfOptions, "cfPath" | "cwd"> = {}): Transport {
  return { ...cfTransport(replayExec(dir), { ...opts, cwd: resolve(dir) }), kind: "fixture" };
}
