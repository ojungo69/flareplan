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
| the same, when Bun is installed (CI always runs it) | `sh scripts/bun-smoke.sh` | `bun-smoke: ok` (it installs the tarball with Bun and runs it on Bun) |

For distribution changes you can also run `pnpm test:pack pnpm` or `pnpm test:pack yarn` with
pnpm 12 or Yarn 4 on the search path. The script builds the same release archive with npm and installs it
in an empty project with the selected manager. The smoke checks cover the linked CLI, the MCP server,
plugin preparation, a project scan and opt-in hooks. The Bun check uses Bun for the CLI, plugin preparation
and MCP. Only the Node client simulates unavailable public pages. No Cloudflare account is involved.

CI runs them on every pull request: typecheck, the tests, the dev cases, the build and the package test on Node 22, 24
and 26, the corpus and the mutation list on Node 26, and the package test on Bun (a pinned version, and the newest
one in the weekly run). When a number in `docs/eval/` changes, update both READMEs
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

### Adding a service to the comparison

Start with the requirement a service can satisfy. Check the capability and the product's availability in primary
sources. In a dated `docs/research/YYYY-MM-DD-source-facts.json` batch, record the quote, source URL, section,
retrieval time and digest of the full response. For a quote that is a complete source unit, record its
`context_sha256` from the live match. `pnpm seed:facts` rebuilds the seed, checks that digest and rejects duplicate
fact IDs across batches. New batches add new facts. To recheck an existing fact in a decision, run `sources sync`.
For a shorter quotation, retain the recorded page so the builder can recover its context.

Add the product, its conditions and fact IDs to `catalog/products.json`. Reuse a capability where it fits. For a
new one, add its labels and narrow English and Japanese phrases to the capability catalog and lexicon. Test a
requirement that names no product, an existing binding where supported, and what happens when its evidence goes stale.

### Adding search vocabulary

`catalog/workload-terms.json` covers the dated inventory in English and Japanese. Use specific job descriptions
and common synonyms. A match is a search hint only. It cannot establish a capability. Give commercial entries
their own terms. When updating the snapshot, add or remove the matching groups too. Run `pnpm eval:shortlist`
to inspect the public [retrieval samples](docs/eval/product-coverage.md#shortlist-quality). Keep the original
requests and expected IDs unchanged when measuring the effect of a ranking change.

### Refresh the packaged product listings

Online clients read the three official indexes on each request. The package also ships a dated copy for offline use.
Save the Markdown responses from the Docs Directory and the global product index in
`fixtures/docs/product-index/directory.md` and `fixtures/docs/product-index/llms.txt`, keeping their attribution in
NOTICE. For the commercial portfolio, process the captured Markdown with
`node scripts/product-index.ts --portfolio-facts YYYY-MM-DD <capture.md>` and save its output to
`fixtures/docs/product-index/portfolio-facts.json`. This retains only identity metadata and the source digest.
Generate the snapshot with the UTC retrieval date and review the diff before replacing the packaged copy.

```sh
node scripts/product-index.ts YYYY-MM-DD fixtures/docs/product-index/directory.md fixtures/docs/product-index/llms.txt > product-index.new.json
```

The daily Live product index workflow checks the three product indexes and the official announcement archives. Its
summary shows the status of each source and the Blog sitemap and article counts. The summary distinguishes the run time from the newest dated returned sample. The JSON artifact records the read
limits and any failed sources. A fall below 75% of the dated English Blog URL count also calls for review. A listing disappearing calls for investigation. A healthy run covers what it read.

Run `node scripts/product-index-health.ts` with the dependencies installed to repeat the same check. Add
`--evidence` for the weekly probe of direct and related evidence across the listed products. Both modes check
the Blog feed, article sitemaps and a bounded article sample, Developer Changelog pages and Wrangler releases.

The public documentation captures in `fixtures/docs/product-index/` are dated research inputs. Their
published source URLs let maintainers reproduce the snapshot. The Cloudflare Docs licensing and the commercial
identity metadata are recorded in NOTICE.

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

1. On a branch, update the CLI version in `src/core/output.ts`, the npm manifest and each native plugin manifest
   listed in `test/version.test.ts`. The test compares every distribution with the CLI. Both READMEs show a real envelope with the version in it: `test/readme-example.test.ts` fails until the new
   output is copied into them. In `CHANGELOG.md`, turn `Unreleased` into that version with today's date, and update
   the links at its end: `[Unreleased]` compares `v<version>...HEAD`, and a new `[<version>]` line compares
   `v<previous version>...v<version>`. Update all four GitHub install commands in both READMEs,
   `plugin/README.md` and `docs/mcp-clients.md`.
   Run `node scripts/build-plugin.mjs /path/to/new-file.mjs` after the frozen install. Put the printed
   SHA-256 and version on the first line of `plugin/release.txt`. Check a clean rebuild using a different
   output path and `--check plugin/release.txt`. Keep the released pin unchanged during ordinary development.
   To update the private runtime, verify the official Node.js `SHASUMS256.txt` signature with an
   [active release key](https://github.com/nodejs/release-keys), verify each archive, then record the
   archive and extracted `bin/node` SHA-256 digests in platform order. Test each target on a minimal system.
   Open a pull request and merge it once it meets the merge criteria.
2. Wait until CI is green on the merged commit on `main`, then tag it and push the tag: `git tag v<version> <commit>`,
   then `git push origin v<version>`. The Release workflow (`.github/workflows/release.yml`) checks that the tag
   names the version in `package.json`, sits on `main` and has a successful CI run, tests and packs the package, and
   stages it on npm. A staged version is not public yet.
3. Verify the tag against the reviewed commit, the release run and the contents of its `package`
   and `plugin-server` artifacts. Compare the standalone `flareplan-<version>.mjs` with both the pin
   and an independent clean build. The release workflow checks this pin before npm staging.
   In a new directory containing only the tested `flareplan-<version>.tgz` from that artifact, generate
   the checksum file. Run the command in that directory so the entry names the tarball without a path.

   ```sh
   if command -v shasum >/dev/null; then
     shasum -a 256 flareplan-*.tgz > SHA256SUMS
   else
     sha256sum flareplan-*.tgz > SHA256SUMS
   fi
   ```

4. Create a GitHub release from the corresponding section of `CHANGELOG.md`. Include the tagged checkout
   instructions. Attach the tested tarball, its `SHA256SUMS` and the standalone server with its exact
   versioned filename. [Download and verify the public files](docs/mcp-clients.md#download-and-verify).
   Install each tagged plugin in a fresh profile with no runtime on PATH and verify the public tools.
   The npm registry is a separate distribution channel.

### Optional npm publication

1. A maintainer can approve the package with 2FA from a terminal whose npm has `npm stage` (npm 11.21 or later, bundled with Node 24.24 and
   26.15; Node 22's bundled npm has none): `npm stage list flareplan` shows the staged version and its ID. Check that
   it is the version you tagged and the only staged entry for it; if there is another one, or you did not push that
   tag, reject the extra one (`npm stage reject <stage-id>`) and find out where it came from before approving
   anything. Then run `npm stage approve <stage-id>`: npm prints a URL and waits until you approve in the browser.
   (npm asks for 2FA only in a terminal: an agent runs the command in a pseudo-terminal and gives the owner the URL.
   On macOS: `script -q /dev/null npm stage approve <stage-id> --auth-type=web --browser=false`; with util-linux's
   `script`: `script -q -e -c 'npm stage approve <stage-id> --auth-type=web --browser=false' /dev/null`.)
2. Check the registry with `npm view flareplan@<version> version` and verify the published tarball against the staged artifact.

The Release workflow can stage only once npm trusts that workflow file. The owner sets this up once, with 2FA,
before the first staged release:
`npm trust github flareplan --file release.yml --repo ojungo69/flareplan --allow-stage-publish`. It allows staging
and nothing else. Publishing to the registry still requires a maintainer's approval. Without it, or if the workflow fails,
first run `npm stage list flareplan`. A failed run may still have staged the version. If it did, approve that
stage as described above. Use the manual fallback only if the listing succeeds and is empty.
From a clean working tree at the tagged commit on `main`, run `pnpm test:pack`. If it
passes, get the owner's explicit approval to run `npm publish` for that package and version before running it.
Right after `npm login`, npm may publish without asking for 2FA, as it did for FlarePlan 0.2.0.
