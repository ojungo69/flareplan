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
| `src/rules/`, `src/core/`, `src/protocol/`, `src/collect/`, `src/changes/`, `src/discover/`, `src/cost/`, `src/mcp/` or `src/commands/products.ts` | `pnpm mutation` | every mutant killed; it rewrites `docs/eval/mutation.md`, so commit that file too |
| `package.json`, `plugin/`, `catalog/` or the build | `pnpm test:pack` | `pack-smoke: ok` for the standalone MCP server and the compiled local tools |

The distribution test builds the public server with its catalog and license notices, then starts
it outside the repository. It checks the three public tools and their behavior when sources are
unavailable. It also rebuilds the local tools, installs the locked production dependencies offline
in a temporary copy without TypeScript sources, and checks the CLI, manual and prepared MCP,
project scan and optional hooks. Run the frozen install first to populate the dependency store.

CI runs typecheck, the tests, the dev cases, the build and the distribution check on Node 22, 24
and 26. It runs the corpus and the mutation list on Node 26. Update both READMEs if numbers they
quote from `docs/eval/` change.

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

Online clients read the three official indexes on each request. The server and CLI include a dated copy for offline use.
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

FlarePlan ships through GitHub. The repository stays public. The `private` field in `package.json`
prevents the development manifest from being published as a package.

1. Update the version in `src/core/output.ts`, `package.json` and the native manifests listed in
   `test/version.test.ts`. In `.omp-plugin/marketplace.json`, change both the plugin version and
   the source tag. Keep the source path at `plugin`. Update both READMEs, the plugin and client guides, the dated changelog
   section and its comparison links. Keep the real output in both READMEs in sync with
   `test/readme-example.test.ts`.
2. After a frozen install, run `node scripts/build-plugin.mjs /path/to/new-file.mjs` with a fresh
   filename. Record the printed SHA-256 and version on the first line of `plugin/release.txt`.
   Keep the previous release pin unchanged during ordinary development. When changing the private
   Node.js runtime, verify the upstream `SHASUMS256.txt` signature with an
   [active release key](https://github.com/nodejs/release-keys), check each archive, and record its
   digest and the extracted executable's digest. Test each target on a minimal system.
3. Run `pnpm test:pack --release /path/to/new-directory`. This passes `--check plugin/release.txt`
   to the builder and tests the resulting server. A mismatched pin or an existing destination
   must stop the export. Review the two files in the new directory. Open the pull request, run all
   required checks and meet the merge criteria before merging.
4. Once push CI passes on the merged commit on `main`, tag that commit with
   `git tag v<version> <commit>` and push only the tag using `git push origin v<version>`.
   The read-only Release workflow verifies the tag name, ancestry and successful main push run.
   Download its `plugin-server` artifact. It contains only `flareplan-<version>.mjs` and
   `SHA256SUMS`.
5. Check the digests in that directory with `shasum -a 256 -c SHA256SUMS` or `sha256sum -c SHA256SUMS`.
   Match the server to the tagged pin and an independent build from a clean checkout of the tag.
   Create a GitHub release from the matching changelog section and attach those two files unchanged.
   Verify the [public download](docs/mcp-clients.md#standalone-mcp-server) and install the tagged
   plugins in fresh profiles without any user-managed JavaScript runtime on PATH. Exercise the
   public tools and confirm a project request is denied. In the [OMP CLI](docs/mcp-clients.md#oh-my-pi-omp),
   check both the tagged install and a prepared local copy. The latter must keep its local server path.
