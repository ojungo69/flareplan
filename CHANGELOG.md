# Changelog

All notable changes to FlarePlan are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- CI installs the npm package with Bun and runs `init` and `check` on Bun's runtime (`scripts/bun-smoke.sh`); the
  READMEs say how to install and run FlarePlan with Bun.
- A Release workflow: a pushed version tag stages the package on npm through npm's trusted publishing, and a
  maintainer approves the staged version with 2FA before it is public (CONTRIBUTING.md, "Releasing").

### Security

Found by an audit of the trust boundaries; each fix comes with a test under `test/audit/` that failed before it.

- A ledger write no longer builds a new revision on a record edited outside FlarePlan. Before, `attest` copied a
  hand-edited decision forward, so the edit (for example `reviewed_by_human: true`) got a fresh revision and was no
  longer reported. `doctor`'s remedy for `out_of_band_edit` is now to restore the file from git, or delete it and run
  `review` again (`review` alone could carry a hand-written `condition_reviews` forward).
- Appending a ledger event refuses a file with a second name (a hard link), as reads already did: the line could
  land in a file outside the state root.
- `config:` in `flareplan.yaml` can no longer name a secrets file (`.dev.vars*`, `.env*`, any extension), and the code
  scan's secrets check folds names the way `isSecretsFile` does, so `.dev.var\u017f` (a long s, which a
  case-insensitive volume opens as `.dev.vars`) is not read either.
- A binding with a `__proto__` key has an unknown `remote` setting, as a reader that assigns keys can take a
  `remote: true` from it; `attest` then asks for `--allow-remote`.
- Error paths are shown relative to the working directory, or under `~`, never as the checkout's absolute location.
- A state root inside `FLAREPLAN_HOME` keeps 0700 directories and 0600 files for every file FlarePlan writes there,
  not only for what `init` creates.

## [0.1.0] - 2026-12-10

The first release.

### Added

- The `flareplan` CLI: `init`, `start`, `req`, `discover`, `proposal`, `review`, `attest`, `check`, `inspect`, `next`,
  `explain`, `explain-code`, `facts`, `sources`, `changes`, `change triage`, `cost`, `report`, `doctor`, and the
  person-only `decision review`, `obligation waive`, `suppress add`, `suppress migrate` and `trust`.
- One JSON envelope for every command, with four separate axes per finding (status, freshness, provenance, severity),
  Actions for every `unknown`, and fixed exit codes.
- 14 rules: 6 deterministic (configuration, account and evidence checks) and 8 heuristic ones that pass only with a
  tested proof (KV, D1, Queues, Durable Objects, plaintext secrets).
- Read-only account listings through the `cf` CLI's allowlist, stored as a hash with raw IDs kept private.
- Documentation facts from a verified seed, `sources add` and `sources sync`, and the impact of their changes on
  recorded decisions.
- Reports as Markdown, JSON and a static HTML file; MADR 4 ADRs per decision.
- A Claude Code plugin with the `flareplan` skill and two optional hooks that act only in trusted repositories.
- The Apache-2.0 license, `NOTICE` for third-party material, an installable npm package, CI on Node 22, 24 and 26, and
  contributor and security documents.
- `flareplan help`, `--help`, `-h` and `<command> --help`, from a table that must cover every command; a command
  line the parser cannot read is a usage error (`docs/superpowers/specs/2026-12-10-first-run-decisions.md`).
- `docs/rules.md`, generated from the rule registry: what each rule checks, its limits and the facts it rests on.
- A real `check --json` envelope in both READMEs, kept true by a test, and obligation test templates that say how
  to register the test so that `attest` can run it.
- The npm package carries the Claude Code plugin and a marketplace manifest, so
  `claude plugin marketplace add "$(npm root -g)/flareplan"` installs the plugin next to its CLI.
- The person-only `decision judge`, the `E_NOT_WRITABLE` error (exit 2), the `config_not_chosen` question, and
  `unknown` for account listings older than 7 days in every rule
  (`docs/superpowers/specs/2026-12-10-decisions.md`).

[Unreleased]: https://github.com/ojungo69/flareplan/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/ojungo69/flareplan/releases/tag/v0.1.0
