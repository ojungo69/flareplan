import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as z from "zod";
import { BINDING_KEYS, HOME_PATH_REASON, HOME_UNKNOWN_KEY } from "../collect/config/normalize.ts";
import { parsePathKey } from "../collect/config/read.ts";
import { buildCodeSnapshot, codeSnapshotProbedDirs, codeSnapshotUntrusted } from "../collect/code/snapshot.ts";
import { makeAction } from "../core/actions.ts";
import { canonicalize, type Digest, digest, digestText } from "../core/canonical.ts";
import { loadModel, loadSettings } from "../core/engine.ts";
import { didYouMean, FlareplanError } from "../core/errors.ts";
import { assertId } from "../core/ids.ts";
import type { ExecFn } from "../core/io.ts";
import { openLedger } from "../core/ledger.ts";
import { holdsHomePath, isSecretsFile, readFileCapped, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import { redactOutput } from "../core/redact.ts";
import { shownErrorPath, shownInFull, shownText } from "../core/output.ts";
import { loadUserConfig } from "../core/registry.ts";
import type { Action, ErrorInfo, Untrusted } from "../core/schema/actions.ts";
import type { Binding, EnvConfig, ProjectConfig } from "../core/schema/config.ts";
import type { Model } from "../core/schema/model.ts";
import { type Decision, type Obligation, ObligationRun } from "../core/schema/records.ts";
import { configKeyOf, configQuestion } from "../rules/binding-declared-vs-used.ts";
import { pushUnlisted } from "../rules/config-untrusted.ts";
import { codeScanGaps, depsDigest, staleCodeDeps } from "../rules/heuristic-support.ts";
import { obligationFile, obligationKey } from "../rules/templates.ts";
import { runInputs } from "./run-inputs.ts";

// flareplan attest (spec §9.5): runs one registered test, never a command string. CLI only: the MCP server must
// never expose it, so it cannot route around the agent's own Bash permissions.

const TIMEOUT_MS = 300_000;
const MAX_TEST_BYTES = 1024 * 1024;
/** The test sees only these from the user's environment, so CLOUDFLARE_API_TOKEN and the like never reach it. */
const PASS_THROUGH = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ"] as const;
/** Set in the negative-control run; the obligation templates switch to the wrong implementation on it. */
export const NEGATIVE_CONTROL_VAR = "FLAREPLAN_NEGATIVE_CONTROL";

export { isSecretsFile };

/**
 * node --test reads its argument as a glob: `x[1].test.mjs` runs `x1.test.mjs`, never the registered file, and node's
 * output names no file to catch it. So a test path holds none of the characters its glob reads (`(` only after an
 * extglob mark).
 */
export const hasGlob = (path: string): boolean => /[*?[\]{}\\]|[@!+]\(/.test(path);

const RUN_REASONS = ["killed", "summary_unreadable", "test_files_mismatch", "test_file_unidentified", "vitest_project_root_unknown", "zero_tests", "tests_failed"] as const;
export type RunReason = (typeof RUN_REASONS)[number];

type UnidentifiedFileReason = "test_file_unidentified" | "vitest_project_root_unknown";
type FileReason = UnidentifiedFileReason | "test_files_mismatch";

const unidentifiedFile = (reason: string | null): reason is UnidentifiedFileReason =>
  reason === "test_file_unidentified" || reason === "vitest_project_root_unknown";

export interface AttestOutcome {
  decision: Decision;
  obligation: Obligation;
  /** Why the run failed or gave no verdict; null when it passed. */
  reason: RunReason | null;
  /** Why the negative control proves nothing; null when it failed as expected. */
  control_reason: RunReason | "passed" | "no_negative_control" | "main_run_failed" | "main_run_inconclusive" | null;
  propagation_bound_unverified?: true;
  /** Cited code dependencies changed or missing since the decision was reviewed; re-review is required before proof counts. */
  stale_deps?: { missing: string[]; changed: string[]; unexamined?: string[] };
  /** Code scan gaps that prevent binding the test run to a complete snapshot digest. */
  scan_gaps?: string[];
  code_untrusted?: Untrusted[];
}

/** E_REMOTE_BINDING with the resources the run would reach; their names are untrusted text (spec §13.2). */
export class RemoteBindingRefusal extends FlareplanError {
  readonly untrusted: Untrusted[];
  constructor(infos: ErrorInfo[], untrusted: Untrusted[]) {
    const [first, ...rest] = infos;
    super("E_REMOTE_BINDING", first, rest);
    this.untrusted = untrusted;
  }
}

/** The shown label of a test until a person reviews its decision (spec §9.5). */
export const testLabel = (o: Obligation): string => (o.reviewed_by_human ? "reviewed by a person" : "agent-authored, unreviewed");

export function findObligation(decisions: readonly Decision[], id: string): { d: Decision; o: Obligation } {
  for (const d of decisions) {
    const o = d.obligations.find((x) => x.id === id);
    if (o) return { d, o };
  }
  const known = decisions.flatMap((d) => d.obligations.map((o) => o.id));
  throw new FlareplanError("E_NOT_FOUND", { path: "argv", expected: "an obligation ID recorded in a decision", got: id, did_you_mean: didYouMean(id, known) });
}

// --- the runner's own summary ---------------------------------------------------------------------------------

export interface Summary {
  /** Tests that ran (passed or failed); skipped and todo tests do not count. */
  counted: number;
  failed: number;
  /** Test files vitest ran; null for node, which runs the file given (a path without glob characters, see hasGlob). */
  files: number | null;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function lastIndex(lines: readonly string[], test: (l: string) => boolean): number {
  for (let i = lines.length - 1; i >= 0; i--) if (test(lines[i]!)) return i;
  return -1;
}

/** `Test Files  1 passed (1)` directly above `Tests  1 failed | 2 passed (3)` or `Tests  no tests`. */
function vitestSummary(lines: readonly string[]): Summary | null {
  const at = lastIndex(lines, (l) => /^\s*Tests\s{2}/.test(l));
  if (at < 1) return null;
  const files = lines[at - 1]!.match(/^\s*Test Files\s{2}.*\((\d+)\)\s*$/);
  if (!files) return null;
  const n = (word: string) => Number(lines[at]!.match(new RegExp(`(\\d+) ${word}\\b`))?.[1] ?? 0);
  return { counted: n("passed") + n("failed"), failed: n("failed"), files: Number(files[1]) };
}

/**
 * The `ℹ tests N` (spec reporter) or `# tests N` (tap) block. node reports a file that registers no test as one test
 * named after the file (it passes when empty, fails when it throws on import), so that one is not counted.
 */
function nodeSummary(lines: readonly string[], file: string): Summary | null {
  const at = lastIndex(lines, (l) => /^[ℹ#] tests \d+\s*$/.test(l));
  if (at < 0) return null;
  const field = (name: string) => {
    const line = lines.slice(at + 1, at + 9).find((l) => new RegExp(`^[ℹ#] ${name} \\d+\\s*$`).test(l));
    return line === undefined ? null : Number(line.match(/\d+/)![0]);
  };
  const [pass, fail, cancelled] = [field("pass"), field("fail"), field("cancelled")];
  if (pass === null || fail === null || cancelled === null) return null;
  const self = lines.find((l) => new RegExp(`^(?:[✔✖]|(?:not )?ok \\d+ -) ${escapeRe(file)}(?: \\(|\\s*$)`).test(l));
  const selfPass = self !== undefined && /^(?:✔|ok)/.test(self) ? 1 : 0;
  const selfFail = self !== undefined && selfPass === 0 ? 1 : 0;
  const failed = Math.max(0, fail - selfFail) + cancelled;
  return { counted: Math.max(0, pass - selfPass) + failed, failed, files: null };
}

/** The summary format a runner prints: node's for `node --test`, else vitest's (runOnce picks it from the argv). */
export type SummaryFormat = "vitest" | "node";

/**
 * Reads the last summary in the configured runner's format. This assumes the runner and the test emitting
 * the output are trusted.
 */
export function readSummary(stdout: string, file: string, format: SummaryFormat): Summary | null {
  const lines = stdout.replace(ANSI, "").split(/\r?\n/);
  return format === "node" ? nodeSummary(lines, file) : vitestSummary(lines);
}

const VitestReport = z.object({ testResults: z.array(z.object({
  name: z.string(),
  assertionResults: z.array(z.object({ title: z.string(), status: z.enum(["passed", "failed", "pending", "skipped", "todo"]) })),
})) });

async function readVitestReport(file: string): Promise<z.infer<typeof VitestReport> | null> {
  try {
    return VitestReport.parse(JSON.parse(await readFileCapped(file, 16 * 1024 * 1024)));
  } catch {
    return null;
  }
}

// --- one run ----------------------------------------------------------------------------------------------------

interface RunOutcome {
  exit: number;
  killed: boolean;
  summary: Summary | null;
  /** Node runs the literal file given. Vitest's file identity comes from the JSON reporter. */
  fileReason: FileReason | null;
  /** A bound is supported only for a report with a single test, which passed. */
  passedTestTitle?: string;
  outputDigest: Digest;
}

/**
 * `check` runs right before the runner starts. The runner reads the config only after it starts, so an edit made then
 * is found by the check after the run, and that run is not recorded.
 */
async function runOnce(exec: ExecFn, argv: readonly string[], env: Record<string, string>, root: StateRoot, file: string, runner: string, node: boolean, check: () => Promise<void>): Promise<RunOutcome> {
  if (node) {
    await check();
    return executeRun(exec, argv, env, root.repo, file, runner);
  }
  // Each run gets a fresh destination, separate from test logs. The runner and its tests share access to it.
  const dir = await mkdtemp(await safePath(root.privateDir, ".attest-report-"));
  try {
    await check();
    return await executeRun(exec, argv, env, root.repo, file, runner, join(dir, "report.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function executeRun(exec: ExecFn, argv: readonly string[], env: Record<string, string>, cwd: string, file: string, runner: string, reportFile?: string): Promise<RunOutcome> {
  const args = reportFile === undefined ? argv : [...argv, "--reporter=json", `--outputFile.json=${reportFile}`];
  let r: Awaited<ReturnType<ExecFn>>;
  try {
    r = await exec(args[0]!, args.slice(1), { timeoutMs: TIMEOUT_MS, env, cwd });
  } catch {
    // The spawn error is third-party text; only the fact that the program did not start is reported.
    throw new FlareplanError("E_NOT_FOUND", { path: `config.json#runners.${runner}`, expected: "a runner program that starts", got: "spawn_failed" });
  }
  const killed = r.code === null;
  let summary: Summary | null = null;
  let fileReason: FileReason | null = null;
  let passedTestTitle: string | undefined;
  if (!killed && reportFile === undefined) summary = readSummary(r.stdout, file, "node");
  else if (!killed && reportFile !== undefined) {
    const report = await readVitestReport(reportFile);
    if (report) {
      const files = report.testResults;
      const assertions = files.flatMap((entry) => entry.assertionResults);
      const passed = assertions.filter((a) => a.status === "passed");
      if (assertions.length === 1) passedTestTitle = passed[0]?.title;
      const failed = assertions.filter((a) => a.status === "failed").length;
      summary = { counted: passed.length + failed, failed, files: files.length };
      if (files.length !== 1) fileReason = "test_files_mismatch";
      else if (!isAbsolute(files[0]!.name)) fileReason = "test_file_unidentified";
      else if (resolve(files[0]!.name) !== resolve(cwd, file)) fileReason = "test_files_mismatch";
    } else {
      // Text output is only a diagnostic when the reporter did not write evidence. It cannot identify a file or count a test.
      if (readSummary(r.stdout, file, "vitest")) {
        fileReason = /^ [✓❯×↓] \|/m.test(r.stdout.replace(ANSI, "")) ? "vitest_project_root_unknown" : "test_file_unidentified";
      }
    }
  }
  return {
    exit: r.code ?? -1,
    killed,
    summary,
    fileReason,
    passedTestTitle,
    // Only a hash of the redacted output is kept, never the output itself.
    outputDigest: digestText(redactOutput(`${r.stdout}\n${r.stderr}`, { accountIds: [] })),
  };
}

function judge(o: RunOutcome): RunReason | null {
  if (o.killed) return "killed";
  if (o.fileReason !== null) return o.fileReason;
  if (!o.summary) return "summary_unreadable";
  if (o.summary.counted === 0) return "zero_tests";
  if (o.exit !== 0 || o.summary.failed > 0) return "tests_failed";
  return null;
}

/** A control counts only when a counted test failed: a crash or a non-zero exit alone proves nothing (spec §9.5). */
function controlOf(o: RunOutcome): { result: ObligationRun["negative_control"]; reason: AttestOutcome["control_reason"] } {
  const reason = judge(o);
  if (reason === "tests_failed" && o.summary!.failed >= 1) return { result: "failed_as_expected", reason: null };
  if (reason === null) return { result: "passed_unexpectedly", reason: "passed" };
  return { result: "not_run", reason };
}

// --- refusals before anything runs ------------------------------------------------------------------------------

const FORBIDDEN_ARG = /^(?:-c|-e|--eval)(?:=|$)/;
// Names the negative control may not set: credentials, and what changes the runner rather than the code under test,
// since failing the runner itself would fake a "failed as expected".
const CREDENTIAL_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|CREDENTIAL|AUTH|PRIVATE|^CLOUDFLARE_|^CF_/i;
const RUNNER_NAME = /^(?:PATH|HOME|NODE_OPTIONS|NODE_PATH|NODE_ENV|TMPDIR|CI|UPDATE_SNAPSHOT|FLAREPLAN_.*|NPM_.*|PNPM_.*|VITEST.*|LD_.*|DYLD_.*)$/i;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
/** An --allow-remote item of this form is a token (decision 20), never a name. */
const TOKEN = /^sha256:[0-9a-f]{64}$/;

const notAllowed = (got: string, expected: string, path = "argv") => new FlareplanError("E_NOT_ALLOWED", { path, expected, got: got.slice(0, 120) });

function checkArgv(argv: readonly string[], file: string): void {
  for (const a of argv) {
    if (FORBIDDEN_ARG.test(a) || a.includes("|")) throw notAllowed(a, "a registered test run: no -c, -e, --eval or pipes");
  }
  if (file.startsWith("-")) throw notAllowed(file, "a test file path that is not an option", "test.file");
  if (isSecretsFile(file)) throw notAllowed("secrets_file", "a test file, never .dev.vars or .env*", "test.file");
  // A record made before review refused such paths is refused here too.
  if (hasGlob(file)) throw notAllowed(file, "a test file path without glob characters: node --test reads it as a glob and runs other files", "test.file");
}

/**
 * What a record may add to the runner. Positional args can select unregistered files (spec §9.5).
 * Of the options, only these leave the registered run as it is: a supported built-in reporter,
 * --no-file-parallelism, and --remote (refused below unless allowed). Others pick other files or another config
 * (--root, --dir, --config, --project), load a module that can print the summary (another reporter, setup files,
 * --import), rewrite files (-u) or retry and filter tests: those go in the runner's argv in config.json, which the
 * user writes.
 */
const VITEST_ARG = /^--(?:reporter=(?:default|verbose|tree)|no-file-parallelism|remote)$/;
const NODE_TEST_ARG = /^--test-reporter=(?:spec|tap)$/;

function checkTestArgs(args: readonly string[], node: boolean): void {
  for (const a of args) {
    if (!(node ? NODE_TEST_ARG : VITEST_ARG).test(a)) {
      throw notAllowed(a, node ? "--test-reporter=spec|tap for Node" : "--reporter=default|verbose|tree, --no-file-parallelism or --remote for Vitest", "test.args");
    }
  }
}

export function checkControlEnv(env: Record<string, string>, path = "negative_control.env"): void {
  for (const name of Object.keys(env)) {
    // The template names this variable; a record that lists it gets the reason instead of the general rule.
    if (name === NEGATIVE_CONTROL_VAR) {
      throw notAllowed(name, `nothing for ${NEGATIVE_CONTROL_VAR}: attest sets ${NEGATIVE_CONTROL_VAR}=1 itself on the negative-control run, so remove it from negative_control.env`, path);
    }
    if (!ENV_NAME.test(name) || CREDENTIAL_NAME.test(name) || RUNNER_NAME.test(name)) {
      throw notAllowed(name, "a negative-control variable for the code under test: no credentials and no runner settings", path);
    }
  }
}

/**
 * What a line shows of a binding's target, and whether it leaves part of the target out (decision 20): a value the
 * config does not state literally (""), or a resource the model does not keep (an `other` kind's). Wrangler's dev
 * paths, the Vitest pool's remote bindings among them, use the preview resource when the config gives one: the line
 * shows that, with the other in brackets.
 */
function resourceOf(b: Binding): { text: string; partial: boolean } {
  // "" is a value FlarePlan does not read: one the config does not state literally, or one that holds a home path.
  const lit = (s: string) => (s === "" ? "not read" : s);
  const preview = (used: string | undefined, other: string, label: string) => (used === undefined ? lit(other) : `${lit(used)} (preview; ${label} ${lit(other)})`);
  const field = (label: string, v: string | undefined) => (v === undefined ? "" : ` (${label} ${lit(v)})`);
  // `partial` reads the raw fields: a target left out (null) or not read ("") is not shown either.
  switch (b.type) {
    case "kv":
      return { text: preview(b.preview_id, b.id ?? "unknown id", "id"), partial: (b.preview_id ?? b.id ?? "") === "" };
    case "d1":
      return {
        text: preview(b.preview_database_id, b.database_id ?? b.database_name ?? "unknown database", "database"),
        partial: (b.preview_database_id ?? b.database_id ?? b.database_name ?? "") === "",
      };
    case "r2": {
      // A jurisdiction picks another bucket of the same name; "default" is the one the config leaves out.
      const jurisdiction = b.jurisdiction === "default" ? "" : ` (jurisdiction ${b.jurisdiction ?? "unknown"})`;
      return {
        text: `${preview(b.preview_bucket_name, b.bucket_name ?? "unknown bucket", "bucket")}${jurisdiction}`,
        partial: (b.preview_bucket_name ?? b.bucket_name ?? "") === "" || b.jurisdiction === null,
      };
    }
    case "queue_producer":
      return { text: lit(b.queue), partial: b.queue === "" };
    case "durable_object": {
      const script = b.script_name === null ? lit(b.class_name) : `${lit(b.script_name)}.${lit(b.class_name)}`;
      return { text: `${script}${field("environment", b.environment)}`, partial: b.script_name === "" || b.class_name === "" || b.environment === "" };
    }
    case "service":
      return {
        text: `${lit(b.service)}${field("environment", b.environment)}${field("entrypoint", b.entrypoint)}`,
        partial: b.service === "" || b.environment === "" || b.entrypoint === "",
      };
    default:
      // The model keeps only an `other` kind's key, never its resource.
      return { text: configKeyOf(b), partial: true };
  }
}

// Wrangler's schema lets a service binding be remote, but its normalized form does not keep the flag: unknown is
// refused like remote, never read as "not remote". A queue producer is not listed: it sends to the local queue in
// local development even with remote: true (SF-queues-producer-local-with-remote); `--remote` still counts below.
const REMOTE_UNKNOWN: ReadonlySet<Binding["type"]> = new Set(["service"]);
// Workers AI and Media Transformations connect to Cloudflare when `remote` is left out (Cloudflare's local-development
// docs), and K2 always uses the real stream (the vendored schema). The normalizer writes `remote: false` for a key
// left out, and Wrangler refuses `remote: false` for these, so for them it never means local.
const REMOTE_BY_DEFAULT: ReadonlySet<string> = new Set(["ai", "media", "k2"]);
// Vars never reach a real resource, so a computed var hides nothing. Queue consumers are triggered locally or by a queue and do not reach an unknown producer destination queue, whereas an unresolved `queues.producers` may produce to an unknown queue.
const REACHING_KEYS: ReadonlySet<string> = new Set([...BINDING_KEYS.filter((k) => k !== "vars"), "queues.producers"]);

/** The key each computed part sits in: `kv_namespaces` for `kv_namespaces[0].id`, `services` for `env.x.services[0]`. */
function computedKeys(dynamic: readonly { path: string }[]): Set<string> {
  const out = new Set<string>();
  for (const d of dynamic) {
    const p = parsePathKey(d.path);
    const rel = p[0] === "env" && typeof p[1] === "string" ? p.slice(2) : p;
    if (typeof rel[0] !== "string") {
      out.add("*");
    } else if (rel[0] === "queues") {
      if (rel[1] === "producers") {
        out.add("queues.producers");
        out.add("queues");
      } else if (rel[1] === "consumers") {
        out.add("queues.consumers");
        if (rel.length === 2) out.add("queues");
      } else {
        out.add("queues");
        out.add("queues.producers");
      }
    } else {
      out.add(rel[0]);
    }
  }
  return out;
}

/** Whether a run would reach a real resource through this binding; null when it would not. */
function reachOf(b: Binding, flag: boolean): "remote" | "remote_unknown" | null {
  if (("remote" in b && b.remote === true) || (b.type === "other" && REMOTE_BY_DEFAULT.has(b.config_key)) || (flag && b.type !== "var")) return "remote";
  // A flag the config does not state (null: a spread, a computed part or a __proto__ key in the entry) may be `true`,
  // never read as local.
  return ("remote" in b ? b.remote === null : REMOTE_UNKNOWN.has(b.type)) ? "remote_unknown" : null;
}

const REACH_EXPECTED = {
  remote: "--allow-remote <binding> to let the test reach this real resource",
  remote_unknown: "--allow-remote <binding>: Wrangler can make this binding remote and FlarePlan cannot tell, so the test may reach the real resource",
  unknown_key: "--allow-remote <full path>: this unknown key may declare a binding. Replace a suffix with the entire path after #, or use the Action's token after checking the config",
  level: "--allow-remote <OBL-…>: a level-2 or level-3 obligation is an integration test in a real environment, so its test may reach real Cloudflare resources through cf, wrangler or fetch, which no binding shows",
} as const;

/**
 * `partial`: the line leaves out part of the target (see resourceOf; an unknown key's line shows only its path).
 * `place`: the key path its error's `path` shows when that holds config text (a named environment's, an unknown key's),
 * whole. With the name, which `got` shows when identifier-shaped, it is all the config text its errors show; all of it is
 * in the line.
 */
type Reach = { name: string; reach: keyof typeof REACH_EXPECTED; path: string; text: string; place?: string; partial?: true };

const remoteFlag = (argv: readonly string[]) => argv.some((a) => a === "--remote" || a.startsWith("--remote="));

/**
 * Where an environment's keys sit: the top level is the first environment (a named one may be called "default" too).
 * An environment whose name holds a home path is not read (decision 21), so it never comes here.
 */
const envPath = (name: string, i: number) => (i === 0 ? "" : `env.${name}.`);

// Decision 21 reads no config string that holds a home path, but it reads each one alone. An unknown key's path joins
// the environment's name and the key with dots, and joined they can spell one (a home directory with a dot in it), and
// output cuts a long path (shownErrorPath), which can leave one at its end (`/root` from `/rooted`). Either way the path
// is located by the file alone, and its not_shown_in_full item says to read it there.
const keyPlace = (file: string, path: string) => {
  const place = `${file}#${path}`;
  return holdsHomePath(path) || holdsHomePath(shownErrorPath(place)) ? file : place;
};

/**
 * What a run can reach that needs the user's --allow-remote: remote bindings (every binding with `--remote`), keys
 * FlarePlan does not know, and for a level-2 or level-3 obligation the obligation itself (brief §6.2).
 */
function reachOfRun(config: NonNullable<Model["config"]>, argv: readonly string[], obligation: string, level: number): Reach[] {
  const flag = remoteFlag(argv);
  return [
    ...config.environments.flatMap((env, i) =>
      env.bindings.flatMap((b) => {
        const reach = reachOf(b, flag);
        if (!reach) return [];
        const name = b.name ?? configKeyOf(b);
        const target = resourceOf(b);
        // A named environment called default is not the top level, which FlarePlan calls default too.
        const envLabel = i > 0 && env.name === "default" ? "env default" : env.name;
        const keyPath = `${envPath(env.name, i)}${configKeyOf(b)}`;
        return [{
          name,
          reach,
          // The environment's name and the key join with dots, and joined they can spell a home path, as a key's can.
          path: keyPlace(config.file, keyPath),
          text: `${b.type} ${name} (${envLabel}): ${target.text}`,
          ...(i === 0 ? {} : { place: keyPath }),
          ...(target.partial ? { partial: true as const } : {}),
        }];
      }),
    ),
    // A key the vendored Wrangler schema does not know may be a newer Wrangler's binding kind, set remote or not:
    // FlarePlan cannot tell, so it is refused like a binding that may be remote, and --allow-remote names its key. The
    // model keeps only its path, never what it declares.
    ...config.unknown_keys.map((k) => ({
      name: k.path,
      reach: "unknown_key" as const,
      path: keyPlace(config.file, k.path),
      text: `unknown key ${k.path}`,
      place: k.path,
      partial: true as const,
    })),
    ...(level >= 2 ? [{ name: obligation, reach: "level" as const, path: `${obligation}#level`, text: `level ${level} obligation ${obligation}` }] : []),
  ];
}

/** The registered test the user's OK is for: another test registered under the same obligation asks again. */
type RegisteredTest = Pick<Obligation, "test" | "negative_control"> & { run_inputs?: Digest };

/**
 * The token --allow-remote takes for this run (decision 20): a digest of the obligation, its level, the resolved argv
 * (the runner command config.json gives, the test file and its arguments), each entry it can reach (kind, place in the
 * config, name, shown text; sorted), the config file's digest, and the registered test. The normalized config keeps
 * no resource for some bindings (an `other` kind's, a service's environment), so any edit of the file asks again.
 */
function reachToken(config: NonNullable<Model["config"]>, touched: readonly Reach[], argv: readonly string[], obligation: string, level: number, registered?: RegisteredTest): Digest {
  const test = registered && { file: registered.test.file, file_digest: registered.test.file_digest, runner: registered.test.runner, args: registered.test.args, negative_control: registered.negative_control, run_inputs: registered.run_inputs };
  return digest({ obligation, level, argv, config: config.file_digest, test, entries: touched.map((t) => canonicalize(t)).sort((a, b) => (a < b ? -1 : 1)) });
}

// Binding names come from the repository: only identifier-shaped ones enter a record or an error's `got`, never an
// Action (decision 20). The obligation ID is FlarePlan's own (assertId checked it).
const HIDDEN_NAME = "<binding>";
const reachName = (r: Reach) => (r.reach === "level" || IDENT.test(r.name) ? r.name : HIDDEN_NAME);

/**
 * What a run that passed remoteRefusal reaches with the user's permission: the names its record keeps, and the token
 * that covers them (null: nothing to allow).
 */
function remoteAllowed(m: Model, argv: readonly string[], obligation: string, level: number, registered?: RegisteredTest): { names: string[]; token: Digest | null } {
  const config = m.config;
  const touched = config ? reachOfRun(config, argv, obligation, level) : [];
  return { names: [...new Set(touched.map(reachName))], token: config && touched.length > 0 ? reachToken(config, touched, argv, obligation, level, registered) : null };
}

/**
 * The names a run record keeps in `remote_allowed`, for untrusted[] wherever output shows them (decision 20): all but
 * the obligation's own ID and the `<binding>` placeholder, which are FlarePlan's text, and a name that holds a home
 * path, which results show as `<binding>` (shownRemoteAllowed).
 */
export const remoteAllowedUntrusted = (obligation: string, names: readonly string[] | null | undefined): Untrusted[] =>
  (names ?? []).flatMap((name, i) =>
    // Not clipped here: the envelope redacts the whole text before it clips it, so no part of a secret shows.
    name === obligation || name === HIDDEN_NAME || holdsHomePath(name) ? [] : [{ source: `${obligation}#last_run.remote_allowed[${i}]`, provenance: "observed" as const, text: name }],
  );

/** A stored record's `remote_allowed` as results show it: attest writes no home path, but a record may hold one. */
export const shownRemoteAllowed = (names: readonly string[]): string[] => names.map((name) => (holdsHomePath(name) ? HIDDEN_NAME : name));

const TOKEN_CHANGED =
  "the token of the latest refusal's Action. It covers the Wrangler and Vitest configs, the test, local imports and runner command. Check for a mistyped token and read what changed in the config and in the registered test and its imports before the user says yes again";
const NOT_SHOWN_IN_FULL =
  "read this entry in the config before the user says yes: its untrusted[] line does not show it in full (output clips, cleans or redacts it, leaves it out for a home path its parts spell once joined, or FlarePlan does not read or keep its target: not read, an unknown key, this kind's resource)";
const REMOTE_NOT_NEEDED =
  "attest without --allow-remote: attest finds nothing in the Wrangler config that this run reaches and that needs the user's OK (a level-1 test that reaches a real resource without a binding is not found), so a token given here has nothing to allow";

/** A key an environment lists as unread that may hide a binding a test can reach. */
interface HiddenKey {
  env: string;
  /** The environment's position in the config's `environments`. */
  envIndex: number;
  /** The top level, by position as load.ts decides it: a named environment may be called default too. */
  isTop: boolean;
  key: string;
  /** Unread because a string there holds a home path (decision 21). */
  home: boolean;
  /** Taken from the top level, where it is written. */
  inherited: boolean;
}

/**
 * The keys that may hide a binding. A computed part empties the key it sits in (collect/config/normalize.ts), so only a
 * key that can hold a binding hides one: `*` (everything), `env` (every named environment) or a binding key other than
 * `vars`. A binding key is also listed for an entry without a name, such as `assets` without `binding`; that one hides
 * nothing. A string that holds a home path is not read (decision 21), so a binding key it sits in hides as a computed
 * one does, and so does a key that holds one, which may be a binding kind as any key FlarePlan does not know.
 */
function hiddenKeys(config: ProjectConfig): HiddenKey[] {
  const computed = computedKeys(config.dynamic);
  const homeHides = (u: EnvConfig["unresolved"][number]) => u.reason === HOME_PATH_REASON && (REACHING_KEYS.has(u.key) || u.key === HOME_UNKNOWN_KEY);
  const hides = (u: EnvConfig["unresolved"][number]) =>
    u.key === "*" || u.key === "env" || (REACHING_KEYS.has(u.key) && computed.has(u.key)) || homeHides(u);
  return config.environments.flatMap((env, envIndex) =>
    env.unresolved.filter(hides).map((u) => ({ env: env.name, envIndex, isTop: envIndex === 0, key: u.key, home: u.reason === HOME_PATH_REASON, inherited: u.inherited === true })),
  );
}

/**
 * Where a hidden key is written. A key name that holds a home path has no key to point at, so the config as a whole;
 * a key an environment takes from the top level is written at the top level.
 */
function hiddenPath(file: string, h: HiddenKey): string {
  if (h.key === HOME_UNKNOWN_KEY) return file;
  const scope = h.isTop || h.inherited ? "" : `env.${h.env}.`;
  return keyPlace(file, `${scope}${h.key}`);
}

/** The refusal for keys that may hide a binding a test can reach: one error per place, the first with the Action. */
function hiddenRefusal(config: ProjectConfig, hidden: readonly HiddenKey[], obligation: string, expected: string): RemoteBindingRefusal {
  const keys = [...new Set(hidden.map((h) => h.key))];
  // A home path is literal too, in a name (an environment's, a key) as in a value: only one without it can be read.
  const literal = hidden.some((h) => h.home) ? "literal names and values that hold no home-directory path" : "literal values";
  // A key that holds a home path has no name to give back: it is asked for in fixed words, never as unknown_keys.
  const named = keys.filter((k) => k !== HOME_UNKNOWN_KEY);
  const homeName = keys.includes(HOME_UNKNOWN_KEY);
  const asked = [
    ...(named.length > 0 ? [`the Wrangler config gives ${named.join(", ")} as ${literal}`] : []),
    ...(homeName ? ["every key name in the Wrangler config holds no home-directory path (rename or remove the one that does)"] : []),
  ];
  const fix = makeAction(`attest:${obligation}:config`, {
    kind: "ask_user",
    actor: "user",
    blocking: [obligation],
    template: "attest_config_dynamic",
    params: { keys: named.join(","), ...(homeName ? { home_key_name: true } : {}) },
    argv: ["attest", obligation],
    doneWhen: `${asked.join(", and ")}, so every binding a test can reach is known`,
  });
  // A key each environment takes from the top level is one place. Deduplicated in full, then cut to fit an error.
  const paths = [...new Set(hidden.map((h) => hiddenPath(config.file, h)))].map(shownErrorPath);
  const infos = paths.map((path, i): ErrorInfo => ({ code: "E_REMOTE_BINDING", path, expected, got: "config_unresolved", ...(i === 0 ? { fix } : {}) }));
  // A path names an environment of its own by its name, a config string: listed, once (decision 16).
  const shownEnvs = hidden.filter((h) => !h.isTop && !h.inherited && h.key !== HOME_UNKNOWN_KEY);
  const untrusted = pushUnlisted([], shownEnvs.map((h): Untrusted => ({ source: `${config.file}#environments[${h.envIndex}].name`, provenance: "observed", text: h.env })));
  return new RemoteBindingRefusal(infos, untrusted);
}

const READABLE_CONFIG = "a Wrangler config FlarePlan can read, so the bindings a test can reach are known";
const missingConfig = (m: Model) => new RemoteBindingRefusal([{
  code: "E_REMOTE_BINDING", path: "flareplan.yaml#config", expected: READABLE_CONFIG, got: "config_unresolved", fix: configQuestion(m.settings, m),
}], []);

/** A literal dotted key can spell a nested path or coincide with a binding. Only a token disambiguates those. */
function missingNameGrants(touched: readonly Reach[], allow: ReadonlySet<string>): Reach[] {
  const counts = new Map<string, number>();
  for (const t of touched) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
  return touched.filter(t => TOKEN.test(t.name) || !allow.has(t.name) || (t.reach === "unknown_key" && counts.get(t.name) !== 1));
}

/**
 * The bindings a run would reach on real resources: every remote one, every one that may be remote, every key
 * FlarePlan does not know, and with `--remote` every binding (spec §9.5); and a level-2 or level-3 obligation, whose
 * test may reach them another way. A config FlarePlan cannot read is not "no remote bindings", so it refuses too.
 */
export function remoteRefusal(m: Model, argv: readonly string[], allow: ReadonlySet<string>, obligation: string, level = 1, registered?: RegisteredTest): RemoteBindingRefusal | null {
  const config = m.config;
  if (!config) return missingConfig(m);
  const hidden = hiddenKeys(config);
  if (hidden.length > 0) return hiddenRefusal(config, hidden, obligation, READABLE_CONFIG);
  const touched = reachOfRun(config, argv, obligation, level);
  if (remoteFlag(argv) && touched.every((t) => t.reach === "level")) {
    return new RemoteBindingRefusal([{ code: "E_REMOTE_BINDING", path: "test.args", expected: "no --remote: the config names no binding it would reach", got: "--remote" }], []);
  }
  // An item of the token's form is a token, never a name. Given tokens of which none is this run's were given for the
  // config, the test and what the run reached when the user said yes; that has changed since, so the user decides again.
  const tokens = [...allow].filter((a) => TOKEN.test(a));
  if (touched.length === 0) {
    // attest finds nothing that needs the user's OK. Names track no change, so given here they allow and refuse nothing.
    // No Action carries a token for such a run: one given here was given for something else (an earlier config or test,
    // say). Say so, rather than run as if an OK stood (review of PR #24, CR2).
    if (tokens.length === 0) return null;
    const fix = makeAction(`attest:${obligation}:remote-not-needed`, {
      kind: "run_obligation",
      actor: "agent",
      blocking: [obligation],
      template: "attest_remote_not_needed",
      argv: ["attest", obligation],
      doneWhen: "attest ran the test without --allow-remote",
    });
    return new RemoteBindingRefusal([{ code: "E_REMOTE_BINDING", path: "argv", expected: REMOTE_NOT_NEEDED, got: "token_changed", fix }], []);
  }
  const token = reachToken(config, touched, argv, obligation, level, registered);
  if (tokens.includes(token)) return null;
  const changed = tokens.length > 0;
  const missing = missingNameGrants(touched, allow);
  if (!changed && missing.length === 0) return null;
  // A line output clips, cleans or redacts, one that spells a home path, or one whose target the model does not keep in
  // full does not show what the token allows: the person reads it in the config.
  const unshown = touched.filter((t) => t.reach !== "level" && (t.partial || holdsHomePath(t.text) || !shownInFull(t.text)));
  const unknown = touched.filter((t) => t.reach === "remote_unknown" || t.reach === "unknown_key").length;
  // Counts and the token only: binding names are the repository's text, listed in untrusted[] below.
  const fix = makeAction(`attest:${obligation}:remote`, {
    kind: "ask_user",
    actor: "user",
    blocking: [obligation],
    template: unknown === touched.length ? "attest_remote_unknown" : "attest_remote_binding",
    params: { count: touched.length, ...(unknown > 0 ? { remote_unknown: unknown } : {}), ...(level >= 2 ? { level } : {}) },
    argv: ["attest", obligation, "--allow-remote", token],
    doneWhen: "the user decided whether this test may read and write these real resources",
  });
  const problems: ErrorInfo[] = [
    ...(changed ? [{ code: "E_REMOTE_BINDING" as const, path: "argv", expected: TOKEN_CHANGED, got: "token_changed" }] : []),
    ...missing.map((t): ErrorInfo => ({ code: "E_REMOTE_BINDING", path: shownErrorPath(t.path), expected: REACH_EXPECTED[t.reach], got: reachName(t) })),
    ...unshown.map((t): ErrorInfo => ({ code: "E_REMOTE_BINDING", path: shownErrorPath(t.path), expected: NOT_SHOWN_IN_FULL, got: "not_shown_in_full" })),
  ];
  const infos = problems.map((p, i): ErrorInfo => (i === 0 ? { ...p, fix } : p));
  // Everything the token covers, also what a name allowed already: the user's OK is for all of it. The level entry is
  // FlarePlan's own text; only what the config names is the repository's.
  // Decision 21 reads no config string that holds a home path, but a line joins several, and joined they can spell one,
  // or output's cut can leave one at its end (`/root` from `/rooted`): such a line is left out, as home paths never
  // leave the machine. Its not_shown_in_full item stays, the token keeps its
  // raw text, and what its errors still show is listed on its own (decision 16), as for a line output cannot show in
  // full. Each text whole, never a piece cut from a longer string a pattern may redact as one (a key's last dotted part
  // from a JWT, say): the name only when `got` shows it, and the key path. Never one whose shown form holds a home path.
  // Each text once, at the first place found.
  const lines = touched.filter((t) => t.reach !== "level");
  const listed = (text: string): Untrusted => ({ source: `config ${config.file}`, provenance: "observed", text });
  const homeShown = (text: string) => holdsHomePath(text) || holdsHomePath(shownText(text));
  const shownNames = (t: Reach) =>
    [...(reachName(t) === t.name ? [t.name] : []), ...(t.place ? [t.place] : [])].filter((n) => !homeShown(n));
  const untrusted = pushUnlisted([], [
    ...lines.filter((t) => !homeShown(t.text)).map((t) => listed(t.text)),
    ...lines.filter((t) => homeShown(t.text) || !shownInFull(t.text)).flatMap((t) => shownNames(t).map(listed)),
  ]);
  return new RemoteBindingRefusal(infos, untrusted);
}

function baseEnv(): Record<string, string> {
  // vitest outside CI writes a missing snapshot and passes the assertion: a pass on a value the run wrote itself. With
  // CI set and UPDATE_SNAPSHOT unset, every vitest version writes none, unless the user's vitest config sets `update`,
  // which wins. Not UPDATE_SNAPSHOT=none: before vitest 4.1 any value of it means "rewrite every snapshot".
  const env: Record<string, string> = { NO_COLOR: "1", CI: "1" };
  for (const k of PASS_THROUGH) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

async function registeredTest(root: StateRoot, d: Decision, o: Obligation): Promise<string> {
  let text: string;
  try {
    text = await readFileCapped(await safePath(root.repo, o.test.file), MAX_TEST_BYTES);
  } catch (e) {
    if (!(e instanceof FlareplanError)) throw e;
    // The reason stays (hard_link, symlink, too_large): the agent must see what to change.
    throw new FlareplanError(e.code, { path: o.test.file, expected: "the registered test file, inside the repository", got: e.code === "E_NOT_FOUND" ? "missing" : (e.info.got ?? "unreadable") });
  }
  const now = digestText(text);
  // A changed file is no longer the registered (and possibly reviewed) test: register it again first.
  if (now !== o.test.file_digest) {
    throw new FlareplanError("E_REVISION_CONFLICT", {
      path: o.test.file,
      expected: o.test.file_digest,
      got: now,
      fix: makeAction(`attest:${o.id}:test-changed`, {
        kind: "resolve_conflict",
        actor: "agent",
        blocking: [d.id],
        template: "attest_test_changed",
        // An update of a recorded decision names it and the revision it is based on (spec §6.7).
        params: { existing: d.id, expect_revision: d.revision },
        argv: ["review", "<proposal.json>"],
        doneWhen: `the proposal names decision.existing ${d.id} with expect_revision, and the decision records the current digest of the registered test for ${o.id}`,
      }),
    });
  }
  return text;
}

const FINGERPRINT_CONCURRENCY = 16;
const MAX_SETTINGS_BYTES = 256 * 1024;
const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Runs `fn` over `items` with bounded concurrency, short-circuiting and returning null if any item returns null. */
async function mapBoundedOrNull<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R | null>): Promise<R[] | null> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const i = next++;
      if (i >= items.length) return;
      const value = await fn(items[i]!);
      if (value === null) {
        failed = true;
        return;
      }
      results[i] = value;
    }
  }));
  return failed ? null : results;
}

/** Change times and file identities catch writes or replacements whose original bytes were restored before rescanning. */
async function codeFingerprints(root: StateRoot, m: Model, files: readonly string[]): Promise<Digest | null> {
  const paths = [...new Set([...m.code.files.map((f) => f.path), ...files])];
  const entries = await mapBoundedOrNull(paths, FINGERPRINT_CONCURRENCY, async (path) => {
    try {
      const s = await lstat(await safePath(root.repo, path), { bigint: true });
      if (!s.isFile() || s.nlink !== 1n) return null;
      return [path, String(s.dev), String(s.ino), String(s.ctimeNs), String(s.mtimeNs)];
    } catch {
      return null;
    }
  });
  if (entries === null) return null;
  entries.sort((a, b) => byCodeUnit(a[0]!, b[0]!));
  return digest(entries);
}

/** Metadata and content digest of flareplan.yaml so settings changes trigger a fallback CodeSnapshot rebuild. */
async function settingsFingerprint(root: StateRoot): Promise<Digest | null> {
  try {
    const path = await safePath(root.root, "flareplan.yaml");
    const s = await lstat(path, { bigint: true });
    if (!s.isFile() || s.nlink !== 1n) return null;
    const text = await readFileCapped(path, MAX_SETTINGS_BYTES, { retryTransientHardLink: true });
    return digest([String(s.dev), String(s.ino), String(s.ctimeNs), String(s.mtimeNs), digestText(text)]);
  } catch {
    return null;
  }
}

function direntKind(e: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): string {
  if (e.isSymbolicLink()) return "l";
  if (e.isDirectory()) return "d";
  if (e.isFile()) return "f";
  return "o";
}

/**
 * Metadata and sorted entry listing for every directory probed during `buildCodeSnapshot` (or a missing sentinel on
 * ENOENT). Combining lstat with readdir catches fast entry changes even on coarse filesystem timestamps.
 */
async function probedDirsFingerprint(repo: string, dirs: readonly string[]): Promise<Digest | null> {
  if (dirs.length === 0) return null;
  const entries = await mapBoundedOrNull(dirs, FINGERPRINT_CONCURRENCY, async (dir) => {
    try {
      const full = await safePath(repo, dir);
      const s = await lstat(full, { bigint: true });
      if (!s.isDirectory()) return null;
      const names = (await readdir(full, { withFileTypes: true }))
        .map((e) => `${e.name}\0${direntKind(e)}`)
        .sort(byCodeUnit);
      return [dir, "dir", String(s.dev), String(s.ino), String(s.ctimeNs), String(s.mtimeNs), ...names];
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || (e instanceof FlareplanError && e.code === "E_NOT_FOUND")) {
        return [dir, "missing"];
      }
      return null;
    }
  });
  if (entries === null) return null;
  entries.sort((a, b) => byCodeUnit(a[0]!, b[0]!));
  return digest(entries);
}

/** Parse in a child, as with the static code scan. Only the bounds of a recognized passing test are eligible. */
async function propagationBound(text: string, run: RunOutcome): Promise<number | null> {
  const title = run.passedTestTitle;
  if (title === undefined || !text.includes("MAX_SECONDS")) return null;
  const worker = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./propagation-bound-worker.ts" : "./propagation-bound-worker.js", import.meta.url));
  return new Promise((done) => {
    const child = spawn(process.execPath, [worker], { env: {}, timeout: 5_000, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { out += chunk; });
    child.on("error", () => done(null));
    child.stdin.on("error", () => done(null));
    child.on("close", (code) => done(code === 0 && /^\d/.test(out) && Number.isFinite(Number(out)) ? Number(out) : null));
    child.stdin.end(JSON.stringify({ text, title }));
  });
}

/** privateDir/attest/<run>.json: this machine ran it (spec §9.5). Counts and hashes only. */
const runRel = (run: Digest) => `attest/${run.slice("sha256:".length)}.json`;

/**
 * The runs recorded under this machine's private state, each with the reason recorded for it (null: it passed); a
 * run only in the repository ran elsewhere. A record whose reason FlarePlan does not know reads "not recorded here".
 */
export async function localRuns(root: StateRoot, runs: readonly Digest[]): Promise<Map<Digest, RunReason | "not recorded here" | null>> {
  const out = new Map<Digest, RunReason | "not recorded here" | null>();
  for (const run of runs) {
    let text: string;
    try {
      text = await readFileCapped(await safePath(root.privateDir, runRel(run)), 64 * 1024);
    } catch (e) {
      if (e instanceof FlareplanError && e.code === "E_NOT_FOUND") continue;
      out.set(run, "not recorded here");
      continue;
    }
    let reason: unknown;
    try {
      const record = JSON.parse(text) as { run?: unknown; reason?: unknown } | null;
      const parsed = ObligationRun.safeParse(record?.run);
      reason = parsed.success && parsed.data.run === run && parsed.data.local ? record?.reason : undefined;
    } catch {
      reason = undefined;
    }
    out.set(run, reason === null || RUN_REASONS.includes(reason as RunReason) ? (reason as RunReason | null) : "not recorded here");
  }
  return out;
}

/** Only a recognized private record establishes that a run happened here. */
export function runLocation(runs: ReadonlyMap<string, unknown> | undefined, run: string): "here" | "elsewhere, not run here" | "unknown" {
  if (runs === undefined) return "unknown";
  if (!runs.has(run)) return "elsewhere, not run here";
  const reason = runs.get(run);
  return reason === null || RUN_REASONS.includes(reason as RunReason) ? "here" : "unknown";
}

const runnerParam = (runner: string) => (/^[A-Za-z0-9_.-]{1,60}$/.test(runner) ? runner : "<runner>");

/** What to do after a run that gave no verdict on the code; running it again as it is helps only after a timeout. */
export function followUp({ decision: d, obligation: o, reason: mainReason, control_reason: controlReason, propagation_bound_unverified, stale_deps, scan_gaps }: AttestOutcome): Action[] {
  const reason = mainReason ?? (unidentifiedFile(controlReason) || controlReason === "test_files_mismatch" ? controlReason : null);
  if (reason === "killed") {
    return [makeAction(`attest:${o.id}:killed`, { kind: "run_obligation", actor: "agent", blocking: [d.id], template: "attest_killed", argv: ["attest", o.id], doneWhen: `${o.id} has a run that finished within 300 s` })];
  }
  if (reason === "summary_unreadable") {
    return [
      makeAction(`attest:${o.id}:summary`, {
        kind: "ask_user",
        actor: "user",
        blocking: [o.id],
        template: "attest_summary_unreadable",
        params: { runner: runnerParam(o.test.runner) },
        argv: ["attest", o.id],
        doneWhen: "config.json under FLAREPLAN_HOME uses node --test or a Vitest runner that can write the built-in JSON report requested by attest",
      }),
    ];
  }
  if (unidentifiedFile(reason)) {
    return [
      makeAction(`attest:${o.id}:${reason}`, {
        kind: "ask_user",
        actor: "user",
        blocking: [o.id],
        template: `attest_${reason}`,
        argv: ["attest", o.id],
        doneWhen: "config.json under FLAREPLAN_HOME runs Vitest with its built-in JSON reporter available and attest reads the registered file's absolute path from that report",
      }),
    ];
  }
  if (reason === "test_files_mismatch") {
    return [
      makeAction(`attest:${o.id}:files`, {
        kind: "resolve_conflict",
        actor: "agent",
        blocking: [d.id],
        template: "attest_test_files_mismatch",
        params: { existing: d.id, expect_revision: d.revision },
        argv: ["review", "<proposal.json>"],
        doneWhen: `${o.id} runs only the registered file. Adjust the test path in review or the Vitest runner configuration in config.json so that it selects that file alone.`,
      }),
    ];
  }
  const unexamined = stale_deps?.unexamined;
  if (!unexamined?.length && stale_deps && (stale_deps.missing.length > 0 || stale_deps.changed.length > 0)) {
    const missingCount = new Set(stale_deps.missing).size;
    const changedCount = new Set(stale_deps.changed).size;
    const detail: string[] = [];
    if (missingCount > 0) detail.push(`${missingCount} missing`);
    if (changedCount > 0) detail.push(`${changedCount} changed`);
    return [
      makeAction(`attest:${o.id}:stale-deps`, {
        kind: "resolve_conflict",
        actor: "agent",
        blocking: [d.id],
        template: "obligation_stale_decision",
        params: { existing: d.id, expect_revision: d.revision },
        argv: ["review", "<proposal.json>"],
        doneWhen: `Update decision.existing ${d.id} with expect_revision against the current code (${detail.join(", ")} cited dependency file(s)). Then attest ${o.id} again.`.slice(0, 300),
      }),
    ];
  }
  if (unexamined?.length || scan_gaps?.length) {
    const uniqueGapCount = new Set(scan_gaps ?? unexamined).size;
    return [
      makeAction(`attest:${o.id}:scan-incomplete`, {
        kind: "ask_user",
        actor: "user",
        blocking: [d.id],
        template: "obligation_code_scan_incomplete",
        params: { gap_count: uniqueGapCount, reason: "code_scan_incomplete" },
        argv: ["check"],
        doneWhen: `Restore readable, statically discoverable source for the ${uniqueGapCount} skipped input(s), then attest ${o.id} again.`.slice(0, 300),
      }),
    ];
  }
  if (propagation_bound_unverified) {
    return [makeAction(`attest:${o.id}:propagation-bound`, {
      kind: "resolve_conflict", actor: "agent", blocking: [d.id], template: "attest_propagation_bound_unverified",
      params: { existing: d.id, expect_revision: d.revision },
      argv: ["review", "<proposal.json>"],
      doneWhen: "The decision registers the single test at the path generated by the propagation-measure template with a permitted Vitest runner, an immutable seconds measurement, and the terminal numeric guard. Attest records the required upper limit and a failing negative control.",
    })];
  }
  return [];
}

/** Node options that consume the next argv token as their value (plus `-r`, `-C`); excludes eval/run flags. */
const NODE_VALUE_FLAGS = new Set([
  "-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions",
  "--env-file", "--env-file-if-exists", "--input-type", "--title", "--unhandled-rejections",
  "--dns-result-order", "--max-http-header-size", "--max-old-space-size", "--max-old-space-size-percentage",
  "--v8-pool-size", "--diagnostic-dir", "--report-directory", "--report-dir", "--report-filename", "--report-signal",
  "--redirect-warnings", "--heapsnapshot-signal", "--heapsnapshot-near-heap-limit", "--disable-proto",
  "--disable-warning", "--icu-data-dir", "--openssl-config", "--tls-cipher-list", "--tls-keylog", "--use-largepages",
  "--cpu-prof-dir", "--cpu-prof-interval", "--cpu-prof-name", "--heap-prof-dir", "--heap-prof-interval",
  "--heap-prof-name", "--debug-port", "--inspect-port", "--inspect-publish-uid", "--secure-heap", "--secure-heap-min", "--trace-event-categories",
  "--trace-event-file-pattern", "--trace-require-module", "--network-family-autoselection-attempt-timeout",
  "--localstorage-file", "--allow-fs-read", "--allow-fs-write", "--snapshot-blob", "--process-timeout",
  "--watch-path", "--watch-kill-signal", "--experimental-package-map", "--vfs-load",
  "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-skip-pattern",
  "--test-concurrency", "--test-isolation", "--experimental-test-isolation",
  "--test-shard", "--test-timeout", "--test-global-setup", "--test-rerun-failures",
  "--test-random-seed", "--test-coverage-branches", "--test-coverage-functions", "--test-coverage-lines",
  "--test-coverage-include", "--test-coverage-exclude", "--experimental-test-tag-filter",
]);

/**
 * Only a direct `node`/`nodejs` `[options...] --test [options...] [--]` invocation qualifies for the Node summary
 * path (which skips Vitest's JSON file-identity check). Wrappers, positional script/file arguments, or `--test` after
 * `--` fail closed through the Vitest JSON reporter path.
 */
function nodeTestFlagIndex(runner: readonly string[]): number {
  const exe = basename(runner[0]!.replaceAll("\\", "/"));
  if (!/^node(?:js)?(?:\.exe)?$/i.test(exe)) return -1;
  let flagIndex = -1;
  for (let i = 1; i < runner.length; i++) {
    const arg = runner[i]!;
    if (arg === "--") return i === runner.length - 1 ? flagIndex : -1;
    const canon = arg.startsWith("--") ? `--${arg.slice(2).replaceAll("_", "-")}` : arg;
    if (NODE_VALUE_FLAGS.has(canon)) {
      if (i + 1 >= runner.length) return -1;
      i++;
      continue;
    }
    if (!arg.startsWith("-")) return -1;
    if (arg === "--test" && flagIndex < 0) flagIndex = i;
  }
  return flagIndex;
}

/** Runs the obligation's registered test and its negative control, then records the run on the decision. */
export async function attest(root: StateRoot, obligationId: string, opts: { now: string; allowRemote: string[]; exec: ExecFn }): Promise<AttestOutcome> {
  assertId(obligationId, "OBL");
  const m = await loadModel(root, { now: opts.now });
  const { d, o } = findObligation(m.decisions, obligationId);
  // A person's waiver is not undone by an agent's run: whether it stands is the user's call.
  if (o.status === "waived") {
    throw new FlareplanError("E_NOT_ALLOWED", {
      path: o.id,
      expected: "an obligation that a person has not waived",
      got: "waived",
      fix: makeAction(`attest:${o.id}:waived`, {
        kind: "ask_user",
        actor: "user",
        blocking: [o.id],
        template: "attest_obligation_waived",
        params: { decision: d.id },
        argv: ["explain", d.id],
        doneWhen: `the user decided whether ${o.id} stays waived (explain ${d.id} shows the reason); while it is, attest does not run it and what needs its test stays unproven`,
      }),
    });
  }

  const config = await loadUserConfig();
  const runners = config?.runners ?? {};
  const runner = runners[o.test.runner];
  if (!runner || runner.length === 0) {
    const names = Object.keys(runners);
    throw new FlareplanError("E_NOT_ALLOWED", {
      path: `config.json#runners`,
      expected: "a runner listed in config.json under FLAREPLAN_HOME",
      got: o.test.runner,
      allowed: names,
      did_you_mean: didYouMean(o.test.runner, names),
      fix: makeAction(`attest:${o.id}:runner`, {
        kind: "ask_user",
        actor: "user",
        blocking: [o.id],
        template: config ? "attest_runner_not_allowed" : "attest_no_runner_config",
        params: { runner: runnerParam(o.test.runner) },
        argv: ["attest", o.id],
        doneWhen: "config.json under FLAREPLAN_HOME lists this runner",
      }),
    });
  }
  const nodeTest = nodeTestFlagIndex(runner);
  const node = nodeTest >= 0;
  // Node stops parsing options at a positional file or --. Add the record's options while it is parsing --test.
  const argv = node
    ? [...runner.slice(0, nodeTest + 1), ...o.test.args, ...runner.slice(nodeTest + 1), o.test.file]
    : [...runner, o.test.file, ...o.test.args];
  checkArgv(argv, o.test.file);
  checkTestArgs(o.test.args, node);
  const overlay = o.negative_control?.env ?? {};
  checkControlEnv(overlay);
  const testText = await registeredTest(root, d, o);
  if (!m.config) throw missingConfig(m);
  const inputs = await runInputs(root.repo, node ? null : runner, m.config.file, o.test.file, testText);
  if ("problem" in inputs) {
    const { problem, path } = inputs;
    const expected = problem === "config"
      ? "Use a single static Vitest config under its root without custom modules, plugins, project selectors or Miniflare overrides. For a Workers pool, set a literal wrangler.configPath matching FlarePlan's config."
      : "Use readable JS, TS or JSON files and package.json manifests inside the repository, with literal relative imports and one target per path. Remove computed imports, aliases, automatic mocks, custom environment directives, module loaders, links and secret files.";
    const fix = makeAction(`attest:${o.id}:${problem}-unresolved`, {
      kind: "ask_user", actor: "user", blocking: [o.id], template: `attest_${problem}_unresolved`,
      argv: ["attest", o.id], doneWhen: expected,
    });
    throw new RemoteBindingRefusal([{ code: "E_REMOTE_BINDING", path: shownErrorPath(path), expected, got: "config_unresolved", fix }], []);
  }
  // Vitest looks up a relative --config as a module and can prefer a file above --root. Pin the one we read.
  const runArgv = [...argv];
  if (inputs.config) {
    const index = argv.findIndex((arg) => arg === "--config" || arg.startsWith("--config="));
    const absolute = resolve(root.repo, inputs.config);
    if (index >= 0) {
      if (argv[index] === "--config") runArgv[index + 1] = absolute;
      else runArgv[index] = `--config=${absolute}`;
    }
  }
  const registered = { test: o.test, negative_control: o.negative_control, run_inputs: inputs.digest };
  const refusal = remoteRefusal(m, argv, new Set(opts.allowRemote), o.id, o.level, registered);
  if (refusal) throw refusal;
  const { names: remote, token } = remoteAllowed(m, argv, o.id, o.level, registered);
  const probedDirs = codeSnapshotProbedDirs(m.code);
  const [fingerprints, settingsFp, dirsFp] = await Promise.all([
    codeFingerprints(root, m, inputs.files),
    settingsFingerprint(root),
    probedDirsFingerprint(root.repo, probedDirs),
  ]);
  const codeChangedError = () => new FlareplanError("E_REVISION_CONFLICT", {
    path: "code",
    expected: "the same scanned inputs throughout both test runs",
    got: "changed_or_unreadable",
    fix: makeAction(`attest:${o.id}:code-changed`, {
      kind: "run_obligation", actor: "agent", blocking: [d.id], template: "attest_code_changed",
      argv: ["attest", o.id, ...(token ? ["--allow-remote", token] : [])],
      doneWhen: "the scanned inputs stay unchanged and readable throughout the attestation",
    }),
  });
  const verifyRunInputs = async () => {
    await registeredTest(root, d, o);
    if (fingerprints === null) throw codeChangedError();
    const [currentFingerprints, inputsUnchanged, currentSettingsFp, currentDirsFp] = await Promise.all([
      codeFingerprints(root, m, inputs.files),
      inputs.unchanged(),
      settingsFingerprint(root),
      probedDirsFingerprint(root.repo, probedDirs),
    ]);
    if (currentFingerprints !== fingerprints || !inputsUnchanged) {
      throw codeChangedError();
    }
    if (
      settingsFp !== null && currentSettingsFp === settingsFp &&
      dirsFp !== null && currentDirsFp === dirsFp
    ) {
      return;
    }
    const snapshot = await buildCodeSnapshot(root.repo, await loadSettings(root), opts.now);
    if (snapshot.digest !== m.code.digest) {
      throw codeChangedError();
    }
  };
  const env = baseEnv();
  const main = await runOnce(opts.exec, runArgv, env, root, o.test.file, o.test.runner, node, verifyRunInputs);
  await verifyRunInputs();
  const reason = judge(main);
  const inconclusive = unidentifiedFile(reason);
  const status = reason === null ? "passed" : inconclusive ? "open" : "failed";
  let control: { result: ObligationRun["negative_control"]; reason: AttestOutcome["control_reason"] } = {
    result: "not_run",
    reason: status === "passed" ? "no_negative_control" : inconclusive ? "main_run_inconclusive" : "main_run_failed",
  };
  let controlDigest: Digest | null = null;
  if (reason === null && o.negative_control) {
    // FlarePlan's own switch goes last, so the overlay cannot turn it off.
    const ran = await runOnce(opts.exec, runArgv, { ...env, ...overlay, [NEGATIVE_CONTROL_VAR]: "1" }, root, o.test.file, o.test.runner, node, verifyRunInputs);
    await verifyRunInputs();
    control = controlOf(ran);
    controlDigest = ran.outputDigest;
  }

  const inputsDigest = digest({
    argv,
    file_digest: o.test.file_digest,
    run_inputs: inputs.digest,
    cwd: digestText(root.repo),
    env: digest(env),
    negative_control: o.negative_control,
    code: m.code.digest,
    remote_allowed: remote,
  });
  const outputDigest = digest({ main: main.outputDigest, control: controlDigest });
  const depDrift = staleCodeDeps(m, d);
  const scanGaps = codeScanGaps(m.code);
  const codeDigest = depsDigest(m, d);
  const hasUnexaminedDeps = depDrift.unexamined.length > 0;
  const hasStaleDeps = !hasUnexaminedDeps && (depDrift.missing.length > 0 || depDrift.changed.length > 0);
  const effectiveScanGaps = scanGaps.length > 0 ? scanGaps : depDrift.unexamined;
  const hasScanGaps = hasUnexaminedDeps || (!hasStaleDeps && scanGaps.length > 0);
  const bound = reason === null ? await propagationBound(testText, main) : null;
  const counted = main.fileReason === null ? (main.summary?.counted ?? 0) : 0;
  const run: ObligationRun = {
    run: digest({ obligation: o.id, inputs: inputsDigest, at: opts.now, output: outputDigest, exit: main.exit, counted, control: control.result }),
    at: opts.now,
    exit_code: main.exit,
    tests_counted: counted,
    output_digest: outputDigest,
    inputs_digest: inputsDigest,
    negative_control: control.result,
    local: true,
    ...(codeDigest ? { code_digest: codeDigest } : {}),
    ...(bound !== null ? { max_seconds: bound, bound_checked: true as const, bound_check: "immutable_native_comparison" as const } : {}),
    remote_allowed: remote,
  };
  const obligationStatus = reason === null && codeDigest === undefined ? "open" : status;
  const strength = obligationStatus !== "passed" ? "none" : control.result === "failed_as_expected" ? "strong" : "weak";
  const obligation: Obligation = { ...o, status: obligationStatus, last_run: run, strength };

  // This machine's record first: a revision conflict on the ledger must not lose the fact that it ran here.
  const path = await safePath(root.privateDir, runRel(run.run));
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `${JSON.stringify({ obligation: o.id, decision: d.id, run, status: obligationStatus, strength, reason, control_reason: control.reason })}\n`, 0o600);

  const { revision, parent_revision: _p, updated_at: _u, updated_by: _b, schema_version: _s, kind: _k, ...content } = d;
  const ledger = await openLedger(root);
  const decision = await ledger.write(
    "Decision",
    { ...content, obligations: d.obligations.map((x) => (x.id === o.id ? obligation : x)) },
    { expectRevision: revision, actor: "flareplan", now: opts.now },
  );
  const isTemplateObligation = /^OBL-(?:concurrent-claims|duplicate-delivery|batch-partial-failure|propagation-measure)-[0-9a-f]{8}-/.test(o.id)
    || /^flareplan-tests\/(?:concurrent-claims|duplicate-delivery|batch-partial-failure|propagation-measure)-.*-[0-9a-f]{8}\.test\.ts$/.test(o.test.file);
  const matchesPropagation = (ob: Obligation, key: string) =>
    ob.id.startsWith(`OBL-${obligationKey("propagation-measure", key)}-`) || ob.test.file === obligationFile("propagation-measure", key);
  const claims = d.candidates.find((c) => c.key === o.candidate)?.claims ?? [];
  const needsBound = reason === null && bound === null && m.requirements.some(({ id, input }) =>
    typeof input.semantics.max_propagation_seconds === "number" && input.links?.code?.some((key) =>
      matchesPropagation(o, key) ||
      (!isTemplateObligation && key.startsWith("kv.flag-read:") && d.requirements.includes(id) && o.candidate === d.selected &&
        !d.obligations.some((other) => other.candidate === d.selected && other.id !== o.id && matchesPropagation(other, key)) &&
        claims.some((claim) => claim.about === id && claim.evidence.some((ev) => "code" in ev && ev.code === key)))));
  const codeUntrusted = reason === null && hasScanGaps ? codeSnapshotUntrusted(m.code) : [];
  return {
    decision,
    obligation,
    reason,
    control_reason: control.reason,
    ...(needsBound ? { propagation_bound_unverified: true } : {}),
    ...(reason === null && hasStaleDeps ? { stale_deps: depDrift } : {}),
    ...(reason === null && hasScanGaps ? { scan_gaps: effectiveScanGaps } : {}),
    ...(codeUntrusted.length > 0 ? { code_untrusted: codeUntrusted } : {}),
  };
}
