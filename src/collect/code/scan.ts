import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { currentHome } from "../../core/home-path.ts";
import { CodeFact } from "../../core/schema/code.ts";
import { NotExaminedReason, type Scope } from "../../core/schema/common.ts";
import type { Binding } from "../../core/schema/config.ts";

// Owner: plan Task 8. runParser and runConfigParser are the P2 contract; Task 7 calls runConfigParser to read
// cloudflare.config.ts. Both run oxc in a child process (parse-worker.ts) so a parser crash or hang on hostile
// input never takes FlarePlan down, and the child sees only PATH (spec §8.1, §14).

export type TypeImportKind = "inline" | "inferred" | "implicit";

export interface ParsedFile {
  path: string;
  ok: boolean;
  /** Set when `ok` is false and the parser did not finish; `ok:false` without a reason is a syntax error. */
  reason?: "parser_crash" | "too_deep" | "timeout";
  imports: string[];
  /** Inline type specifiers, ordinary imports only observed in types, and potential implicit value uses. */
  typeImports?: { spec: string; kind: TypeImportKind }[];
  facts: CodeFact[];
  /** Members of `interface Env` that can hold a string (secret candidates). */
  envMembers?: string[];
  /** Whole env arguments to check against the actual exports after resolving imports (decision 35). */
  envCalls?: { spec: string; imported: string; index: number; item: string }[];
  /** Named and star exports for DO classes and parameters already scanned as the Worker env. */
  exports?: {
    named: { exported: string; local: string | null; from: string | null; line?: number; binding?: string; envParams?: number[] }[];
    star: string[];
    starLines?: number[];
    classBindings?: { line: number; column: number; local: string }[];
  };
  /** Parts of an examined file the scanner could not follow: a computed import, SQL that is not a literal, an untyped binding. */
  notExamined?: Scope["not_examined"];
}

export type SourceFile = { path: string; text: string; lang: "ts" | "js" | "tsx" | "dts" };

/** Binding name → kind, over every environment of the loaded config. A name with two kinds is left out (unknown). */
export type BindingKinds = Record<string, Binding["type"]>;

/** Parses sources in a child process with a minimal env (plan Task 8). Without binding kinds no KV/D1/queue fact is kept. */
export async function runParser(files: SourceFile[], opts: { timeoutMs: number }): Promise<ParsedFile[]> {
  return parseSources(files, opts);
}

export interface ParsedConfig {
  ok: boolean;
  /** `no_default_export`: no `export default <object>` or `export default f(<object>)` (an identifier or other expression counts as none). */
  reason?: "parser_crash" | "too_deep" | "timeout" | "no_default_export";
  /**
   * The literal parts of the default-exported object (through `as`, `satisfies`, `!`, `<T>x` and parentheses).
   * Literals: strings, numbers (a leading minus too), booleans, null, templates without substitutions. Anything
   * else (identifier, call, member, template with substitutions, regex, bigint) is left out and listed in `dynamic`.
   * A non-literal array element stays as null so later indexes hold; its entry in `dynamic` says it is not a value.
   * An array with a spread is itself dynamic. Its fragments are for the normalizer's home-path check only.
   */
  value: unknown;
  /**
   * Paths whose value is not known, in the form of `lines`. A non-literal value reports its own path
   * (`kv_namespaces[0].id`). A spread or computed key reports the path of the object holding it (`""` is the root
   * object) with `kept`: the keys written after the object's last spread or computed key, which later-wins makes
   * certain. Its other literal siblings stay in `value` but are not known (spec §8.1; wave 2 keeps the later keys).
   * A duplicated key, getter, setter or method reports `<object>.<key>` and is left out. An array with a spread
   * reports the array's path and is cleared whole during normalization. `export default f(<object>)` with any `f` other than the
   * `defineConfig` imported from "cf/config", or with more arguments, reports `""` without `kept`: the call can
   * change every key (spec §8.1). An entry without `kept` leaves no key of its object known.
   */
  dynamic: { path: string; line: number | null; kept?: string[] }[];
  /** 1-based line of each literal value and of each object or array kept, keyed by `a.b`, `a[0]`, `a["x-y"]`. */
  lines: Record<string, number>;
}

/** Reads cloudflare.config.ts without running it: the parser child extracts only literal values (spec §8.1). */
export async function runConfigParser(file: { path: string; text: string }, opts: { timeoutMs: number }): Promise<ParsedConfig> {
  return parseConfig(file, opts);
}

/** runConfigParser with the child's script open, as parseSources has it, so a stand-in can crash or hang in tests. */
export async function parseConfig(file: { path: string; text: string }, opts: { timeoutMs: number; worker?: string }): Promise<ParsedConfig> {
  const failed = (reason: NonNullable<ParsedConfig["reason"]>): ParsedConfig => ({ ok: false, reason, value: null, dynamic: [], lines: {} });
  if (bracketDepth(file.text) > MAX_BRACKET_DEPTH) return failed("too_deep");
  const run = await runChild(opts.worker ?? WORKER, { mode: "config", file }, opts.timeoutMs);
  const got = ConfigLine.safeParse(run.lines[0]);
  return got.success ? (got.data as ParsedConfig) : failed(run.failure ?? "parser_crash");
}

// Spec §8.1: nesting deeper than this is turned away before it reaches the parser.
const MAX_BRACKET_DEPTH = 1000;
const MAX_BATCH_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_FILES = 200;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The parser child next to this module: parse-worker.ts under src (type stripping), parse-worker.js in dist. */
export function workerPath(moduleUrl: string): string {
  return fileURLToPath(new URL(moduleUrl.endsWith(".ts") ? "./parse-worker.ts" : "./parse-worker.js", moduleUrl));
}
const WORKER = workerPath(import.meta.url);

/** Deepest bracket nesting outside strings and comments; a cheap guard, not a tokenizer (regex literals can fool it). */
export function bracketDepth(text: string): number {
  const skipTo = (s: string, from: number) => {
    const at = text.indexOf(s, from);
    return at === -1 ? text.length : at + s.length - 1;
  };
  let depth = 0;
  let max = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") i = skipTo("\n", i);
    else if (c === "/" && text[i + 1] === "*") i = skipTo("*/", i + 2);
    else if (c === '"' || c === "'" || c === "`") {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === "\\") i++;
    } else if (c === "(" || c === "[" || c === "{") max = Math.max(max, ++depth);
    else if (c === ")" || c === "]" || c === "}") depth--;
  }
  return max;
}

const FileLine = z.object({
  path: z.string(),
  ok: z.boolean(),
  reason: z.enum(["parser_crash", "too_deep", "timeout"]).optional(),
  imports: z.array(z.string()),
  typeImports: z.array(z.object({ spec: z.string(), kind: z.enum(["inline", "inferred", "implicit"]) })).optional(),
  facts: z.array(CodeFact),
  envMembers: z.array(z.string()).optional(),
  envCalls: z.array(z.object({ spec: z.string(), imported: z.string(), index: z.int().nonnegative(), item: z.string().max(300) })).optional(),
  exports: z.object({
    named: z.array(z.object({ exported: z.string(), local: z.string().nullable(), from: z.string().nullable(), line: z.int().optional(), binding: z.string().optional(), envParams: z.array(z.int().nonnegative()).optional() })),
    star: z.array(z.string()),
    starLines: z.array(z.int()).optional(),
    classBindings: z.array(z.object({ line: z.int(), column: z.int(), local: z.string() })).optional(),
  }).optional(),
  notExamined: z.array(z.object({ item: z.string().max(300), reason: NotExaminedReason })).optional(),
});

const ConfigLine = z.object({
  ok: z.boolean(),
  reason: z.enum(["parser_crash", "too_deep", "timeout", "no_default_export"]).optional(),
  value: z.unknown(),
  dynamic: z.array(z.object({ path: z.string(), line: z.int().nullable(), kept: z.array(z.string()).optional() })),
  lines: z.record(z.string(), z.int()),
});

type Failure = "parser_crash" | "timeout";

/** The hook's deadline spans config parsing, source batches and retries within one scan. */
export const parserCancellation = new AsyncLocalStorage<AbortSignal>();

const CLOSE_GRACE_MS = 500;
const childEnv = () => ({ PATH: process.env.PATH ?? "", NAPI_RS_ENFORCE_VERSION_CHECK: "1" });

export interface ParserSessionOptions {
  /** Optional observer called whenever a parser child process is spawned inside this session. */
  onSpawn?: (info: { worker: string; persistent: boolean; pid?: number }) => void;
  /** Optional custom worker path that supports the `--persistent` NDJSON protocol. */
  persistentWorker?: string;
}

class ParserSession {
  private child: ChildProcessByStdio<Writable, Readable, null> | null = null;
  private childWorker: string | null = null;
  private readonly liveChildren = new Set<Promise<void>>();
  private nextId = 1;
  private queue: Promise<void> = Promise.resolve();
  readonly onSpawn?: ParserSessionOptions["onSpawn"];
  readonly persistentWorker?: string;

  constructor(opts?: ParserSessionOptions) {
    this.onSpawn = opts?.onSpawn;
    this.persistentWorker = opts?.persistentWorker;
  }

  supportsPersistent(worker: string): boolean {
    return worker === WORKER || (this.persistentWorker !== undefined && worker === this.persistentWorker);
  }

  async request(worker: string, input: Record<string, unknown>, timeoutMs: number): Promise<{ lines: unknown[]; failure: Failure | null }> {
    // Serialize requests on one persistent child so stdin/stdout frames never interleave.
    let release!: () => void;
    const prev = this.queue;
    this.queue = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    try {
      return await this.sendRequest(worker, input, timeoutMs);
    } finally {
      release();
    }
  }

  private async sendRequest(worker: string, input: Record<string, unknown>, timeoutMs: number): Promise<{ lines: unknown[]; failure: Failure | null }> {
    const signal = parserCancellation.getStore();
    signal?.throwIfAborted();
    if (this.child !== null && (this.child.exitCode !== null || this.child.signalCode !== null || this.childWorker !== worker)) {
      await this.terminateChild(false);
    }
    let proc = this.child;
    if (proc === null) {
      proc = spawn(process.execPath, [worker, "--persistent"], {
        env: childEnv(),
        stdio: ["pipe", "pipe", "ignore"],
      });
      proc.stdin.on("error", () => {});
      this.child = proc;
      this.childWorker = worker;
      this.onSpawn?.({ worker, persistent: true, pid: proc.pid });
      const spawned = proc;
      const exited = new Promise<void>((resolve) => {
        const done = () => {
          spawned.off("close", done);
          spawned.off("error", done);
          if (this.child === spawned) {
            this.child = null;
            this.childWorker = null;
          }
          resolve();
        };
        spawned.once("close", done);
        spawned.once("error", done);
      });
      this.liveChildren.add(exited);
      void exited.finally(() => this.liveChildren.delete(exited));
      if (signal) {
        const onIdleAbort = () => {
          if (this.child === spawned) {
            this.child = null;
            this.childWorker = null;
          }
          spawned.kill("SIGKILL");
        };
        signal.addEventListener("abort", onIdleAbort, { once: true });
        void exited.finally(() => signal.removeEventListener("abort", onIdleAbort));
      }
    }
    const reqId = this.nextId++;
    return new Promise((resolve) => {
      const lines: unknown[] = [];
      let size = 0;
      let failure: Failure | null = null;
      let settled = false;
      let killing = false;
      let pendingChunks: Buffer[] = [];
      const detach = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        proc.stdout.off("data", onData);
        proc.off("error", onError);
        proc.off("close", onClose);
      };
      const settle = () => {
        if (settled) return;
        settled = true;
        detach();
        resolve({ lines, failure });
      };
      const killAndDrop = (reason: Failure) => {
        if (killing) return;
        killing = true;
        failure ??= reason;
        if (this.child === proc) {
          this.child = null;
          this.childWorker = null;
        }
        proc.stdout.off("data", onData);
        proc.kill("SIGKILL");
        if (proc.exitCode !== null || proc.signalCode !== null) settle();
      };
      const onTimeout = () => killAndDrop("timeout");
      const onAbort = () => killAndDrop("timeout");
      const onError = () => {
        failure ??= "parser_crash";
        if (this.child === proc) {
          this.child = null;
          this.childWorker = null;
        }
        settle();
      };
      const onClose = () => {
        if (this.child === proc) {
          this.child = null;
          this.childWorker = null;
        }
        failure ??= "parser_crash";
        settle();
      };
      const onData = (chunk: Buffer) => {
        if (settled || killing) return;
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
          killAndDrop("parser_crash");
          return;
        }
        let start = 0;
        let nl = chunk.indexOf(0x0a, start);
        while (nl !== -1) {
          const slice = chunk.subarray(start, nl);
          const lineBuf = pendingChunks.length > 0 ? Buffer.concat([...pendingChunks, slice]) : slice;
          pendingChunks = [];
          start = nl + 1;
          const text = lineBuf.toString("utf8");
          if (text.length > 0) {
            try {
              const parsed = JSON.parse(text) as unknown;
              if (
                typeof parsed === "object" &&
                parsed !== null &&
                (parsed as Record<string, unknown>).done === true &&
                (parsed as Record<string, unknown>).id === reqId
              ) {
                settle();
                return;
              }
              lines.push(parsed);
            } catch {
              // Ignore malformed JSON lines, matching one-shot runChild behavior.
            }
          }
          nl = chunk.indexOf(0x0a, start);
        }
        if (start < chunk.length) pendingChunks.push(chunk.subarray(start));
      };
      const timer = setTimeout(onTimeout, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      proc.stdout.on("data", onData);
      proc.on("error", onError);
      proc.on("close", onClose);
      proc.stdin.write(`${JSON.stringify({ ...input, id: reqId, home: currentHome() })}\n`);
    });
  }

  async close(): Promise<void> {
    await this.terminateChild(true);
    if (this.liveChildren.size > 0) await Promise.all([...this.liveChildren]);
  }

  private async terminateChild(graceful: boolean): Promise<void> {
    const proc = this.child;
    this.child = null;
    this.childWorker = null;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      let done = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (done) return;
        done = true;
        if (killTimer !== undefined) clearTimeout(killTimer);
        proc.off("close", finish);
        proc.off("error", finish);
        resolve();
      };
      proc.once("close", finish);
      proc.once("error", finish);
      if (graceful) {
        try {
          proc.stdin.end();
        } catch {
          proc.kill("SIGKILL");
        }
        killTimer = setTimeout(() => {
          if (!done) proc.kill("SIGKILL");
        }, CLOSE_GRACE_MS);
      } else {
        proc.kill("SIGKILL");
      }
    });
  }
}

const parserSession = new AsyncLocalStorage<ParserSession>();

/**
 * Runs `fn` inside a scoped parser session that lazily starts one persistent `parse-worker` child and reuses it across
 * config parsing, BFS levels, and declaration scanning. Re-entrant when no custom `opts` are provided.
 */
export async function withParserSession<T>(fn: () => Promise<T>, opts?: ParserSessionOptions): Promise<T> {
  if (!opts && parserSession.getStore()) return fn();
  const session = new ParserSession(opts);
  try {
    return await parserSession.run(session, fn);
  } finally {
    await session.close();
  }
}

/**
 * Runs one child: the env holds only PATH, stderr is dropped (it can quote the source), output is capped. The request
 * carries this process's home directory, which the child checks binding names against (decision 21): without HOME its
 * own may differ, or not exist.
 */
function runChild(
  worker: string,
  input: Record<string, unknown>,
  timeoutMs: number,
  isolated = false,
): Promise<{ lines: unknown[]; failure: Failure | null }> {
  const session = parserSession.getStore();
  if (!isolated && session && session.supportsPersistent(worker)) {
    return session.request(worker, input, timeoutMs);
  }
  return runOneShotChild(worker, input, timeoutMs, session?.onSpawn);
}

function runOneShotChild(
  worker: string,
  input: Record<string, unknown>,
  timeoutMs: number,
  onSpawn?: ParserSessionOptions["onSpawn"],
): Promise<{ lines: unknown[]; failure: Failure | null }> {
  const signal = parserCancellation.getStore();
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [worker], {
      env: childEnv(),
      stdio: ["pipe", "pipe", "ignore"],
    });
    onSpawn?.({ worker, persistent: false, pid: child.pid });
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: Failure | null = null;
    let settled = false;
    const stop = () => {
      failure = "timeout";
      child.kill("SIGKILL");
    };
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener("abort", stop, { once: true });
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      // The last piece is "" after a final newline, or a line cut off by a crash.
      const lines = Buffer.concat(chunks).toString("utf8").split("\n").slice(0, -1);
      resolve({
        lines: lines.flatMap((l) => {
          try {
            return [JSON.parse(l) as unknown];
          } catch {
            return [];
          }
        }),
        failure,
      });
    };
    child.stdout.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= MAX_OUTPUT_BYTES) chunks.push(c);
      else {
        failure ??= "parser_crash";
        child.kill("SIGKILL");
      }
    });
    child.on("error", () => {
      failure ??= "parser_crash";
      settle();
    });
    child.on("close", (code, signal) => {
      if (code !== 0 || signal !== null) failure ??= "parser_crash";
      settle();
    });
    // A child that dies early closes the pipe; that is reported through `close`, not here.
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ ...input, home: currentHome() }));
  });
}

function batches(files: SourceFile[]): SourceFile[][] {
  const out: SourceFile[][] = [];
  let cur: SourceFile[] = [];
  let bytes = 0;
  for (const f of files) {
    if (cur.length > 0 && (cur.length >= MAX_BATCH_FILES || bytes + f.text.length > MAX_BATCH_BYTES)) {
      out.push(cur);
      cur = [];
      bytes = 0;
    }
    cur.push(f);
    bytes += f.text.length;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

/**
 * runParser with the config's binding kinds, so KV, D1 and queue calls can be told apart (plan Task 8). A file
 * without a result from its batch's child is retried in a child of its own; only a solo run that dies marks it
 * `parser_crash` or `timeout`, so one hostile file never costs the others their facts.
 */
export async function parseSources(files: SourceFile[], opts: { timeoutMs: number; bindings?: BindingKinds; worker?: string }): Promise<ParsedFile[]> {
  const worker = opts.worker ?? WORKER;
  const bindings = opts.bindings ?? {};
  const done = new Map<SourceFile, ParsedFile>();
  const failed = (f: SourceFile, reason: ParsedFile["reason"]): ParsedFile => ({ path: f.path, ok: false, reason, imports: [], facts: [] });
  const run = async (batch: SourceFile[], isolated = false): Promise<{ missing: SourceFile[]; failure: Failure | null }> => {
    const out = await runChild(worker, { mode: "code", files: batch, bindings }, opts.timeoutMs, isolated);
    const missing: SourceFile[] = [];
    for (const [i, f] of batch.entries()) {
      const got = FileLine.safeParse(out.lines[i]);
      if (got.success && got.data.path === f.path) done.set(f, got.data as ParsedFile);
      else missing.push(f);
    }
    return { missing, failure: out.failure };
  };
  const todo: SourceFile[] = [];
  for (const f of files) {
    if (bracketDepth(f.text) > MAX_BRACKET_DEPTH) done.set(f, failed(f, "too_deep"));
    else todo.push(f);
  }
  for (const batch of batches(todo)) {
    const { missing } = await run(batch);
    for (const f of missing) {
      const solo = await run([f], true);
      if (solo.missing.length > 0) done.set(f, failed(f, solo.failure ?? "parser_crash"));
    }
  }
  return files.map((f) => done.get(f)!);
}
