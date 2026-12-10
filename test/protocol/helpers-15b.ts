import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS } from "../../src/commands/index.ts";
import { digest, digestText } from "../../src/core/canonical.ts";
import type { ExecFn } from "../../src/core/io.ts";
import { makeId } from "../../src/core/ids.ts";
import { openLedger, type RecordContent } from "../../src/core/ledger.ts";
import { resolveStateRoot, type StateRoot } from "../../src/core/paths.ts";
import { type Envelope, Envelope as EnvelopeSchema } from "../../src/core/schema/actions.ts";
import type { Decision, Obligation } from "../../src/core/schema/records.ts";
import { obligationFile, obligationKey } from "../../src/rules/templates.ts";

// Shared by the 15B tests (attest, next, explain, human verbs). Every repo and FLAREPLAN_HOME is a fresh temp dir.

export const NOW = "2026-12-06T12:00:00.000Z";
export const fixture = (rel: string) => fileURLToPath(new URL(`../../fixtures/${rel}`, import.meta.url));
export const KV_SUBJECT = "kv.read-then-write:src/booking.ts#claimSlot";
export const RUNNERS = { vitest: ["pnpm", "exec", "vitest", "run"], "node-test": ["node", "--test"] };

export interface Sandbox {
  repo: string;
  home: string;
  root(): Promise<StateRoot>;
  cleanup(): Promise<void>;
}

export async function sandbox(worker = "booking-kv"): Promise<Sandbox> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "fp-15b-")));
  const repo = join(base, "repo");
  const home = join(base, "home");
  await cp(fixture(`workers/${worker}`), repo, { recursive: true });
  const saved = process.env.FLAREPLAN_HOME;
  process.env.FLAREPLAN_HOME = home;
  return {
    repo,
    home,
    root: () => resolveStateRoot({ repo }),
    async cleanup() {
      process.env.FLAREPLAN_HOME = saved;
      await rm(base, { recursive: true, force: true });
    },
  };
}

export async function writeUserConfig(s: Sandbox, runners: Record<string, string[]> = RUNNERS): Promise<void> {
  await mkdir(s.home, { recursive: true });
  await writeFile(join(s.home, "config.json"), JSON.stringify({ version: 1, runners, trusted: [] }));
}

export interface SeedOptions {
  subject?: string;
  runner?: string;
  file?: string;
  args?: string[];
  testText?: string;
  negativeControl?: Obligation["negative_control"];
  obligation?: Partial<Pick<Obligation, "id" | "status" | "strength" | "last_run" | "reviewed_by_human" | "level">>;
  /** Extra code deps, e.g. the digest of the file under test. */
  codeDeps?: Record<string, `sha256:${string}`>;
  decision?: Partial<Pick<Decision, "status" | "review" | "requirements">>;
  /** The decision key; a different key seeds another decision in the same repository. */
  key?: string;
  /** The state root to record it in; the sandbox's default root otherwise. */
  root?: StateRoot;
}

/** Writes a registered test file and a Decision whose selected candidate owns one obligation about `subject`. */
export async function seedDecision(s: Sandbox, opts: SeedOptions = {}): Promise<{ decision: Decision; obligation: Obligation }> {
  const subject = opts.subject ?? KV_SUBJECT;
  const file = opts.file ?? obligationFile("concurrent-claims", subject);
  const testText = opts.testText ?? 'import { it } from "vitest";\nit("one winner", () => {});\n';
  await mkdir(dirname(join(s.repo, file)), { recursive: true });
  await writeFile(join(s.repo, file), testText);
  const key = opts.key ?? "booking-write-path";
  const id = makeId("DEC", key, "seed");
  const obligation: Obligation = {
    id: makeId("OBL", obligationKey("concurrent-claims", subject), `${id}\0d1-conditional-update`),
    candidate: "d1-conditional-update",
    statement: "20 concurrent claims for one slot: exactly one wins",
    level: 1,
    test: { runner: opts.runner ?? "vitest", file, file_digest: digestText(testText), args: opts.args ?? [] },
    negative_control: opts.negativeControl === undefined ? { env: { BOOKING_IMPL: "kv" }, expect: "fail" } : opts.negativeControl,
    status: "open",
    last_run: null,
    strength: "none",
    reviewed_by_human: false,
    ...opts.obligation,
  };
  const content: RecordContent<"Decision"> = {
    id,
    key,
    title: "Booking write path",
    status: opts.decision?.status ?? "proposed",
    review: opts.decision?.review ?? "draft",
    requirements: opts.decision?.requirements ?? ["REQ-no-double-booking"],
    context: "Slots are confirmed with a KV get, then a put.",
    drivers: ["no double booking"],
    candidates: [
      {
        key: "status-quo",
        kind: "status-quo",
        title: "Keep the KV get then put",
        products: ["kv"],
        claims: [{ about: "REQ-no-double-booking", verdict: "contradicts", text: "KV has no atomic read-modify-write.", evidence: [{ fact: "SF-kv-no-atomic" }], by: "agent", provenance: "inferred" }],
      },
      {
        key: "d1-conditional-update",
        kind: "minimal-change",
        title: "D1 conditional UPDATE",
        products: ["d1"],
        claims: [{ about: "REQ-no-double-booking", verdict: "supports", text: "One UPDATE with WHERE and RETURNING picks one winner.", evidence: [{ fact: "SF-d1-conditional-update" }, { code: subject }], by: "agent", provenance: "inferred" }],
      },
    ],
    selected: "d1-conditional-update",
    not_selected: [{ candidate: "status-quo", state: "rejected", reason: "It cannot guarantee one winner.", reconsider_when: [{ fact_changed: "SF-kv-no-atomic" }, { after: "2027-06-01" }] }],
    obligations: [obligation],
    deps: { requirements: {}, facts: {}, code: { [file]: digestText(testText), ...opts.codeDeps }, snapshot: null, rules: {} },
    inputs_digest: digest({ seed: true }),
    judgments: [],
  };
  const decision = await (await openLedger(opts.root ?? (await s.root()))).write("Decision", content, { expectRevision: null, actor: "agent", now: NOW });
  return { decision, obligation };
}

export async function readDecision(s: Sandbox, id: string): Promise<Decision> {
  return (await (await openLedger(await s.root())).read("Decision", id))!;
}

export interface ExecCall {
  file: string;
  args: string[];
  env: Record<string, string> | undefined;
  cwd: string | undefined;
  timeoutMs: number;
}

/** Recorded runner outputs (fixtures/attest/runner-output) and the exit code each run had. */
export const EXIT: Record<string, number | null> = {
  "vitest-pass": 0,
  "vitest-fail": 1,
  "vitest-empty": 1,
  "vitest-skip": 0,
  "vitest-throw": 1,
  "vitest-log": 0,
  "node-pass": 0,
  "node-fail": 1,
  "node-empty": 0,
  "node-throw": 1,
  "node-skip": 0,
  "node-fake-vitest": 0,
};

export const runnerOutput = (name: string) => readFile(fixture(`attest/runner-output/${name}.txt`), "utf8");

/**
 * A fake ExecFn: the main run prints `main`, the negative-control run (FLAREPLAN_NEGATIVE_CONTROL=1) prints `control`.
 * The recording's paths become the sandbox root and the test file the runner was given (or `ran`).
 */
export async function writeVitestReport(args: readonly string[], results: { name: string; statuses: string[]; title?: string }[]) {
  const option = "--outputFile.json=";
  const report = args.find((a) => a.startsWith(option))?.slice(option.length);
  if (!report) return;
  const testResults = results.map(({ name, statuses, title }) => ({ name, assertionResults: statuses.map((status) => ({ status, title: title ?? "one winner" })) }));
  await writeFile(report, JSON.stringify({ testResults }));
}

const vitestStatuses: Record<string, string[]> = {
  "vitest-pass": ["passed", "passed"], "vitest-fail": ["failed", "passed"], "vitest-log": ["passed"],
  "vitest-empty": [], "vitest-throw": [], "vitest-skip": ["skipped", "todo"],
};

export function fakeRunner(outputs: { main: string; control?: string; killed?: boolean; ran?: string; title?: string }, calls: ExecCall[] = []): ExecFn {
  return async (file, args, opts) => {
    const { cwd } = opts;
    calls.push({ file, args, env: opts.env, cwd, timeoutMs: opts.timeoutMs });
    if (outputs.killed) return { stdout: "", stderr: "", code: null, signal: "SIGTERM" };
    const name = opts.env?.FLAREPLAN_NEGATIVE_CONTROL === "1" ? (outputs.control ?? outputs.main) : outputs.main;
    const ran = outputs.ran ?? args.find((a) => /\.test\.[cm]?[jt]s$/.test(a));
    if (cwd && ran && vitestStatuses[name]) await writeVitestReport(args, [{ name: join(cwd, ran), statuses: vitestStatuses[name], title: outputs.title }]);
    const recorded = await runnerOutput(name);
    const stdout = cwd === undefined ? recorded : recorded.replace("/tmp/example-repo", () => cwd);
    return { stdout: ran === undefined ? stdout : stdout.replace(/\btest\/[a-z-]+\.test\.(?:ts|mjs)\b/g, ran), stderr: "", code: EXIT[name] ?? 1, signal: null };
  };
}

export const noExec: ExecFn = async () => {
  throw new Error("this test never runs a program");
};

export async function run(s: Sandbox, argv: string[], exec: ExecFn = noExec, now = NOW): Promise<{ exit: number; env: Envelope; raw: string }> {
  const [name, ...rest] = argv;
  let out = "";
  const exit = await COMMANDS[name!]!([...rest, "--json"], {
    cwd: s.repo,
    now,
    exec,
    fetcher: async () => {
      throw new Error("this test never fetches");
    },
    stdout: (t) => (out += t),
  });
  return { exit, env: EnvelopeSchema.parse(JSON.parse(out)), raw: out };
}

/** Runs `fn` with process.stdin.isTTY forced to `value`, then restores it. */
export async function withTty<T>(value: boolean, fn: () => Promise<T>): Promise<T> {
  const saved = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true, writable: true });
  try {
    return await fn();
  } finally {
    if (saved) Object.defineProperty(process.stdin, "isTTY", saved);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}
