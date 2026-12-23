import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { main } from "../main.ts";
import { httpFetcher } from "../collect/sources/fetcher.ts";
import { type Command, type CommandContext, type CommandOutput, runCommand } from "../commands/context.ts";
import { FlareplanError } from "../core/errors.ts";
import { buildEnvelope, printEnvelope } from "../core/output.ts";
import { resolveStateRoot, type StateRoot } from "../core/paths.ts";
import { inPinnedRepo, type PinnedRepo } from "../core/pinned-repo.ts";
import type { Envelope } from "../core/schema/actions.ts";

export interface McpOptions {
  repo?: PinnedRepo;
  adviceOnly?: boolean;
  allowNetwork: boolean;
}

async function pinRepo(arg: string): Promise<PinnedRepo> {
  const path = await realpath(resolve(arg));
  const info = await stat(path, { bigint: true });
  if (!info.isDirectory()) throw new Error("Invalid repository");
  return { path, dev: info.dev, ino: info.ino };
}

export async function startupOptions(argv: string[]): Promise<McpOptions> {
  let repoArg: string | undefined;
  let adviceOnly = false;
  let allowNetwork = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--allow-network" && !allowNetwork) {
      allowNetwork = true;
    } else if ((flag === "--repo" || flag === "--advice-repo") && repoArg === undefined) {
      adviceOnly = flag === "--advice-repo";
      const arg = argv[++i];
      if (!arg || arg.startsWith("--")) throw new Error("Invalid repository option");
      repoArg = arg;
    } else {
      throw new Error("Unknown or repeated option");
    }
  }
  const repo = repoArg === undefined ? undefined : await pinRepo(repoArg);
  return { repo, allowNetwork, ...(adviceOnly ? { adviceOnly } : {}) };
}

const denied = (): Promise<never> =>
  Promise.reject(new FlareplanError("E_NOT_ALLOWED", { expected: "an operation enabled for this server" }));

function result(text: string): CallToolResult {
  const envelope: Envelope = JSON.parse(text);
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: envelope,
    ...(envelope.state === "failed" ? { isError: true } : {}),
  };
}

export function failure(command: string, error: FlareplanError): CallToolResult {
  const { envelope } = buildEnvelope(command, { summary: error.code, results: [], actions: [], errors: [...error.infos] });
  return result(printEnvelope(envelope, "json"));
}

/** Calls the same CLI entry with a closed process transport and captures its already-redacted output. */
export async function invoke(
  options: McpOptions & { signal?: AbortSignal }, command: string, args: string[], local = false,
  body?: Command,
): Promise<CallToolResult> {
  const pinned = options.repo;
  if (local && options.adviceOnly && command !== "recommend") return failure(command, new FlareplanError("E_NOT_ALLOWED", { expected: "a read-only recommendation" }));
  if (local && !pinned) return failure(command, new FlareplanError("E_NOT_ALLOWED", { expected: "a server started with --repo" }));
  let printed = "";
  const ctx: CommandContext = {
    cwd: pinned?.path ?? process.cwd(), now: new Date().toISOString(), exec: denied,
    fetcher: options.allowNetwork ? httpFetcher({ signal: options.signal }) : denied, stdout: (chunk) => { printed += chunk; },
  };
  const argv = ["--json", ...args];
  const run = async () => {
    if (body) await body(argv, ctx);
    else await main([command, ...argv], ctx);
    return result(printed);
  };
  if (!local || !pinned) return run();
  try {
    return await inPinnedRepo(pinned, run);
  } catch (error) {
    if (error instanceof FlareplanError) return failure(command, error);
    throw error;
  }
}

/** Gives new fixed-key draft operations the CLI's normal error handling and JSON redaction. */
export function localOperation(
  options: McpOptions, command: string, operation: (root: StateRoot, ctx: CommandContext) => Promise<CommandOutput>,
) {
  return invoke(options, command, [], true, (argv, ctx) => runCommand(ctx, command, argv, {}, async () => {
    return operation(await resolveStateRoot({ repo: ctx.cwd }), ctx);
  }));
}
