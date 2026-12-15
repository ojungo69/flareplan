import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { actionsOf, makeAction, NOT_INITIALIZED } from "../core/actions.ts";
import { digest } from "../core/canonical.ts";
import { FlareplanError } from "../core/errors.ts";
import { type LedgerProblem, type LedgerRecords, openLedger } from "../core/ledger.ts";
import { flareplanHome, type StateRoot } from "../core/paths.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { renderSummary } from "../report/markdown.ts";
import { hasCountedFail } from "../rules/index.ts";
import { type Command, runCommand, stateRootFor, summaryOf } from "./context.ts";

export type Problem =
  | "symlink"
  | "special_file"
  | "unreadable"
  | "permissions"
  | "home_unwritable"
  | "state_root_outside"
  | "too_many_entries"
  | "depth_limit"
  | LedgerProblem["problem"];

const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 8;
const FS_ERRORS: ReadonlySet<string> = new Set(["EACCES", "EPERM", "ENOTDIR", "ELOOP"]);

const MESSAGES: Record<Problem, string> = {
  symlink: "A symbolic link inside the state root. FlarePlan never follows it; remove it or replace it with a regular file.",
  special_file: "Not a regular file or directory (a pipe, socket or device). Remove it.",
  unreadable: "FlarePlan could not read this entry, so its content is unchecked.",
  permissions: "Group or other users can access this private FlarePlan path. Run chmod go-rwx on it.",
  home_unwritable:
    "FlarePlan cannot create its private state under the FlarePlan home (permission denied or read-only). Fix the owner or mode of that directory, or set FLAREPLAN_HOME to a writable one.",
  state_root_outside: "The state root resolves outside the repository and the FlarePlan home. Fix the symlink or --state-dir.",
  too_many_entries: "The state root holds more entries than doctor scans, so the rest is unchecked. Remove old files, or inspect the rest by hand.",
  depth_limit: "A directory nests deeper than doctor scans, so what is below it is unchecked. Flatten it or inspect it by hand.",
  out_of_band_edit:
    "This ledger file was edited outside FlarePlan: its content no longer matches its revision. FlarePlan writes no new revision on it. Restore it from git: review records decisions only, `sources add` checks a fact against its live page again, and `changes` records an impact again only while its predicate still fires.",
  bad_schema: "This ledger file is not a valid FlarePlan record. Restore it from git.",
  bad_id: "This ledger file name is not a valid record ID, or does not match its content. Remove or rename it.",
  missing_event: "This ledger record has no matching entry in events.jsonl: a write was interrupted after the record changed. Restore the record from git.",
};
const SEVERITY: Record<Problem, CheckResult["severity"]> = {
  symlink: "high",
  special_file: "high",
  unreadable: "medium",
  permissions: "medium",
  home_unwritable: "high",
  state_root_outside: "high",
  too_many_entries: "low",
  depth_limit: "low",
  out_of_band_edit: "high",
  bad_schema: "high",
  bad_id: "medium",
  missing_event: "high",
};
const NOT_LOOKED_AT: Partial<Record<Problem, "other" | "too_deep" | "too_large">> = { unreadable: "other", depth_limit: "too_deep", too_many_entries: "too_large" };
const LEDGER: ReadonlySet<Problem> = new Set(["out_of_band_edit", "bad_schema", "bad_id", "missing_event"]);

// A file name is external text: no control or bidi characters, and bounded.
const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿]/g, "?").slice(0, 300);

// A decision can also be recorded anew: delete the file and review a proposal for it whose decision.existing is null.
// Nothing records a deleted fact or impact the same way, so for those only restoring the file is offered.
const DECISION_EDIT =
  "This decision record was edited outside FlarePlan: its content no longer matches its revision. FlarePlan writes no new revision on it. Restore it from git, which keeps its ID. Or delete it and review a proposal for it whose decision.existing is null: that records a new decision with a new ID, and impacts and suppressions that name the old ID do not carry over.";

/** One fail result per problem. The path is the subject only, never part of an Action. */
export function problemResult(problem: Problem, path: string): CheckResult {
  const rule = LEDGER.has(problem) ? `ledger.${problem}` : "doctor.state-root";
  const subject = printable(path);
  const decisionEdit = problem === "out_of_band_edit" && path.startsWith("ledger/decisions/");
  const action = makeAction(`${problem}:${path}`, {
    kind: "resolve_conflict",
    actor: "user",
    // A template of its own: actions with one why are merged, and their options with them.
    template: decisionEdit ? "state_out_of_band_edit_decision" : `state_${problem}`,
    argv: ["doctor"],
    doneWhen: `doctor reports no ${problem} for this path`,
    ...(problem === "out_of_band_edit" ? { options: decisionEdit ? ["restore-from-git", "delete-and-review-again"] : ["restore-from-git"] } : {}),
  });
  return {
    rule,
    rule_version: 1,
    rule_kind: "deterministic",
    subject,
    // A scan limit means "not examined", never a failure and never a pass.
    status: problem === "too_many_entries" || problem === "depth_limit" ? "unknown" : "fail",
    freshness: "current",
    provenance: "observed",
    severity: SEVERITY[problem],
    message: decisionEdit ? DECISION_EDIT : MESSAGES[problem],
    evidence: [],
    // The path itself, or everything below it, was not looked at: say so instead of listing it as examined.
    scope: NOT_LOOKED_AT[problem] ? { examined: [], not_examined: [{ item: subject, reason: NOT_LOOKED_AT[problem] }] } : { examined: [subject], not_examined: [] },
    actions: [action],
    inputs_digest: digest({ rule, problem, path }),
    reused: false,
  };
}

export interface VerifiedLedger {
  problems: { problem: Problem; path: string }[];
  records: LedgerRecords | null;
}

/** ledger.verifyAndLoad as results. An unreadable ledger directory (a symlink) is itself a problem, not a crash. */
export async function verifyLedger(root: StateRoot): Promise<VerifiedLedger> {
  try {
    const { problems, records } = await (await openLedger(root)).verifyAndLoad();
    return { problems: problems.map((p) => ({ problem: p.problem, path: p.file })), records };
  } catch (e) {
    if (e instanceof FlareplanError && e.code === "E_SYMLINK") return { problems: [{ problem: "unreadable", path: "ledger" }], records: null };
    // An unreadable ledger directory (EACCES from readdir) is a finding too, not an internal error.
    if (FS_ERRORS.has((e as NodeJS.ErrnoException).code ?? "")) return { problems: [{ problem: "unreadable", path: "ledger" }], records: null };
    throw e;
  }
}

/** ledger.verify as results. An unreadable ledger directory (a symlink) is itself a problem, not a crash. */
export async function ledgerProblems(root: StateRoot): Promise<{ problem: Problem; path: string }[]> {
  return (await verifyLedger(root)).problems;
}

export interface Walk {
  problems: { problem: Problem; path: string }[];
  entries: number;
}

/** Opens and closes at once: O_NOFOLLOW so a link swapped in after lstat is not followed, O_NONBLOCK so a pipe cannot hang. */
async function canRead(path: string): Promise<boolean> {
  try {
    await (await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)).close();
    return true;
  } catch {
    return false;
  }
}

/** lstat every entry; a symlink or special file is reported and never followed. `private` also checks the mode bits. */
export async function walk(dir: string, rel: string, depth: number, acc: Walk, isPrivate: boolean, skip: ((full: string, rel: string) => boolean) | null = null, limits = { entries: MAX_ENTRIES, depth: MAX_DEPTH }): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(dir)).sort();
  } catch {
    acc.problems.push({ problem: "unreadable", path: rel || "." });
    return;
  }
  for (const name of names) {
    if (++acc.entries > limits.entries) {
      if (acc.entries === limits.entries + 1) acc.problems.push({ problem: "too_many_entries", path: rel || "." });
      return;
    }
    const path = rel === "" ? name : `${rel}/${name}`;
    const full = join(dir, name);
    let st;
    try {
      st = await lstat(full);
    } catch {
      acc.problems.push({ problem: "unreadable", path });
      continue;
    }
    if (st.isFile() && !(await canRead(full))) acc.problems.push({ problem: "unreadable", path });
    if (st.isSymbolicLink()) acc.problems.push({ problem: "symlink", path });
    else if (!st.isDirectory() && !st.isFile()) acc.problems.push({ problem: "special_file", path });
    else if (isPrivate && (st.mode & 0o077) !== 0) acc.problems.push({ problem: "permissions", path });
    if (st.isDirectory() && !skip?.(full, path)) {
      if (depth < limits.depth) await walk(full, path, depth + 1, acc, isPrivate, skip, limits);
      else acc.problems.push({ problem: "depth_limit", path });
    }
  }
}

export async function walkHome(root: StateRoot, limits = { entries: MAX_ENTRIES, depth: MAX_DEPTH }): Promise<Walk> {
  // The private home holds raw account IDs in snapshots, so its mode bits matter (spec §6.1). It is walked
  // whether or not the state root exists yet: another project's snapshots live there too.
  const priv: Walk = { problems: [], entries: 0 };
  // The check cache and the attest records grow with every edit; each gets its own entry budget so they cannot hide snapshots/.
  const bulk = new Map<string, string>();
  await walk(root.home, "", 0, priv, true, (full, rel) => {
    if (full === root.root) return true; // the state root has its own pass above
    if (!/^state\/[a-f0-9]{16}\/(checks|attest)$/.test(rel)) return false;
    bulk.set(full, rel);
    return true;
  }, limits);
  for (const [dir, rel] of bulk) {
    // A link here was already reported by the walk above; never follow it.
    if (!(await lstat(dir).catch(() => null))?.isDirectory()) continue;
    const sub: Walk = { problems: [], entries: 0 };
    await walk(dir, rel, 0, sub, true, (full) => full === root.root, limits);
    priv.problems.push(...sub.problems);
    priv.entries += sub.entries;
  }
  const homeMode = ((await lstat(root.home).catch(() => null))?.mode ?? 0) & 0o077;
  if (homeMode !== 0) priv.problems.push({ problem: "permissions", path: "." });
  return priv;
}

/** flareplan doctor: the state root and the private home, checked without following any link (spec §14). */
export const doctor: Command = (argv, ctx) =>
  runCommand(ctx, "doctor", argv, {}, async ({ flags, positionals }) => {
    if (positionals.length > 0) throw new FlareplanError("E_VALIDATION", { path: "argv", expected: "no arguments", got: positionals.join(" ") });
    const stateDir = typeof flags["state-dir"] === "string" ? flags["state-dir"] : undefined;
    const found: { problem: Problem; path: string }[] = [];
    let entries = 0;
    let root: StateRoot | null = null;
    try {
      root = await stateRootFor(flags, ctx);
    } catch (e) {
      // A state root that is a link or points elsewhere cannot be resolved; that is the finding.
      if (e instanceof FlareplanError && (e.code === "E_STATE_ROOT" || e.code === "E_SYMLINK")) {
        found.push({ problem: e.code === "E_SYMLINK" ? "symlink" : "state_root_outside", path: stateDir === undefined ? ".flareplan" : "--state-dir" });
      } else if (["EACCES", "EPERM", "EROFS"].includes((e as NodeJS.ErrnoException | null)?.code ?? "")) {
        // Resolving the root creates the private state dir; a home we cannot write is the problem doctor exists to name.
        found.push({ problem: "home_unwritable", path: "<home>" });
      } else throw e;
    }
    let initialized = true;
    if (root) {
      const top = await lstat(root.root).catch(() => null);
      // resolveStateRoot resolves links before we see the path, so lstat the configured paths ourselves (spec §14).
      const configured = stateDir === undefined ? join(root.repo, ".flareplan") : resolve(ctx.cwd, stateDir);
      const label = stateDir === undefined ? ".flareplan" : "--state-dir";
      if ((await lstat(configured).catch(() => null))?.isSymbolicLink()) found.push({ problem: "symlink", path: label });
      if ((await lstat(flareplanHome()).catch(() => null))?.isSymbolicLink()) found.push({ problem: "symlink", path: "<home>" });
      if (top === null) initialized = false;
      else {
        const acc: Walk = { problems: [], entries: 0 };
        // A --state-dir under the private home holds the same raw account IDs, so it gets the mode check too.
        await walk(root.root, "", 0, acc, root.root.startsWith(root.home + sep));
        found.push(...acc.problems, ...(await ledgerProblems(root)));
        entries += acc.entries;
      }
      const priv = await walkHome(root);
      found.push(...priv.problems.map((p) => ({ ...p, path: p.path === "." ? "<home>" : `<home>/${p.path}` })));
      entries += priv.entries;
    }
    const results = found.map((f) => problemResult(f.problem, f.path));
    const actions = [...actionsOf(results), ...(initialized ? [] : [NOT_INITIALIZED])];
    const summary = !initialized
      ? "state root does not exist yet"
      : results.length === 0
        ? `no problems (${entries} entries checked)`
        : summaryOf(results, actions, `${results.length} problems: `);
    return { parts: { results, actions, errors: [], summary, failed: hasCountedFail(results, false) }, render: renderSummary };
  });
