import { realpathSync } from "node:fs";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { confirmedAbsentPaths, keptConditionReviews } from "../changes/predicates.ts";
import { actionsOf, makeAction } from "../core/actions.ts";
import { type Digest, digest, digestText, merkle } from "../core/canonical.ts";
import { fileCheckCache, loadModel, readObligationTests, runChecks } from "../core/engine.ts";
import { FlareplanError } from "../core/errors.ts";
import { containsHomePath, currentHome, expandHomePath } from "../core/home-path.ts";
import { KEY_RE, legacyId, makeId } from "../core/ids.ts";
import { openLedger, type RecordContent } from "../core/ledger.ts";
import { acquireLock } from "../core/lock.ts";
import { cleanOrphanPublishLink, isPrivateRoot, openReadableFile, readFileCapped, rootModes, safePath, type StateRoot, writeFileAtomic } from "../core/paths.ts";
import type { Action, ErrorInfo, Untrusted } from "../core/schema/actions.ts";
import { CodeKey } from "../core/schema/common.ts";
import { ProposalInput } from "../core/schema/inputs.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult, Decision, DecisionDeps, Obligation } from "../core/schema/records.ts";
import { type MadrLang, madrLangOf, renderMadr } from "../report/madr.ts";
import { ALL_RULES } from "../rules/index.ts";
import { configUntrusted } from "../rules/config-untrusted.ts";
import { checkControlEnv, isSecretsFile } from "./attest.ts";
import { CODE_GLOBS_VERSION, codeWatchDigest, isLegacyIncompatibleCodeGlob, matchesCodeGlob, normalizeCodePath } from "./code-watch.ts";
import { assertProposalDigestLocked, codeFile, currentBase, factDigest, notExamined, type ProposalBase, proposalFile, readBase, validateProposal, writeBaseLocked } from "./proposal.ts";
import { withEditLock } from "./requirements.ts";

const MAX_PROPOSAL_BYTES = 1024 * 1024;
const MAX_TEST_BYTES = 1024 * 1024;

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

function tildePath(path: string): string | null {
  const raw = currentHome().replace(/[\\/]+$/, "");
  if (raw.length <= 1 || /^[a-z]:$/i.test(raw)) return null;
  if (inside(path, raw)) return `~${path.slice(raw.length)}`;
  try {
    const real = realpathSync(raw).replace(/[\\/]+$/, "");
    if (real !== raw && real.length > 1 && !/^[a-z]:$/i.test(real) && inside(path, real)) {
      return `~${path.slice(real.length)}`;
    }
  } catch {
    // Home directory may not exist (e.g. setHome() in tests or unset HOME).
  }
  return null;
}

/**
 * How output names a file for the next command: relative to the repo (the CLI's default cwd) when inside it,
 * `~`-prefixed when inside the user's home directory, state-root-relative when an external path would otherwise
 * expose a standard home-path pattern, else absolute.
 */
export function cliPath(root: StateRoot, path: string): string {
  if (inside(path, root.repo)) return relative(root.repo, path);
  const homeRel = tildePath(path);
  if (homeRel !== null) return homeRel;
  if (containsHomePath(path) && inside(path, root.root)) return relative(root.root, path);
  return path;
}

/**
 * Resolves a CLI file argument (proposal or judgments) against `cwd`, expanding a leading `~/` or `~\` against
 * `currentHome()` first so non-shell invocations of follow-up argv arrays work reliably. Falls back to `root.root`
 * for state-root-relative paths emitted when an external `--state-dir` matches a standard home-path pattern.
 */
export async function resolveAgentFile(root: StateRoot, cwd: string, raw: string): Promise<string> {
  const expanded = expandHomePath(raw);
  const fromCwd = resolve(cwd, expanded);
  if (isAbsolute(expanded) || isSecretsFile(raw)) return fromCwd;
  try {
    await lstat(fromCwd);
    return fromCwd;
  } catch {
    const inState = await safePath(root.root, expanded).catch(() => null);
    if (inState && (await lstat(inState).then(() => true, () => false))) return inState;
    return fromCwd;
  }
}

/**
 * Reads agent-written JSON (a proposal, judgments) only from inside the repo or the state root, and never a secrets
 * file, by its own name or through a link (spec §8.1). `arg` names the file for a follow-up command (cliPath).
 */
export async function readAgentJson(root: StateRoot, file: string, expected: string): Promise<{ value: unknown; rel: string; arg: string; path: string; rawDigest: Digest }> {
  const secrets = () => new FlareplanError("E_NOT_ALLOWED", { path: basename(file), expected, got: "secrets_file" });
  if (isSecretsFile(file)) throw secrets();
  const expanded = expandHomePath(file);
  let real: string;
  try {
    real = await realpath(resolve(expanded));
  } catch {
    throw new FlareplanError("E_NOT_FOUND", { path: file, expected });
  }
  if (isSecretsFile(real)) throw secrets();
  if (!inside(real, root.repo) && !inside(real, root.root)) {
    throw new FlareplanError("E_OUT_OF_ROOT", { path: file, expected: "a file inside the repository or the state root" });
  }
  const inStateRoot = inside(real, root.root);
  const rel = relative(inStateRoot ? root.root : root.repo, real);
  const arg = cliPath(root, real);
  try {
    const key = basename(real, ".json");
    if (inStateRoot && KEY_RE.test(key) && real === join(root.root, proposalFile(key))) {
      await cleanOrphanPublishLink(real, await safePath(root.privateDir, "publish").catch(() => undefined));
    }
    const raw = await readFileCapped(real, MAX_PROPOSAL_BYTES, inStateRoot ? { retryTransientHardLink: true } : undefined);
    return { value: JSON.parse(raw), rel, arg, path: real, rawDigest: digestText(raw) };
  } catch (e) {
    if (e instanceof FlareplanError) throw e;
    throw new FlareplanError("E_VALIDATION", { path: rel, expected: "JSON", got: "invalid_json" });
  }
}

async function obligationsOf(root: StateRoot, p: ProposalInput, decisionId: string, previous: readonly Obligation[]): Promise<Obligation[]> {
  const out: Obligation[] = [];
  for (const [i, c] of p.candidates.entries()) {
    for (const [j, o] of (c.obligations ?? []).entries()) {
      if (o.negative_control) checkControlEnv(o.negative_control.env, `/candidates/${i}/obligations/${j}/negative_control/env`);
      const at = `/candidates/${i}/obligations/${j}/test/file`;
      const secrets = () => new FlareplanError("E_NOT_ALLOWED", { path: at, expected: "a test file, never .dev.vars or .env*", got: "secrets_file" });
      // An obligation names a test the agent has already written (spec §5 step 4); its digest is recorded.
      const missing = (e: unknown): never => {
        if (!(e instanceof FlareplanError)) throw e;
        // The reason stays (hard_link, symlink, too_large): a second name, not a missing file, may be the problem.
        throw new FlareplanError(e.code, { path: at, expected: "an existing test file inside the repository", got: e.info.got ?? o.test.file });
      };
      // Refused before anything is opened: by the name given, then by the name the filesystem resolves (safePath
      // already refuses symlinks).
      if (isSecretsFile(o.test.file)) throw secrets();
      const path = await safePath(root.repo, o.test.file).catch(missing);
      if (isSecretsFile(await realpath(path).catch(() => path))) throw secrets();
      const text = await readFileCapped(path, MAX_TEST_BYTES).catch(missing);
      const freshId = makeId("OBL", o.key, `${decisionId}\0${c.key}`);
      const oldId = legacyId(freshId);
      const old = previous.find((prev) => prev.id === oldId && prev.candidate === c.key);
      out.push({
        id: old?.id ?? freshId,
        candidate: c.key,
        statement: o.statement,
        level: o.level,
        test: { runner: o.test.runner, file: o.test.file, file_digest: digestText(text), args: o.test.args ?? [] },
        negative_control: o.negative_control ?? null,
        status: "open",
        last_run: null,
        strength: "none",
        reviewed_by_human: false,
      });
    }
  }
  return out;
}

/**
 * Records only the inputs the proposal actually cites (spec §6.7): the account snapshot only when a claim cites an
 * observation, so a later `inspect --account` does not change a decision that never read the account. Unknown
 * references are left to evidence.integrity. A cited file the scan skipped keeps its digest from `keep` (the record's
 * deps), as currentBase does, so the decision still depends on it and a later change to it is still seen.
 */
function depsOf(p: ProposalInput, m: Model, obligations: Obligation[], keep?: DecisionDeps, absent?: ReadonlySet<string>): DecisionDeps {
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const codeKeys = new Set(m.code.facts.map((f) => f.key));
  const requirements: Record<string, Digest> = {};
  const facts: Record<string, Digest> = {};
  const code: Record<string, Digest> = {};
  for (const id of p.requirements) {
    const r = m.requirements.find((x) => x.id === id);
    if (r) requirements[id] = r.digest;
  }
  const cited = p.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence.map((ev) => ({ ev, selected: c.key === p.selected }))));
  const evidence = cited.map((x) => x.ev);
  const selectedCode = new Set(cited.flatMap(({ ev, selected }) => (selected && "code" in ev ? [ev.code] : [])));
  for (const { ev, selected } of cited) {
    if ("fact" in ev) {
      const f = m.facts.get(ev.fact);
      if (f) facts[ev.fact] = factDigest(f);
    } else if ("code" in ev) {
      const file = codeFile(ev.code);
      // A key only a candidate not selected cites may be gone because the decision was implemented: it keeps the
      // digest it had when it resolved (decision 13), so evidence.integrity can tell it from a key that never did.
      const historical = !selected && !selectedCode.has(ev.code);
      const d = codeKeys.has(ev.code)
        ? files.get(file)
        : (!absent?.has(file) && notExamined(m, file, true)) || historical
          ? keep?.code[ev.code]
          : undefined;
      if (d) code[ev.code] = d;
    }
  }
  for (const o of obligations) code[o.test.file] = o.test.file_digest;
  const snapshot = evidence.some((ev) => "observation" in ev) ? (m.account?.id ?? null) : null;
  return { requirements, facts, code, snapshot, rules: Object.fromEntries(ALL_RULES.map((r) => [r.id, r.version])) };
}

/**
 * The cited deps plus a baseline for each input a reconsider-when watches, without which it could never fire (spec
 * §7.1): the fact, the requirement, and the set of each glob's matching scanned files. Individual matching file
 * digests remain code dependencies, and the set digest also captures newly matching files.
 */
function withWatched(p: ProposalInput, m: Model, cited: DecisionDeps, keep?: DecisionDeps, absent?: ReadonlySet<string>): DecisionDeps {
  const deps = { ...cited, requirements: { ...cited.requirements }, facts: { ...cited.facts }, code: { ...cited.code } };
  const globs = new Map<string, Digest | null>();
  for (const w of p.not_selected.flatMap((n) => n.reconsider_when)) {
    if ("requirement_changed" in w) {
      const r = m.requirements.find((x) => x.id === w.requirement_changed);
      if (r) deps.requirements[r.id] = r.digest;
    } else if ("fact_changed" in w) {
      const f = m.facts.get(w.fact_changed);
      if (f) deps.facts[f.id] = factDigest(f);
    } else if ("code_changed" in w) {
      globs.set(w.code_changed, codeWatchDigest(m, w.code_changed));
      for (const f of m.code.files) if (!Object.hasOwn(deps.code, f.path) && matchesCodeGlob(f.path, w.code_changed)) deps.code[f.path] = f.digest;
      // When rebasing/updating during a partial scan, retain the last verified digest of unexamined watched files unless confirmed deleted.
      if (keep) {
        for (const [k, d] of Object.entries(keep.code)) {
          const path = CodeKey.safeParse(k).success ? codeFile(k) : k;
          if (!Object.hasOwn(deps.code, k) && !Object.hasOwn(deps.code, path) && matchesCodeGlob(path, w.code_changed) && !absent?.has(path) && notExamined(m, path)) {
            deps.code[path] = d;
          }
        }
      }
    }
  }
  if (globs.size === 0) return deps;
  const scanned = new Set(m.code.files.map((f) => f.path));
  const watched = [...globs.entries()].filter(([, d]) => d !== null).map(([glob]) => glob);
  const depPath = (key: string) => (CodeKey.safeParse(key).success ? codeFile(key) : key);
  const unscanned =
    watched.length === 0
      ? []
      : [...new Set(Object.keys(deps.code).map(depPath).filter((path) => !scanned.has(normalizeCodePath(path) ?? path) && watched.some((glob) => matchesCodeGlob(path, glob))))].sort();
  return {
    ...deps,
    code_globs: Object.fromEntries(globs),
    code_globs_version: CODE_GLOBS_VERSION,
    ...(unscanned.length > 0 ? { unscanned_code: unscanned } : {}),
  };
}

/**
 * `now` as a record made by `was`'s FlarePlan would hold it: an older one did not keep what only a reconsider-when
 * watches, so a watched input `was` lacks is left out, as a newer rule set is. Cited inputs are always compared.
 */
function asRecorded(was: DecisionDeps, now: DecisionDeps, cited: DecisionDeps, rebase = false): DecisionDeps {
  const keep = (part: "requirements" | "facts" | "code") =>
    rebase ? now[part] : Object.fromEntries(Object.entries(now[part]).filter(([k]) => Object.hasOwn(cited[part], k) || Object.hasOwn(was[part], k)));
  const codeGlobs = rebase
    ? now.code_globs
    : was.code_globs &&
      Object.fromEntries(
        Object.entries(was.code_globs)
          .filter(([k]) => Object.hasOwn(now.code_globs ?? {}, k))
          .map(([k, prevDigest]) => [k, isLegacyIncompatibleCodeGlob(was, k) ? prevDigest : (now.code_globs?.[k] ?? null)]),
      );
  const { code_globs_version: _v, ...restNow } = now;
  const legacyIncompatible =
    was.code_globs !== undefined &&
    Object.entries(was.code_globs).some(([k, d]) => d !== null && isLegacyIncompatibleCodeGlob(was, k));
  const version = rebase && legacyIncompatible ? now.code_globs_version : was.code_globs_version;
  return {
    ...restNow,
    requirements: keep("requirements"),
    facts: keep("facts"),
    code: keep("code"),
    code_globs: codeGlobs,
    ...(version !== undefined ? { code_globs_version: version } : {}),
    unscanned_code: was.unscanned_code,
    rules: was.rules,
  };
}

/** Decision.inputs_digest: a Merkle hash over the proposal and every recorded dependency (spec §6.3). */
export function decisionInputsDigest(proposalDigest: Digest, deps: DecisionDeps): Digest {
  const entries = (prefix: string, rec: Record<string, Digest>) => Object.entries(rec).map(([k, v]) => [`${prefix}:${k}`, v] as const);
  return merkle([
    ["proposal", proposalDigest],
    ["snapshot", digest(deps.snapshot)],
    ["rules", digest(deps.rules)],
    ...entries("requirement", deps.requirements),
    ...entries("fact", deps.facts),
    ...entries("code", deps.code),
    ...Object.entries(deps.code_globs ?? {}).map(([glob, d]) => [`code-glob:${glob}`, digest(d)] as const),
    ...(deps.code_globs_version !== undefined ? ([["code-globs-version", digest(deps.code_globs_version)]] as const) : []),
  ]);
}

/**
 * The cited facts and files that changed since the scaffold's base (spec §6.7): one error per fact or file, naming
 * it and what changed. Deps the proposal does not cite, and cited ones the base does not hold, are not compared.
 */
function changesSince(base: ProposalBase, p: ProposalInput, m: Model): ErrorInfo[] {
  const files = new Map(m.code.files.map((f) => [f.path, f.digest]));
  const out = new Map<string, ErrorInfo>();
  for (const ev of p.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence))) {
    if ("fact" in ev && Object.hasOwn(base.facts, ev.fact)) {
      const was = base.facts[ev.fact]!;
      const f = m.facts.get(ev.fact);
      const got = !f ? "removed" : f.quote_digest !== was.quote ? "quote_changed" : f.context_digest !== was.context ? "context_changed" : null;
      if (got) out.set(ev.fact, { code: "E_REVISION_CONFLICT", path: ev.fact, expected: "the fact as it was when the proposal was scaffolded", got });
    } else if ("code" in ev && Object.hasOwn(base.code, ev.code)) {
      const file = codeFile(ev.code);
      const now = files.get(file);
      const got = now ? "content_changed" : notExamined(m, file) ? "not_examined" : "removed";
      if (now !== base.code[ev.code]) out.set(file, { code: "E_REVISION_CONFLICT", path: file, expected: "the file as it was when the proposal was scaffolded", got });
    }
  }
  return [...out.values()];
}

/** What a decision's recorded inputs and the current ones disagree on (spec §6.7). A newer rule set alone is no change. */
function depsChanges(was: DecisionDeps, now: DecisionDeps, m: Model): ErrorInfo[] {
  const expected = "the input as it was when the decision was recorded";
  const out: ErrorInfo[] = [];
  for (const part of ["requirements", "facts", "code"] as const) {
    for (const k of new Set([...Object.keys(was[part]), ...Object.keys(now[part])])) {
      const [a, b] = [was[part][k], now[part][k]];
      // Code deps are code keys or, for obligations, test file paths.
      const skipped = part === "code" && notExamined(m, k.includes("#") ? codeFile(k) : k, k.includes("#"));
      if (a !== b) out.push({ code: "E_REVISION_CONFLICT", path: k, expected, got: b === undefined ? (skipped ? "not_examined" : "removed") : a === undefined ? "added" : "changed" });
    }
  }
  if (was.snapshot !== now.snapshot) out.push({ code: "E_REVISION_CONFLICT", path: "snapshot", expected, got: "changed" });
  for (const [glob, before] of Object.entries(was.code_globs ?? {})) {
    const after = now.code_globs?.[glob];
    if (before !== after) out.push({ code: "E_REVISION_CONFLICT", path: glob, expected: "the scanned file set when the decision was recorded", got: after == null ? "not_examined" : "changed" });
  }
  return out;
}

/**
 * One ADR per decision key: an existing adr/<YYYYMMDD>-<key>.md keeps its name, so a later update does not add a second
 * file. "keep" renders in the language the existing ADR was written in (English without one).
 */
export async function writeAdr(
  root: StateRoot,
  d: Decision,
  m: Model,
  lang: MadrLang | "keep",
  results: readonly CheckResult[],
  opts?: { strictRevision?: boolean },
): Promise<string> {
  const dir = await safePath(root.root, "adr");
  const modes = rootModes(root);
  await mkdir(dir, { recursive: true, ...modes.dir });
  const own = new RegExp(`^\\d{8}-${d.key}\\.md$`); // keys are [a-z0-9-], safe in a pattern
  // Under the ledger's lock and only while `d` is the ledger's revision: a slower command that read an older one must
  // not overwrite the ADR a newer command already wrote, nor return a fabricated path that does not exist.
  const release = await acquireLock(await safePath(root.root, "ledger/.lock"), 5000, "ledger/.lock");
  try {
    const existing = (await readdir(dir)).sort().find((n) => own.test(n));
    const latest = await (await openLedger(root)).read("Decision", d.id);
    if (latest?.revision !== d.revision) {
      if (existing && !opts?.strictRevision) return `adr/${existing}`;
      throw new FlareplanError("E_REVISION_CONFLICT", {
        path: `ledger/decisions/${d.id}.json`,
        expected: d.revision,
        got: latest?.revision ?? "missing",
        fix: makeAction(`adr:${d.id}:stale`, {
          kind: "resolve_conflict", actor: "agent", blocking: [d.id], template: "adr_revision_superseded",
          params: { decision: d.id }, argv: lang === "keep" ? ["review", "--adr", d.id] : ["review", "--adr", d.id, "--lang", lang], doneWhen: `the current revision of ${d.id} has its ADR written`,
        }),
      });
    }
    const name = existing ?? `${d.updated_at.slice(0, 10).replaceAll("-", "")}-${d.key}.md`;
    const rel = `adr/${name}`;
    const path = await safePath(root.root, rel);
    const old = await readFileCapped(path, MAX_PROPOSAL_BYTES).catch(() => null);
    const text = renderMadr(d, m, lang === "keep" ? ((old === null ? null : madrLangOf(old)) ?? "en") : lang, results);
    if (old !== text) await writeFileAtomic(path, text, modes.file);
    // An unchanged ADR an earlier version wrote looser is not rewritten, so tighten it in a private root. Through a
    // handle opened without following links (one name, a regular file), so a link swapped in after the read is never
    // the file that changes.
    else if (isPrivateRoot(root)) {
      const { fh } = await openReadableFile(path);
      try {
        if (((await fh.stat()).mode & 0o077) !== 0) await fh.chmod(modes.file);
      } finally {
        await fh.close();
      }
    }
    return rel;
  } finally {
    await release();
  }
}

/** Whether the proposal's base was compared: "not_found" means not compared (a hand-written proposal, or another machine). */
export type ProposalBaseStatus = "compared" | "not_found" | "rebased";

/**
 * Validates a proposal, records it as a Decision, checks the result and writes the ADR. Idempotent: the same proposal
 * over the same inputs writes nothing new. A new decision expects no record; an update must name the revision it is
 * based on. Refused, naming what changed, when a fact or file the claims cite changed since the scaffold, or an input
 * changed since this same proposal was recorded; `rebase` accepts the current inputs instead, and they become the new
 * base and, from the record's current revision, the decision's deps.
 */
export async function reviewProposal(
  root: StateRoot,
  file: string | Pick<Awaited<ReturnType<typeof readAgentJson>>, "value" | "arg" | "path" | "rawDigest">,
  opts: { now: string; rebase?: boolean; lang?: MadrLang },
): Promise<{ decision: Decision; results: CheckResult[]; actions: Action[]; untrusted: Untrusted[]; adr: string; base: ProposalBaseStatus }> {
  // MCP has already opened the fixed scaffold and checked its digest. Review those exact bytes.
  const { value, arg, path, rawDigest } = typeof file === "string" ? await readAgentJson(root, file, "a proposal JSON file") : file;
  const model = await loadModel(root, { now: opts.now });
  const [first, ...rest] = validateProposal(value, model);
  if (first) throw new FlareplanError(first.code, first, rest);
  const p = ProposalInput.parse(value);
  const { existing, expect_revision: expectRevision } = p.decision;
  // One error per change, each named (spec §6.7); the fix accepts the current inputs.
  const refuse = ([change = { code: "E_REVISION_CONFLICT" }, ...more]: ErrorInfo[], blocking: string[], template: string, about: Record<string, string>) => {
    const fix = makeAction(`${Object.values(about).join(",")}:rebase`, {
      kind: "resolve_conflict",
      actor: "agent",
      blocking,
      template,
      params: { ...about, changed: 1 + more.length },
      argv: ["review", arg, "--rebase"],
      doneWhen: `${arg} is reviewed against the current inputs`,
    });
    const { code: _code, ...info } = change;
    return new FlareplanError("E_REVISION_CONFLICT", { ...info, fix }, more);
  };

  // The base belongs to the scaffold's own file (inputs/proposals/<key>.json under the state root); a hand-written
  // proposal has none, whatever its name. The key is the real file's, so a link under another name still compares.
  const key = basename(path, ".json");
  const hasKey = KEY_RE.test(key) && path === join(root.root, proposalFile(key));
  let base: ProposalBaseStatus = hasKey && opts.rebase ? "rebased" : "not_found";
  if (hasKey && !opts.rebase) {
    const old = await readBase(root, key);
    if (old) base = "compared";
    const changes = old ? changesSince(old, p, model) : [];
    if (changes.length > 0) throw refuse(changes, existing ? [existing] : [], "proposal_inputs_changed", { proposal: key });
  }

  const proposalDigest = digest(p);
  const ledger = await openLedger(root);
  const freshId = existing ?? makeId("DEC", p.decision.key, proposalDigest);
  let current = await ledger.read("Decision", freshId);
  if (existing === null && current === null) {
    const old = await ledger.read("Decision", legacyId(freshId));
    if (old?.key === p.decision.key && old.inputs_digest === decisionInputsDigest(proposalDigest, old.deps)) current = old;
  }
  const id = current?.id ?? freshId;
  const obligations = await obligationsOf(root, p, id, current?.obligations ?? []);
  // Only a write that accepts the current inputs (--rebase, an update) keeps a skipped file's old digest: a plain
  // re-review of the same proposal is still refused, naming the file that could not be examined.
  const keepDeps = opts.rebase || existing ? current?.deps : undefined;
  const absentKeep = keepDeps
    ? await confirmedAbsentPaths(root, model, Object.keys(keepDeps.code).map((k) => (CodeKey.safeParse(k).success ? codeFile(k) : k)))
    : undefined;
  const cited = depsOf(p, model, obligations, keepDeps, absentKeep);
  const deps = withWatched(p, model, cited, keepDeps, absentKeep);
  const inputsDigest = decisionInputsDigest(proposalDigest, deps);
  // An update keeps its decision's key: the key names the decision's one ADR, so another decision's key would take
  // over that one's ADR, and a new key would leave the old ADR behind at an older revision.
  if (existing && current && p.decision.key !== current.key) {
    throw new FlareplanError("E_VALIDATION", { path: "/decision/key", expected: `the key of ${id}, which an update keeps`, got: p.decision.key, allowed: [current.key] });
  }
  // A new decision under a key a recorded one has is most likely an edited proposal that should update it; a second
  // decision would also take over the key's one ADR and leave the first without one.
  const taken = existing || current ? [] : model.decisions.filter((d) => d.key === p.decision.key);
  const [other] = taken;
  if (other) {
    throw new FlareplanError("E_REVISION_CONFLICT", {
      path: "/decision/existing",
      expected: "the ID of the decision this proposal updates, with decision.expect_revision, or a key no decision has",
      got: "null",
      allowed: taken.map((d) => d.id),
      fix: makeAction(`${other.id}:update`, {
        kind: "resolve_conflict",
        actor: "agent",
        blocking: taken.map((d) => d.id),
        template: "decision_key_taken",
        params: { decision: other.id, revision: other.revision },
        argv: ["review", arg],
        doneWhen: `${arg} updates ${other.id} (decision.existing and decision.expect_revision) or uses a key no decision has`,
      }),
    });
  }
  const writeDecision = async (): Promise<Decision> => {
    // The proposal and what it cites are unchanged. A newer rule set alone is not a reason to refuse or rewrite:
    // check evaluates the current rules anyway. Nor is a watched input an older FlarePlan did not record.
    if (current && current.inputs_digest === decisionInputsDigest(proposalDigest, asRecorded(current.deps, deps, cited, opts.rebase))) {
      return current;
    }
    // This same proposal was recorded before (its digest is part of the record's inputs digest) and an input changed:
    // refused, or with --rebase recorded again from the record's current revision, starting over as any update does.
    const own = current && !existing && decisionInputsDigest(proposalDigest, current.deps) === current.inputs_digest ? current : null;
    if (own && !opts.rebase) throw refuse(depsChanges(own.deps, asRecorded(own.deps, deps, cited), model), [id], "decision_inputs_changed", { decision: id });
    const content: RecordContent<"Decision"> = {
      id,
      key: p.decision.key,
      title: p.title,
      status: "proposed",
      review: "draft",
      requirements: p.requirements,
      context: p.context,
      drivers: p.drivers,
      candidates: p.candidates.map((c) => ({ ...c, claims: c.claims.map((cl) => ({ ...cl, by: "agent" as const, provenance: "inferred" as const })) })),
      selected: p.selected,
      not_selected: p.not_selected,
      obligations,
      deps,
      inputs_digest: inputsDigest,
      judgments: [],
    };
    // A person's judgment of a manual condition is about the world, not the proposal: it holds for a condition whose
    // candidate and text are unchanged, until its date (decision 1 of docs/superpowers/specs/2026-12-10-decisions.md).
    const kept = current ? keptConditionReviews(current, p.not_selected, opts.now) : [];
    if (kept.length > 0) content.condition_reviews = kept;
    return ledger.write("Decision", content, { expectRevision: existing ? expectRevision! : (own?.revision ?? null), actor: "agent", now: opts.now });
  };
  let decision!: Decision;
  if (hasKey && opts.rebase) {
    await withEditLock(root, async () => {
      await assertProposalDigestLocked(root, key, rawDigest);
      decision = await writeDecision();
      const citedEv = p.candidates.flatMap((c) => c.claims.flatMap((cl) => cl.evidence));
      // The old base only lends the digests of skipped files that are not confirmed deleted; an unreadable one is replaced whole.
      const old = await readBase(root, key).catch(() => null);
      const absentBase = old ? await confirmedAbsentPaths(root, model, Object.keys(old.code).map(codeFile)) : undefined;
      const now = currentBase({ facts: citedEv.flatMap((ev) => ("fact" in ev ? [ev.fact] : [])), code: citedEv.flatMap((ev) => ("code" in ev ? [ev.code] : [])) }, model, old, absentBase);
      await writeBaseLocked(root, key, { version: 1, requirement: p.requirements[0]!, created_at: opts.now, ...now });
    });
  } else {
    decision = await writeDecision();
  }
  return { decision, base, ...(await checkAndWriteAdr(root, model, decision, opts.lang ?? "en")) };
}

/** Checks the model with this decision in it and writes the decision's ADR from the same results. */
export async function checkAndWriteAdr(
  root: StateRoot,
  model: Model,
  decision: Decision,
  lang: MadrLang | "keep",
  opts?: { strictRevision?: boolean },
): Promise<{ results: CheckResult[]; actions: Action[]; untrusted: Untrusted[]; adr: string }> {
  const decisions = [...model.decisions.filter((d) => d.id !== decision.id), decision];
  const obligationTests = await readObligationTests(root, decisions);
  const m = { ...model, decisions, obligationTests };
  const results = await runChecks(m, ALL_RULES, fileCheckCache(root));
  const actions = actionsOf(results);
  return {
    results,
    actions,
    untrusted: configUntrusted(m, results, actions),
    adr: await writeAdr(root, decision, m, lang, results, opts),
  };
}

/**
 * Rewrites a decision's ADR after a command other than review changed the record (attest, decision review, obligation
 * waive), so the ADR never shows an older revision than the ledger. It keeps the ADR's language.
 */
export async function refreshAdr(root: StateRoot, decision: Decision, now: string): Promise<string> {
  return (await checkAndWriteAdr(root, await loadModel(root, { now }), decision, "keep")).adr;
}
