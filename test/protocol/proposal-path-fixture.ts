import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "../../src/commands/index.ts";
import { FlareplanError } from "../../src/core/errors.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { type Envelope, Envelope as EnvelopeSchema } from "../../src/core/schema/actions.ts";

export const T1 = "2026-12-06T10:00:00.000Z";

/** A temp copy of a fixture Worker (already initialized: it has .flareplan/flareplan.yaml) with its own FLAREPLAN_HOME. */
export interface TempRepo {
  base: string;
  repo: string;
  root: StateRoot;
  /** Runs a CLI command in process with --json and returns the exit code and the parsed envelope. */
  run(argv: string[], now?: string): Promise<{ exit: number; env: Envelope; out: string }>;
  done(): Promise<void>;
}

export async function tempRepo(fixture = "booking-kv"): Promise<TempRepo> {
  const saved = process.env.FLAREPLAN_HOME;
  const base = await realpath(await mkdtemp(join(tmpdir(), "fp-protocol-")));
  process.env.FLAREPLAN_HOME = join(base, "home");
  const repo = join(base, "repo");
  await cp(fileURLToPath(new URL(`../../fixtures/workers/${fixture}`, import.meta.url)), repo, { recursive: true });
  const offline = {
    exec: async () => {
      throw new Error("protocol tests never run cf");
    },
    fetcher: async () => {
      throw new Error("protocol tests never fetch");
    },
  };
  return {
    base,
    repo,
    root: await resolveStateRoot({ repo }),
    async run(argv, now = T1) {
      const [name, ...rest] = argv;
      let out = "";
      const exit = await COMMANDS[name!]!([...rest, "--json"], { cwd: repo, now, ...offline, stdout: (s) => (out += s) });
      return { exit, env: EnvelopeSchema.parse(JSON.parse(out)), out };
    },
    async done() {
      process.env.FLAREPLAN_HOME = saved;
      await rm(base, { recursive: true, force: true });
    },
  };
}

export async function rejects(p: Promise<unknown>): Promise<FlareplanError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof FlareplanError) return e;
    throw e;
  }
  throw new Error("expected a FlareplanError");
}
