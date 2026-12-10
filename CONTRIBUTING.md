# Contributing to FlarePlan

FlarePlan's honesty rules are the product (see "Honesty rules" in `README.md`). A change that weakens one is not
accepted, even when every test passes. For a new rule or a larger change, open an issue first, so we can agree on the
evidence it needs before you write it. Coding agents: `AGENTS.md` holds the same rules in the form agents read.

## Set up

You need Node.js 22.18 or later and pnpm (the version is in `packageManager` in `package.json`).

```sh
git clone https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
node src/cli.ts --version
```

Node runs the TypeScript source directly, so there is no build step during development. Run the CLI on a copy of a
fixture, never on the fixture itself:

```sh
cp -R fixtures/workers/booking-kv /tmp/booking-kv
node src/cli.ts init --repo /tmp/booking-kv --json
node src/cli.ts check --repo /tmp/booking-kv --json
```

## The gates

Before every commit:

```sh
pnpm typecheck && pnpm test && pnpm eval:dev
```

Also, depending on what you changed:

| You changed | Run | It must show |
|---|---|---|
| `src/collect/code/` or `src/rules/` | `./scripts/clean-corpus.sh` | fail 0 and critical 0 on the 12 official templates; explain any change in the unknown count in `docs/eval/clean-corpus.md` |
| `src/rules/`, `src/core/`, `src/protocol/`, `src/collect/`, `src/changes/`, `src/discover/` or `src/cost/` | `pnpm mutation` | every mutant killed; it rewrites `docs/eval/mutation.md`, so commit that file too |
| `package.json`, `plugin/`, `catalog/` or the build | `pnpm test:pack` | `pack-smoke: ok` (it packs, installs the tarball and runs it) |

CI runs them on every pull request: typecheck, the tests, the dev cases, the build and the package test on Node 22, 24
and 26, and the corpus and the mutation list on Node 26. When a number in `docs/eval/` changes, update both READMEs
where they quote it.

## Writing a change

- Test first: a fix or a feature comes with a test that fails without it.
- Never weaken a test that asserts unknown, incomplete or refused behaviour to make it pass.
- A rule whose results change bumps its `version`, so cached results of the old version are not reused.
- Project code and configuration are parsed, never executed. The account is read only through `cf`, with the
  read-only allowlist in `src/collect/account/allowlist.ts`.
- Text from outside (documentation pages, account resource names, configuration strings) goes only into
  `untrusted[]`, and nothing acts on it.
- No new runtime dependency without a reason written in the pull request.

### Adding or changing a rule

- A rule is one file in `src/rules/`, listed in `ALL_RULES` in `src/rules/index.ts`. Its `summary` says what it checks;
  `pnpm docs:rules` regenerates `docs/rules.md` from the registry (a test fails while that file is stale).
- A deterministic rule passes only on documented or observed evidence. A heuristic rule passes only with provenance
  `tested`: a registered test passed and its negative control failed.
- Every `unknown` carries an Action whose `done_when` can actually become true. Check that it can.
- A denied (403) or partial listing, or an incomplete code scan, never means absent.
- If the rule protects an honesty rule, add a mutant for it to `scripts/mutation.ts`.
- Both READMEs show a real `check --json` envelope. When a change alters it (a `kv.atomic-requirement` version bump,
  for example), `test/readme-example.test.ts` fails with the difference: copy the new output into both READMEs.

### Fixtures

- Use obviously fake values: no real account IDs, resource names, URLs, email addresses, tokens or home paths.
- Third-party material needs its source and license in `NOTICE`.

## Commits and pull requests

- Write plain English. Commit subjects follow the `type: summary` form of the history (`feat:`, `fix:`, `docs:`,
  `test:`, `ci:`, `chore:`).
- Commit with your GitHub noreply address.
- The design (`docs/superpowers/specs/2026-12-06-flareplan-design.md`) and its plan are written in Japanese; keep
  their language when you update them.
- Fill in the pull request template, and keep its evidence current as the pull request changes.

By contributing, you agree that your contribution is licensed under the Apache License, Version 2.0, as section 5 of
the license says.

## Conduct

Be kind and constructive in issues, pull requests and reviews. To report abuse, use GitHub's "Report content" on the
comment, issue or pull request.

## Releasing (maintainers)

1. On a branch, set the new version in all three places: `version` in `package.json`, `version` in
   `plugin/.claude-plugin/plugin.json` and `VERSION` in `src/core/output.ts` (`test/version.test.ts` fails if they
   differ). Both READMEs show a real envelope with the version in it: `test/readme-example.test.ts` fails until the new
   output is copied into them. In `CHANGELOG.md`, turn `Unreleased` into that version with today's date, and update
   the links at its end: `[Unreleased]` compares `v<version>...HEAD`, and a new `[<version>]` line compares
   `v<previous version>...v<version>`. Open a pull request and merge it once it meets the merge criteria.
2. Check out the merged commit on `main` with a clean working tree (`git status` shows nothing) and CI green on it.
   Run `pnpm test:pack`, then `npm publish` (its `prepack` script builds `dist/`).
3. Tag that same commit `v<version>`, push the tag, and create a GitHub release from that section of `CHANGELOG.md`.
