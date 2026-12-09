import { cp, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../../src/cli.ts";
import type { CommandContext } from "../../src/commands/context.ts";
import { Envelope } from "../../src/core/schema/actions.ts";

export const BOOKING_KV = fileURLToPath(new URL("../../fixtures/workers/booking-kv", import.meta.url));
export const PROPOSAL = ".flareplan/inputs/proposals/booking-write-path.json";
export const NOW = "2026-12-06T10:00:00.000Z";

export interface Sandbox {
  base: string;
  repo: string;
  /** Runs one CLI invocation through main() with offline fakes; `env` is parsed only when --json is given. */
  run(argv: string[], now?: string): Promise<{ exit: number; out: string; env: Envelope | null }>;
  cleanup(): Promise<void>;
}

/** A temp dir with its own FLAREPLAN_HOME. `copy` is a fixture repo copied to <base>/repo; null makes an empty repo. */
export async function sandbox(copy: string | null): Promise<Sandbox> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "fp-cli-")));
  const repo = join(base, "repo");
  const saved = process.env.FLAREPLAN_HOME;
  process.env.FLAREPLAN_HOME = join(base, "home");
  if (copy) await cp(copy, repo, { recursive: true });
  else await mkdir(repo);
  return {
    base,
    repo,
    async run(argv, now = NOW) {
      let out = "";
      const ctx: CommandContext = {
        cwd: repo,
        now,
        exec: async () => {
          throw new Error("offline");
        },
        fetcher: async () => {
          throw new Error("offline");
        },
        stdout: (s) => (out += s),
      };
      const exit = await main(argv, ctx);
      return { exit, out, env: argv.includes("--json") ? Envelope.parse(JSON.parse(out)) : null };
    },
    async cleanup() {
      process.env.FLAREPLAN_HOME = saved;
      await rm(base, { recursive: true, force: true });
    },
  };
}
