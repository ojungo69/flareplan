import { makeAction } from "../core/actions.ts";
import type { Action } from "../core/schema/actions.ts";
import type { CodeFact, MigrationsUnread } from "../core/schema/code.ts";
import type { Model } from "../core/schema/model.ts";
import type { CheckResult } from "../core/schema/records.ts";
import { ATOMIC_CAPS, codeScope, factRefs, linkedButNotExamined, withProof } from "./heuristic-support.ts";
import type { Rule } from "./types.ts";

// The D1 entry a migrations key sits in: d1_databases[0].migrations_dir is in d1_databases[0].
const entryOf = (place: string) => place.replace(/\.migrations_(?:dir|pattern)$/, "");

const DONE_WHEN: Record<Exclude<MigrationsUnread["cause"], "dirs_differ">, (place: string) => string> = {
  // By outcome: an entry with a __proto__ key, or a list in the wrong shape, is written literally and still not read.
  config_hidden: (p) => `${p} is a list of objects, each with a non-empty literal string binding name and none with a spread, a computed value or a __proto__ key`,
  environments_unread: () => "the selected Wrangler config lists its named environments as a literal map with readable names and settings, or has a fully read top level with no named environments",
  pattern: (p) => `the D1 entry at ${entryOf(p)} sets no migrations_pattern, so FlarePlan reads the migrations from its migrations_dir`,
  path_unread: (p) => `${p} is a directory path that is not empty and holds no home-directory path`,
  dir_missing: (p) => `the directory that ${p} names exists in the repository`,
  // By outcome as well: the parenthesis only says what usually stops the scan.
  dir_partial: (p) =>
    `the code scan reads the migrations directory of the D1 entry at ${entryOf(p)} whole and lists nothing in it as not examined (inside the repository and readable, no symbolic link, no file name with whitespace, #, a quote or a backtick, at most 500 .sql files, none over 1 MB)`,
};

/**
 * What resolves each place where the binding's migrations were not read (decision 22). Positions only, never a config
 * string (decision 16); the ID is seeded with them, so facts of one binding share the Action, and mergeActions unites
 * their blocking lists. It blocks every linked requirement that needs a single winner (ATOMIC_CAPS), as
 * linkedButNotExamined does, so `next --for` lists it.
 */
function unreadActions(unread: readonly MigrationsUnread[], reqIds: readonly string[]): Action[] {
  const ask = (seed: string, template: string, params: Record<string, string | number>, doneWhen: string) =>
    makeAction(`${d1CheckThenAct.id}#${seed}`, { kind: "ask_user", actor: "user", blocking: [...reqIds], template, params, argv: ["check"], doneWhen });
  const differ = unread.filter((u) => u.cause === "dirs_differ").map((u) => u.config_path);
  return [
    ...unread.flatMap((u) =>
      u.cause === "dirs_differ" ? [] : [ask(u.config_path, `d1_migrations_${u.cause}`, { env_index: u.env_index, config_path: u.config_path }, DONE_WHEN[u.cause](u.config_path))],
    ),
    ...(differ.length > 0 ? [ask(differ.join(","), "d1_migrations_dirs_differ", { config_paths: differ.join(", "), count: differ.length }, `${differ.join(", ")} lead to one migrations directory`)] : []),
  ];
}

type D1Fact = Extract<CodeFact, { kind: "d1.check-then-act" }>;

/** The requirements linked to this code that need a single winner or an atomic conditional write (ATOMIC_CAPS). */
function atomicRequirements(m: Model, key: string): Model["requirements"] {
  return m.requirements.filter((r) => r.input.capabilities.some((c) => ATOMIC_CAPS.has(c)) && r.input.links?.code?.includes(key));
}

/** Whether static analysis cannot settle the race: migrations not read may hold a UNIQUE or trigger whatever the write is (decision 22), or a conflict, trigger or intervening write it cannot rule out. */
function isUnresolved(f: D1Fact): boolean {
  return (f.migrations_unread ?? []).length > 0 || Boolean(f.conflict_default_unknown || f.conflict_trigger_unknown || f.intervening_clear_unknown);
}

/** What the finding says: why static analysis cannot settle it, or what it finds missing. */
function messageOf(f: D1Fact, linked: boolean): string {
  if ((f.migrations_unread ?? []).length > 0) {
    return "FlarePlan did not read all the migrations of this D1 binding, so it cannot establish whether a UNIQUE constraint or trigger there keeps two concurrent writes from both succeeding.";
  }
  if (f.conflict_default_unknown) {
    return "The checked D1 write can skip a duplicate only if a unique key or default value produces a conflict, which static analysis cannot establish here.";
  }
  if (f.conflict_trigger_unknown) {
    return "Static analysis could not rule out an INSERT or UPDATE trigger or an unparsed constraint change affecting this table, so it cannot establish whether concurrent writes can both succeed.";
  }
  if (f.intervening_clear_unknown) {
    return "An intervening D1 DELETE or key UPDATE on this table could not be statically ruled out from overlapping the checked row, so static analysis cannot establish whether concurrent writes can both succeed.";
  }
  return linked
    ? "A requirement that needs a single winner is linked to a D1 check-then-act with no conditional write, changes() check, RETURNING or UNIQUE constraint, so two requests can both pass the check."
    : "A D1 read is followed by a write on the same table with no conditional write, changes() check, RETURNING or UNIQUE constraint. If this needs a single winner, two requests can both pass the check.";
}

/** The finding's own Actions: link the code when no requirement does, and resolve each place its migrations were not read. */
function findingActions(f: D1Fact, reqIds: readonly string[]): Action[] {
  const link = reqIds.length > 0
    ? []
    : [
        makeAction(`${d1CheckThenAct.id}:${f.key}`, {
          kind: "link_code",
          actor: "agent",
          template: "code_unlinked",
          argv: ["req", "link", "<requirement>", "--code", f.key],
          doneWhen: "a requirement that needs a single winner links to this code, or none does",
        }),
      ];
  return [...link, ...unreadActions(f.migrations_unread ?? [], reqIds)];
}

export const d1CheckThenAct: Rule = {
  id: "d1.check-then-act",
  summary:
    "A D1 SELECT followed by a write to the same table makes the check part of one atomic write (UPDATE … WHERE <the check>, with RETURNING or a changes check to see whether it won) or relies on a UNIQUE constraint, so two concurrent requests cannot both pass the check.",
  version: 64,
  kind: "heuristic",
  maturity: "reviewed",
  products: ["d1"],
  sources: ["SF-d1-conditional-update", "SF-d1-batch-atomic", "SF-d1-no-interactive-tx"],
  limitations: [
    "A trigger on the checked UPDATE can restore its guard even when the code checks changes or RETURNING. The scanner does not interpret trigger bodies.",
    "A batch() call is not counted as protection: it runs fixed statements in order, and an UPDATE that hits 0 rows does not roll it back.",
    "Only a requirement linked with links.code to this fact turns the finding into a fail.",
    "Static analysis alone never gives pass: only a passing concurrent-claims test does.",
  ],
  reads: ["requirements", "code", "decisions", "obligation_tests"],
  evaluate(m: Model): CheckResult[] {
    const scope = codeScope(m);
    const out: CheckResult[] = [];
    for (const f of m.code.facts) {
      if (f.kind !== "d1.check-then-act") continue;
      // A UNIQUE constraint counts only through the fact's own `unique_constraint`: the scanner adds it when the
      // constraint of the same database covers what the SELECT tested. Any UNIQUE column of the table is not enough.
      if (f.mitigations.length > 0) continue;
      const reqs = atomicRequirements(m, f.key);
      const req = reqs[0];
      out.push(
        withProof(d1CheckThenAct, m, {
          kind: "concurrent-claims",
          subject: f.key,
          ...(req ? { forReq: req.id } : {}),
          status: req && !isUnresolved(f) ? "fail" : "unknown",
          severity: "high",
          message: messageOf(f, req !== undefined),
          evidence: [{ type: "code", key: f.key }, ...factRefs("SF-d1-conditional-update", "SF-d1-batch-atomic")],
          scope,
          actions: findingActions(f, reqs.map((r) => r.id)),
        }),
      );
    }
    return [
      ...out,
      ...linkedButNotExamined(d1CheckThenAct, m, "d1.check-then-act", "high",
        "A requirement links this D1 check-then-act, but the code scan did not fully examine its file, so FlarePlan cannot say whether two concurrent requests can both pass the check."),
    ];
  },
};
