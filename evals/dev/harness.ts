// Runs one dev case (evals/dev/NN-*/case.yaml) in process; the format is documented in evals/dev/README.md.
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse as parseYaml } from "yaml";
import * as z from "zod";
import { COMMANDS } from "../../src/commands/index.ts";
import type { ExecFn, Fetcher } from "../../src/core/io.ts";
import { ActionKind, Envelope } from "../../src/core/schema/actions.ts";
import { Freshness, Key, Provenance, RelPath, Severity, SfId, Status } from "../../src/core/schema/common.ts";

const Pattern = z.record(z.string(), z.unknown());
// basis: facts that justify an expectation about Cloudflare. spec: the spec section behind a tool-behaviour expectation.
const meta = { basis: z.array(SfId).min(1).optional(), spec: z.string().optional(), step: z.int().min(1).optional() };

const Expectation = z.union([
  z.strictObject({
    rule: z.string(),
    status: Status,
    subject: z.string().optional(),
    freshness: Freshness.optional(),
    provenance: Provenance.optional(),
    severity: Severity.optional(),
    reused: z.boolean().optional(),
    ...meta,
  }),
  z.strictObject({ result: Pattern, ...meta }),
  z.strictObject({ absent: Pattern, ...meta }),
  z.strictObject({ every_result: Pattern, ...meta }),
  z.strictObject({ action_kind: ActionKind, ...meta }),
  z.strictObject({ action: Pattern, ...meta }),
  z.strictObject({ not_in_output: z.array(z.string().min(1)).min(1), ...meta }),
  z.strictObject({ not_in_actions: z.array(z.string().min(1)).min(1), ...meta }),
  z.strictObject({ no_exec: z.literal(true), ...meta }),
  z.strictObject({ fetched_only: z.array(z.string()), ...meta }),
]);
export type Expectation = z.infer<typeof Expectation>;

const Step = z.union([
  z.strictObject({ run: z.array(z.string()).min(1), exit: z.int().min(0).max(5).optional() }),
  z.strictObject({ append: z.strictObject({ file: RelPath, text: z.string() }) }),
  z.strictObject({ write: z.strictObject({ file: RelPath, from: z.string() }) }),
  z.strictObject({ serve: z.record(z.string(), z.string()) }),
  z.strictObject({ account: z.string() }),
]);
export type Step = z.infer<typeof Step>;

export const DevCase = z.strictObject({
  id: z.string().regex(/^\d\d$/),
  title: z.string(),
  domain: z.enum(["discovery", "review", "change"]),
  answerable: z.boolean(),
  owner: z.string(),
  red: z.literal(true).optional(),
  repo: z.string(),
  overlay: z.string().optional(),
  home: z.string().optional(),
  repos: z.record(Key, z.string()).optional(),
  account: z.string().optional(),
  fetch: z.record(z.string(), z.string()).optional(),
  steps: z.array(Step).min(1),
  expect: z.array(Expectation).min(1),
});
export type DevCase = z.infer<typeof DevCase>;

export async function loadCase(dir: string): Promise<DevCase> {
  return DevCase.parse(parseYaml(await readFile(join(dir, "case.yaml"), "utf8")));
}

const POSITIVE = ["rule", "result", "every_result", "action_kind", "action"];
const exists = (p: string) => stat(p).then(() => true, () => false);

/** Problems in a case file that would otherwise only surface as an "expected" failure of a red case. */
export async function validateCase(caseDir: string, c: DevCase, seedIds: ReadonlySet<string>): Promise<string[]> {
  const problems: string[] = [];
  const at = (p: string) => resolve(caseDir, p);
  if (!caseDir.split("/").at(-1)?.startsWith(`${c.id}-`)) problems.push(`id ${c.id} does not match the directory name`);
  if (!c.expect.some((e) => POSITIVE.some((k) => k in e))) problems.push("no positive expectation");
  if (!c.expect.some((e) => e.basis)) problems.push("no expectation cites a basis fact");
  for (const [i, e] of c.expect.entries()) {
    for (const id of e.basis ?? []) if (!seedIds.has(id)) problems.push(`expect[${i}]: basis ${id} is not in catalog/facts.seed.json`);
    if ("rule" in e && !e.basis) problems.push(`expect[${i}]: a rule expectation needs a basis`);
    if (!e.basis && !e.spec) problems.push(`expect[${i}]: cite a basis fact or a spec section`);
    if (e.step !== undefined && !(c.steps[e.step - 1] && "run" in c.steps[e.step - 1]!)) problems.push(`expect[${i}]: step ${e.step} is not a run step`);
  }
  // A misspelled account path would make replayExec fail, and the case would silently test a "cf failed" run.
  const files = [c.repo, c.overlay, c.home, c.account, ...Object.values(c.repos ?? {}), ...Object.values(c.fetch ?? {})];
  for (const s of c.steps) {
    if ("account" in s) files.push(s.account);
    if ("write" in s) files.push(s.write.from);
    if ("serve" in s) files.push(...Object.values(s.serve));
  }
  for (const f of files) if (f !== undefined && !(await exists(at(f)))) problems.push(`missing file: ${f}`);
  return problems;
}

/** What one case run produced; expectations are checked against this. */
export interface CaseRun {
  /** Indexed like `steps`; null for steps that are not `run`. */
  envelopes: (Envelope | null)[];
  stdout: string[];
  execCalls: { file: string; args: string[] }[];
  fetched: string[];
  /** Every file under each repo's .flareplan/ and under FLAREPLAN_HOME after the last step. */
  written: { path: string; text: string }[];
}

/** Recorded cf runs: any directory below `dir` holding argv.json, stdout.json, stderr.txt, exit.txt and optionally signal.txt. */
async function findRecording(dir: string, args: string[]): Promise<string | null> {
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && e.name === "argv.json" && isDeepStrictEqual(JSON.parse(await readFile(join(e.parentPath, e.name), "utf8")), args)) {
      return e.parentPath;
    }
  }
  return null;
}

const readOr = (path: string, fallback: string) => readFile(path, "utf8").catch(() => fallback);

function replayExec(account: () => string | null, calls: CaseRun["execCalls"]): ExecFn {
  return async (file, args) => {
    calls.push({ file, args: [...args] });
    const dir = account();
    const hit = dir ? await findRecording(dir, args) : null;
    if (!hit) return { stdout: "", stderr: "", code: 1, signal: null };
    const signal = (await readOr(join(hit, "signal.txt"), "")).trim();
    return {
      stdout: await readOr(join(hit, "stdout.json"), ""),
      stderr: await readOr(join(hit, "stderr.txt"), ""),
      code: signal ? null : Number((await readOr(join(hit, "exit.txt"), "1")).trim()),
      signal: signal || null,
    };
  };
}

function fakeFetcher(serve: Map<string, string>, fetched: string[]): Fetcher {
  return async (url) => {
    fetched.push(url.href);
    const file = serve.get(url.href);
    if (!file) return { status: 404, contentType: "text/plain", body: "", finalUrl: url.href };
    return { status: 200, contentType: "text/markdown; charset=utf-8", body: await readFile(file, "utf8"), finalUrl: url.href };
  };
}

async function readTree(root: string): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const e of await readdir(root, { withFileTypes: true, recursive: true }).catch(() => [])) {
    if (e.isFile()) out.push({ path: join(e.parentPath, e.name), text: await readFile(join(e.parentPath, e.name), "utf8") });
  }
  return out;
}

async function copyFilled(from: string, to: string, fill: (s: string) => string): Promise<void> {
  for (const { path, text } of await readTree(from)) {
    const dst = join(to, path.slice(from.length));
    await mkdir(dirname(dst), { recursive: true });
    await writeFile(dst, fill(text));
  }
}

// One minute per step, so records written by different steps carry different times.
const stepTime = (i: number) => new Date(Date.UTC(2026, 11, 6, 12, i, 0)).toISOString();

/** Copies the repos to a temp dir, points FLAREPLAN_HOME there and runs the steps through COMMANDS. */
export async function runCase(caseDir: string, c: DevCase): Promise<CaseRun> {
  const at = (p: string) => resolve(caseDir, p);
  const tmp = await realpath(await mkdtemp(join(tmpdir(), `fp-dev-${c.id}-`)));
  const savedHome = process.env.FLAREPLAN_HOME;
  const home = join(tmp, "home");
  const repos: Record<string, string> = { main: join(tmp, "repo") };
  const main = repos.main!;
  const fill = (s: string) =>
    s.replace(/\{\{(?:repo:([a-z0-9-]+)|home)\}\}/g, (m, name?: string) => (name === undefined ? home : (repos[name] ?? m)));
  const run: CaseRun = { envelopes: [], stdout: [], execCalls: [], fetched: [], written: [] };
  try {
    process.env.FLAREPLAN_HOME = home;
    await mkdir(home, { recursive: true });
    await cp(at(c.repo), main, { recursive: true });
    if (c.overlay) await cp(at(c.overlay), main, { recursive: true });
    for (const [name, path] of Object.entries(c.repos ?? {})) {
      repos[name] = join(tmp, "repos", name);
      await cp(at(path), repos[name], { recursive: true });
    }
    if (c.home) await copyFilled(at(c.home), home, fill);
    let account = c.account ? at(c.account) : null;
    const serve = new Map(Object.entries(c.fetch ?? {}).map(([u, f]) => [u, at(f)]));
    const exec = replayExec(() => account, run.execCalls);
    const fetcher = fakeFetcher(serve, run.fetched);

    for (const [i, step] of c.steps.entries()) {
      run.envelopes.push(null);
      run.stdout.push("");
      if ("append" in step) await appendFile(join(main, step.append.file), step.append.text);
      else if ("write" in step) await cp(at(step.write.from), join(main, step.write.file));
      else if ("serve" in step) for (const [u, f] of Object.entries(step.serve)) serve.set(u, at(f));
      else if ("account" in step) account = at(step.account);
      else {
        const [name = "", ...rest] = step.run.map(fill);
        const command = COMMANDS[name];
        if (!command) throw new Error(`step ${i + 1}: command not implemented yet: ${name}`);
        let out = "";
        const exit = await command([...rest, "--json"], { cwd: main, now: stepTime(i), exec, fetcher, stdout: (s) => (out += s) });
        run.stdout[i] = out;
        const allowed = step.exit === undefined ? [0, 1, 4] : [step.exit];
        if (!allowed.includes(exit)) throw new Error(`step ${i + 1} (${name}) exited ${exit}, expected ${allowed.join(" or ")}:\n${out.slice(0, 3000)}`);
        run.envelopes[i] = Envelope.parse(JSON.parse(out));
      }
    }
    for (const root of [...Object.values(repos).map((r) => join(r, ".flareplan")), home]) run.written.push(...(await readTree(root)));
    return run;
  } finally {
    process.env.FLAREPLAN_HOME = savedHome;
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Subset match: an object pattern needs each of its keys to match; a non-empty array pattern needs each
 * element to match some actual element; an empty array pattern needs an empty array; scalars compare equal.
 */
export function matches(actual: unknown, pattern: unknown): boolean {
  if (Array.isArray(pattern)) {
    if (!Array.isArray(actual)) return false;
    return pattern.length === 0 ? actual.length === 0 : pattern.every((p) => actual.some((a) => matches(a, p)));
  }
  if (pattern !== null && typeof pattern === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    return Object.entries(pattern).every(([k, p]) => matches((actual as Record<string, unknown>)[k], p));
  }
  return Object.is(actual, pattern);
}

/** Every object at any depth, so a pattern finds a record however a command nests it. */
function* objects(v: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(v)) for (const x of v) yield* objects(x);
  else if (v !== null && typeof v === "object") {
    yield v as Record<string, unknown>;
    for (const x of Object.values(v)) yield* objects(x);
  }
}

const show = (v: unknown) => JSON.stringify(v);

/** Returns one message per unmet expectation. */
export function checkExpectations(c: DevCase, run: CaseRun): string[] {
  const failures: string[] = [];
  const envs = (step?: number) =>
    (step === undefined ? run.envelopes : [run.envelopes[step - 1] ?? null]).filter((e): e is Envelope => e !== null);
  const anyIn = (values: unknown[], pattern: unknown) => values.some((v) => [...objects(v)].some((o) => matches(o, pattern)));

  for (const [i, e] of c.expect.entries()) {
    const label = `expect[${i}] ${show(e)}`;
    const results = envs(e.step).map((env) => env.results);
    const actions = envs(e.step).flatMap((env) => [env.actions, env.errors]);
    if ("rule" in e) {
      const { basis: _b, spec: _s, step: _t, ...pattern } = e;
      if (!anyIn(results, pattern)) failures.push(`${label}: no matching result`);
    } else if ("result" in e) {
      if (!anyIn(results, e.result)) failures.push(`${label}: no matching result`);
    } else if ("absent" in e) {
      if (anyIn(results, e.absent)) failures.push(`${label}: a result matches but none should`);
    } else if ("every_result" in e) {
      const checks = results.flat().filter((r): r is Record<string, unknown> => r !== null && typeof r === "object" && "rule" in r);
      if (checks.length === 0) failures.push(`${label}: no check results`);
      const bad = checks.filter((r) => !matches(r, e.every_result));
      if (bad.length > 0) failures.push(`${label}: ${bad.length} results differ, e.g. ${show(bad[0])}`);
    } else if ("action_kind" in e) {
      if (!anyIn(actions, { kind: e.action_kind })) failures.push(`${label}: no such action`);
    } else if ("action" in e) {
      if (!anyIn(actions, e.action)) failures.push(`${label}: no such action`);
    } else if ("not_in_output" in e) {
      const texts = [...run.stdout.map((s, n) => ({ path: `stdout of step ${n + 1}`, text: s })), ...run.written];
      // Guards against a vacuous pass when nothing was captured.
      if (!texts.some((t) => t.text.length > 0)) failures.push(`${label}: no output or written file to scan`);
      for (const s of e.not_in_output) for (const t of texts) if (t.text.includes(s)) failures.push(`${label}: found ${s} in ${t.path}`);
    } else if ("not_in_actions" in e) {
      const text = show(envs().flatMap((env) => [env.actions, env.errors]));
      for (const s of e.not_in_actions) if (text.includes(s)) failures.push(`${label}: found ${s} in actions or errors`);
    } else if ("no_exec" in e) {
      if (run.execCalls.length > 0) failures.push(`${label}: exec was called ${show(run.execCalls[0])}`);
    } else if ("fetched_only" in e) {
      const extra = run.fetched.filter((u) => !e.fetched_only.includes(u));
      if (extra.length > 0) failures.push(`${label}: also fetched ${extra.join(", ")}`);
    }
  }
  return failures;
}
