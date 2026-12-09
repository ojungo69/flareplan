# FlarePlan 0.1.0 open-source release: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship FlarePlan 0.1.0 as an open-source package that a stranger can install, run and contribute to, and settle
the four product decisions the owner delegated, without weakening any honesty rule.

**Architecture:** Three pull requests from `main`, each in its own worktree under `.claude/worktrees/`:
A (license, packaging, CI and contributor files; no change under `src/`), B (the decisions in
`docs/superpowers/specs/2026-12-10-decisions.md`, test first), C (first-run fixes found by following the README as a
stranger, the plugin install path, and the release). Steps that reach outside the repository (npm, the repository's
visibility) follow the owner's answers below.

**Tech stack:** Node.js 22.18 or later (the TypeScript source runs by type stripping; `dist/` is built by `tsc`),
pnpm 12, Vitest 5, GitHub Actions.

**Spec:** the owner's answers below, `AGENTS.md`, `docs/superpowers/specs/2026-12-06-flareplan-design.md` (Japanese),
and, for PR B, `docs/superpowers/specs/2026-12-10-decisions.md` (Japanese).

## Owner decisions (2026-12-10)

- Claude leads: it decides open product decisions in writing (in Japanese: options, trade-offs, decision, reasons)
  before implementing them, and merges its pull requests once the criteria in `AGENTS.md` hold.
- License: Apache-2.0; the copyright holder is "The FlarePlan authors".
- npm: Claude may publish `flareplan` (the owner signs in to npm).
- Repository visibility: ask the owner once more when everything else is done.

## Global constraints

- The honesty rules and the boundaries in `AGENTS.md` hold unchanged.
- Gates before every commit: `pnpm typecheck && pnpm test && pnpm eval:dev`; `./scripts/clean-corpus.sh` and
  `pnpm mutation` where `AGENTS.md` asks for them; from PR A on, `pnpm test:pack` after any change to what ships.
- No new runtime dependency. No new development dependency without a reason written in the pull request.
- Plain English for code, comments, docs, commits, pull requests and this plan; the 2026-12-06 design and its plan,
  and the decisions document, are Japanese.
- No secrets, account IDs, email addresses or home paths anywhere; fixtures use obviously fake values.
- `engines.node` is `>=22.18`, and CI proves it on Node 22, 24 and 26.

## Review focus

1. The tarball misses a file the CLI reads at run time (`catalog/*.json`, `dist/hooks/run.js`): the installed CLI
   crashes. `scripts/pack-smoke.sh` installs the tarball and runs `init`, `check` and the plugin launcher.
2. The tarball carries local or private files (`.handoff/`, `HANDOFF.md`, `.flareplan/private/`, test fixtures): the
   pack smoke compares the file list with an allowlist.
3. `dist/` keeps compiled files of deleted sources: `pnpm build` empties `dist/` first.
4. A person's judgment of a manual condition is applied to a condition whose text has since changed: the judgment is
   keyed by a digest of the condition text (PR B test).
5. A read-only state root on a write path (`review`, `req answer`) reports an internal error instead of the new error
   code: PR B tests a write path as well as `verify`.

---

## PR A: open-source foundation (branch `oss/foundation`)

### Task A1: license, notices and the npm package

**Files:**
- Create: `LICENSE` (Apache-2.0, verbatim from https://www.apache.org/licenses/LICENSE-2.0.txt), `NOTICE`,
  `scripts/pack-smoke.sh`
- Modify: `package.json`, `fixtures/docs/README.md`

- [ ] **Step 1: Write the pack smoke test** `scripts/pack-smoke.sh`: `npm pack` into a temporary directory; fail unless
  the tarball holds `LICENSE`, `NOTICE`, `README.md`, `README.ja.md`, `package.json`, `dist/cli.js`,
  `dist/hooks/run.js`, every `catalog/*.json`, `plugin/.claude-plugin/plugin.json`, `plugin/skills/flareplan/SKILL.md`,
  `plugin/hooks/hooks.json` and both `plugin/scripts/*`, and holds nothing under `src/`, `test/`, `fixtures/`, `evals/`,
  `scripts/`, `docs/`, `.flareplan/`, `.handoff/` or `HANDOFF.md`. Then `npm install` the tarball into an empty
  project, and with `FLAREPLAN_HOME` in the temporary directory run the installed `flareplan --version` (expects
  `{"flareplan":"<package version>"}`), `init` and `check --json` on a copy of `fixtures/workers/booking-kv` (expects
  exit 4 and `"state": "needs_input"`), and `<installed package>/plugin/scripts/flareplan --version`.
- [ ] **Step 2: Run it:** `sh scripts/pack-smoke.sh`. Expected: FAIL (the package is private and ships everything).
- [ ] **Step 3: Package metadata.** In `package.json`: drop `private`; add `license: "Apache-2.0"`,
  `author: "The FlarePlan authors"`, `repository`, `homepage`, `bugs`, `keywords`,
  `files: ["dist/", "catalog/", "plugin/", "NOTICE", "README.ja.md"]`, `packageManager: "pnpm@12.28.0"`; scripts
  `build` (empty `dist/` first, then `tsc -p tsconfig.build.json`), `prepack: "npm run build"`,
  `test:pack: "sh scripts/pack-smoke.sh"`.
- [ ] **Step 4: Notices.** `LICENSE` verbatim. `NOTICE`: "FlarePlan / Copyright 2026 The FlarePlan authors", then each
  third-party part with its source, license and where its license text is: `fixtures/clean-corpus/templates/` (MIT,
  cloudflare/templates), `fixtures/docs/raw/` and the quotes in `catalog/facts.seed.json`,
  `docs/research/2026-12-06-source-facts.json` (Cloudflare documentation, CC BY 4.0, © Cloudflare, Inc., excerpted
  and converted to Markdown), `fixtures/docs/raw/official-skill-baseline--cloudflare-skill.md` (Apache-2.0,
  cloudflare/skills), `vendor/wrangler/config-schema.json` (wrangler 4.171.0, MIT OR Apache-2.0).
  `fixtures/docs/README.md` names CC BY 4.0 instead of "see … for its license terms".
- [ ] **Step 5: Run** `pnpm test:pack`. Expected: PASS.
- [ ] **Step 6: Commit** (`chore: license FlarePlan under Apache-2.0 and make the npm package installable`).

### Task A2: continuous integration

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/dependabot.yml`

- [ ] **Step 1:** `ci.yml`: on `push` to `main`, `pull_request`, `workflow_dispatch` and a weekly `schedule`;
  `permissions: contents: read`; one concurrency group per ref. Actions pinned by commit SHA with the tag in a
  comment: `actions/checkout` v7.0.1 `3d3c42e5aac5ba805825da76410c181273ba90b1`, `actions/setup-node` v7.2.0
  `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, `pnpm/action-setup` v6.1.1 `73e46992e05b19abd31f2f3c20e0e7370d762115`.
  - Job `test`, Ubuntu, Node 22, 24 and 26: frozen install, `pnpm typecheck`, `pnpm test`, `pnpm eval:dev`.
  - Job `gates`, Ubuntu, Node 26: `pnpm build`, `pnpm test:pack`, `./scripts/clean-corpus.sh` (fail when any template
    has a `fail` or `critical` result or fewer than 12 lines come back; write the unknown count to the step summary),
    `pnpm mutation`.
- [ ] **Step 2:** `dependabot.yml`: weekly `github-actions` and `npm` updates, the npm ones grouped into one PR.
- [ ] **Step 3: Verify:** `actionlint` if installed, then the PR's own CI run. Expected: every job green.
- [ ] **Step 4: Commit** (`ci: run the gates on Node 22, 24 and 26`).

### Task A3: contributor and user documents

**Files:**
- Create: `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, `.github/PULL_REQUEST_TEMPLATE.md`,
  `.github/ISSUE_TEMPLATE/bug_report.yml`, `.github/ISSUE_TEMPLATE/false_positive.yml`,
  `.github/ISSUE_TEMPLATE/config.yml`
- Modify: `AGENTS.md`, `README.md`, `README.ja.md`, `docs/eval/clean-corpus.md` (if its numbers changed)

- [ ] **Step 1:** `CONTRIBUTING.md`: setup, the gates, test first, the honesty rules (link), fixture rules, how to
  add or change a rule (version bump, negative control, mutation list), commits and pull requests, releasing.
- [ ] **Step 2:** `SECURITY.md`: report privately through GitHub's private vulnerability reporting; in scope: a
  credential or account ID in any output, mixing accounts up, a write outside the state root or private home, running
  project code or configuration, acting on text from `untrusted[]`, a `cf` call outside the allowlist; out of scope:
  a wrong finding (use the false-positive form).
- [ ] **Step 3:** Issue forms (bug; false positive with rule ID, rule version, subject and a minimal reproduction;
  both warn against pasting account IDs, tokens or private code) and the pull request template (gates and honesty
  checklist).
- [ ] **Step 4:** `CHANGELOG.md` (Keep a Changelog): `Unreleased` and `0.1.0`.
- [ ] **Step 5:** `AGENTS.md`: "Design decisions" and "Merging" as the owner decided; `pnpm test:pack` among the gates;
  npm publishing and repository visibility need the owner's OK for that release.
- [ ] **Step 6:** Both READMEs: the repository URL in the clone step; the Node claim CI proves; the re-measured
  corpus numbers; License, Contributing and Security sections.
- [ ] **Step 7: Run** the gates, then commit (`docs: add contributor, security and release documents`).

Then: `review-changes` with every reviewer over `origin/main..HEAD`, push, open the PR, follow
`~/.claude/docs/code-review.md` ("PR のマージ") and merge.

---

## PR B: the delegated decisions (branch `feat/decisions`)

### Task B0: the decisions document

- [ ] Write `docs/superpowers/specs/2026-12-10-decisions.md` (Japanese): for each decision, the current behaviour
  with file:line, two or three options with trade-offs, the decision and its reasons. Commit it before any code.

### Task B1: a person's judgment of a manual `reconsider_when` condition

- [ ] Failing tests first (`test/commands/decision-judge.test.ts`, `test/changes/changes.test.ts`): a person records
  `holds` or `does_not_hold` for one manual condition until a date (at most 90 days, default 90); `check --full`
  then passes or fails that condition and is no longer blocked; after the date, or when the condition text changes,
  it is unknown again; the agent cannot record it (no terminal: `E_NEEDS_TTY`).
- [ ] Implement per the decisions document; bump the `check.manual-condition` result version; update the design,
  the plan, SKILL.md and both READMEs.

### Task B2: stale account listings, one rule for every rule

- [ ] Failing tests first: a complete listing older than 7 days gives `unknown` (freshness `stale`, a refresh Action)
  in `account.resource-exists` as it already does in `snapshot.coverage`; a `fail` is never counted from it.
- [ ] Implement; bump `account.resource-exists`; update docs.

### Task B3: a distinct error code for an unwritable state root

- [ ] Failing tests first: `verify` and a write path on a read-only root stop with the new code and exit 2;
  `explain-code` explains it in English and Japanese.
- [ ] Implement in `src/core/errors.ts`, `src/core/lock.ts`, `src/core/ledger.ts`, `src/commands/explain-code.ts`;
  update both READMEs, SKILL.md and the design.

### Task B4: an Action template for several Wrangler configs

- [ ] Failing tests first: several candidates (for example a generated `dist/wrangler.json`) give a template that says
  so and how to name one; no candidate and an unreadable named file keep theirs.
- [ ] Implement; bump the affected rules; update docs.

Then the gates including `./scripts/clean-corpus.sh` and `pnpm mutation`, `review-changes` with every reviewer,
the PR, and the merge.

---

## PR C: first run as a stranger, and the release (branch `feat/first-run`)

### Task C1: help

- [ ] Failing tests first: `flareplan`, `flareplan help`, `flareplan --help`, `flareplan -h` print the command list
  and exit 0; `flareplan <command> --help` prints that command's usage; `--json` gives the same as an envelope. The
  text comes from the command registry, so it cannot drift.

### Task C2: the Claude Code plugin from the npm package

- [ ] The npm package root carries `.claude-plugin/marketplace.json` (plugin `flareplan`, source `./plugin`), so
  `/plugin marketplace add "$(npm root -g)/flareplan"` loads the plugin in place next to its CLI. The launchers say
  how to install when they find no CLI (a marketplace install from GitHub copies only `plugin/`). Check both manifests
  with `claude plugin validate`.

### Task C3: the README, followed word for word

- [ ] On a copy of a fixture, run every command of the README's quick start from the installed tarball; fix what
  breaks; show one real envelope in the README.

### Task C4: release 0.1.0

- [ ] `CHANGELOG.md` dated; `npm publish` after the owner signs in; tag `v0.1.0`; a GitHub release; then ask the
  owner about making the repository public. In the same step as the visibility change, turn on private vulnerability
  reporting (`gh api -X PUT repos/ojungo69/flareplan/private-vulnerability-reporting`, then read it back), which
  `SECURITY.md` names as the private channel; then topics and the description.
