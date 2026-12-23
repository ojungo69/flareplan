# Changelog

All notable changes to FlarePlan are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Name a job by its capability ID in `roles`, for example `single-winner`. The tool's schema lists the IDs. FlarePlan
  then requires the jobs the agent named. The wording of the request still says how they have to be done, and what else it
  suggests goes to `unconfirmed_capabilities`. On 24 requests it had never seen, one design contained every expected
  service 22 times, up from 14 with phrases.
  [Study and limits](docs/eval/service-selection.md#what-happens-on-requests-it-has-never-seen)
- A `recommend.name-jobs` Action returns the IDs when no job was named or one was not recognized. Text output lists them.
- Rule out products with `excluded_products` (`--exclude r2,kv` in the CLI). FlarePlan recognizes few refusals in the
  wording: after "Do not use R2" it still offered R2, and 18 of 32 other products did no better.

### Changed

- Replies to the same 24 requests are a third shorter: 22,592 characters on average, down from 33,411. With four jobs and
  the archive, Claude Code had saved the 65,207 characters to a file and shown its model the first 2 KB.
  - JSON names each cited text once (`t1`, `t2` …) instead of spelling out its location twice. The MCP text block has no
    indentation. A page names the address that was asked for only after a redirect, and an excerpt takes its time from
    its page.
  - Once a job has a reviewed product, `recommend` reads that product's documentation and leaves out listings that only
    share a word with the job. With jobs named by ID, other words in the goal no longer bring in products or articles.
- The public MCP tools tell Claude Code to pass on replies of up to 100,000 characters.

### Fixed

- A job's candidates start with the product reviewed for it. "Object storage" led to a page on the legacy storage API of
  Durable Objects because its description shares the words.
- A design for one service includes the products that service cannot run without. An Iceberg catalog came without its R2
  bucket.
- One job without a reviewed product no longer costs the other jobs their design. They come together as `partial-roles`,
  which names the open job in `unmapped_role_indexes`. With two ordinary jobs and an unknown one, version 0.10.1 left an
  ordinary job out of every design in 362 of 1,275 combinations.

## [0.10.1] - 2026-12-14

### Fixed

- Preserve Changelog URLs with version dots, uppercase letters and underscores in searches and
  recommendations. Version 0.10.0 reported a partial read and skipped a new Workers AI post.
  Invalid links still leave the result incomplete. [What we checked](docs/eval/product-coverage.md#changelog-link-formats)

## [0.10.0] - 2026-12-14

### Added

- Install the FlarePlan skill and local MCP server in [Oh My Pi](docs/mcp-clients.md#add-the-plugin).
  The marketplace pins the plugin directory to the release tag. A prepared copy can use a
  project you explicitly select.

### Fixed

- Look for the original requirement in official Blog archive URLs, even when no role or
  familiar product matches. Recognize short names such as D1 in requests for updates.
- Find Rules from searches for Single Redirects, Bulk Redirects or URL forwarding in English
  and Japanese. Keep access and suitability open for review.
- Keep a visible product link when a Blog summary repeats a matching passage in the body.
  A link provides a lead for verification. It cannot establish a product's suitability.
- Stop public research requests when the client cancels a tool call. Other calls keep running.
- Reuse a verified server file after an interrupted runtime download.

## [0.9.0] - 2026-12-14

### Changed

- Install directly from GitHub in Codex, Claude Code, Grok Build or Antigravity.
  For manual public research, the same standalone MCP server is available as
  `flareplan-0.9.0.mjs`. The release's `SHA256SUMS` covers this file.
- Keep using the CLI, offline checks, project-specific MCP servers and optional hooks from a
  [source checkout](docs/mcp-clients.md#install-from-a-source-tag). Use Node.js and pnpm to set it up.

### Removed

- Retire npm distribution, package-manager launchers and Bun support. The release workflow no
  longer requests publishing credentials, stages a package or builds a package archive.
  Previous GitHub releases are unchanged. See [switch installations](docs/mcp-clients.md#switch-installations)
  to move an existing plugin to this version.

## [0.8.0] - 2026-12-14

### Added

- Install directly from GitHub in Codex, Claude Code, Grok Build and Antigravity CLI on macOS or
  glibc Linux (arm64 and x64). No preinstalled JavaScript runtime or package manager is required.
  The first connection downloads a pinned public MCP server and a private Node.js runtime. The
  launcher verifies downloads and cached files against SHA-256 digests shipped with the plugin.
  A new connection can resume a runtime transfer interrupted by a client timeout.
- The standalone release file includes the service catalog, the same public research commands and
  dependency notices. Its only tools are recommendation, product search and comparison.

### Changed

- Keep service selection and permission boundaries in the main skill. Move detailed project
  procedures to a linked reference so Antigravity reads the full skill. Add a shared plugin icon.
- The default plugin has no project hooks. If you used Claude Code hooks from a checkout, prepare
  a local copy with `--claude-hooks` and load that copy. Existing repository trust checks still apply.
  Manual MCP registration, local CLI installs and `--advice-repo` remain available.

## [0.7.0] - 2026-12-14

### Added

- Use one GitHub release archive with npm, pnpm, Bun or Yarn. The new `flareplan-plugin` executable
  prepares a local copy for coding agents. No global package installation is required.
- Read ranked options, existing products, uncovered jobs, missing plan evidence and release-stage conflicts
  directly in the terminal. Use `--lang ja` for Japanese comparison labels. The JSON and MCP results
  still include the original evidence and its provenance.
- Compare Web Search API through AI Gateway with retrieval from an existing collection. Keep public
  search, model routing, browser automation and one-page exports separate.
- Distinguish a public HTTP application behind NAT from a custom TCP proxy. For Spectrum, show the
  Enterprise and add-on conditions specific to an IP or DNS origin.
- Check presigned R2 downloads separately from uploads. Show the hostname and URL reuse constraints.
- Include the evidence for each mandatory integration in discovery and review packets.
- Follow a new Cloudflare announcement into a comparison. `emerging.investigations` connects each
  matching job to product pages, supporting components and conditions worth checking.
- Use the official Changelog tags and visible Blog links to distinguish similarly named services.
  Keep ambiguous announcements for research without guessing a provider.
- See pricing, availability, limit, integration and migration passages in `condition_excerpts` even
  for a service outside the capability catalog. These passages cannot establish account eligibility.
- Compare saved decisions with relevant announcements in `changes --updates`. The new
  `decision_updates` results include the timing relative to a decision revision. They do not
  change that decision or create a persistent impact.

### Changed

- Load CLI commands on demand and reuse search terms from identical public inventory fields.
  A changed Blog sitemap is parsed again after each fresh read. Only unchanged content can reuse
  the parsed data. See the [timings and full-output checks](docs/eval/performance.md).
- The reviewed catalog now has 34 products, 52 capabilities and plan conditions for 33 products.
  A private preview or a provider billing requirement can leave access unverified.
- Check the required components even when an agent proposes an alternative in a short role phrase.
  When a partial option and its complete extension need the same purchase, show the complete option
  first if it adds no plan change or stage conflict.
- Show up to four articles from one source when independent jobs would otherwise lose a direct
  match. Report the publication days covered by the sample separately from the retrieval time.

### Fixed

- Compare a public lookup with a private collection even when a gateway already performs a
  separate job. Keep excluded operations out of the comparison when a shorter role repeats them.
- Distinguish a continuous feed into Iceberg from an analysis of existing records. An optional
  SQL reader can remain an alternative without becoming a required component.
- `evidence.integrity` version 20 reports missing support for required integrations in a selected
  proposal. Reviewer judgments cannot rely on a retired fact or one set aside during source review.

## [0.6.0] - 2026-12-13

### Added

- Compare one required job at a time in `role_comparisons`. Check the reference design and components
  still needed elsewhere, alternatives with individual capability evidence, and separate leads from
  recent announcements, new listings and the actual excerpts from product documentation.
- Check which requested roles a design maps and which still need evidence. A role that depends on another
  service needs that intermediary in the same design. Compare the existing combination when it already
  covers the work.
- Recheck 11 official integration examples, including Dynamic Workflows, Queues with Browser Run,
  Basin ingestion and queries, and processing an image before storage or at delivery.
  The catalog now includes form handling on an existing Pages site.
- Run `pnpm eval:familiarity` to compare results with and without background about familiar services.
  It also flags new additions outside the target set for separate inspection.
  The [study](docs/eval/service-selection.md) explains the limits of the regression cases.

### Changed

- Bring jointly mapped designs forward when they have no known plan change, additional purchase
  or requested release-stage conflict. Preserve partial options and open questions. Check actual
  project fit separately.
- Keep evidence about a proposed database migration or scheduled scan in view when the request
  asks whether it is needed. The optional `comparison_only_capabilities` list distinguishes those
  comparisons from required work.
- Show `form_handler_conflict` and ask which handler receives each form when assignments overlap.
  Consider one evidenced remaining job from the original request when the supplied roles omit it.
- Distinguish model routing, embedding inference and indexing. Keep origin recovery separate from
  unrelated database mentions. Preserve explicit exclusions and the direction of image processing.

## [0.5.1] - 2026-12-13

### Fixed

- Prefer a direct match for the requested job over an incidental mention of a related term when
  choosing announcement excerpts. Check a second job independently. The `direct_role_indexes`
  in each lead identify matches on words from the role itself. The existing `role_indexes`
  still include related terms and translations.

## [0.5.0] - 2026-12-13

### Added

- Compare the current stack with alternative designs using `recommend` or `flareplan_recommend`.
  Supply up to four separate jobs with `--roles` or the MCP `roles` array. The tool searches the entire
  inventory for each one, checks prerequisites and carries explicit constraints across the comparison.
  Each option shows the role of each service, plan changes, purchases, preview restrictions, unresolved
  checks, trade-offs and reasons to skip it. An independent search surfaces recent Blog posts,
  Changelog entries, Wrangler updates and products added since the packaged snapshot. Each announcement
  identifies which jobs matched its visible title or excerpt, even before a product appears in the indexes.
- Pass `--advice-repo PATH` when preparing the plugin or starting the MCP server to read one project
  without enabling any ledger writes. Optional `inputs/profile.yaml` and `inputs/usage.yaml` supply
  project-specific evidence. Plan checks cover 29 products.

- Prepare a private local marketplace and plugin directory with `node plugin/prepare.mjs .local-plugins`.
  The GitHub tag supplies a runtime for Codex, Claude Code, Grok Build and Antigravity.
- Search 217 packaged listing IDs with English and Japanese workload hints. The online indexes continue
  to surface newly listed products. The public shortlist evaluation separates development cases, fresh
  requests and an agent's short English search phrases.
- Compare a requirement with `products compare … --query … --verify` or `flareplan_compare` with
  `verify: true`. The response rechecks relevant quotations, their context and documented gaps.
- Add reviewed capability links for Sandbox, Containers, Dynamic Workers, Browser Run, Images, Stream,
  Turnstile, Email Service, K2, Basin Pipelines, Basin Catalog, Basin SQL, AI Gateway, Flagship and
  Waiting Room, Pages, Access policies and Load Balancing. The reviewed catalog now covers 31 products
  and 44 capabilities, including isolated Linux commands, object uploads, event notifications, retention policies,
  point-in-time recovery and Search for Agents. Check the scope of preview dependencies separately from
  the parent service. The Sandbox and Artifacts option also cites the official integration example.
- Refresh recorded evidence and inspect the effect on decisions in a single `changes --refresh-sources`
  call. The project MCP tool accepts `refresh_sources: true`. Combine it with `updates` or `archive`
  to check announcements too.

### Changed

- Keep a quotation with changed context open for review. Check the current status of recorded judgments
  when displaying them again. Check the evidence for release-stage conditions before notifying a decision.
  Preserve the history of accepted judgments and rejected choices.

### Fixed

- Recheck the selected Vitest configuration and the registered test's local imports before accepting an approval
  and around both runs. Refuse unsupported inputs and ambiguous paths. Existing approval tokens must be renewed.
  Validate negative-control variables before recording the obligation. Manual approval of an unknown configuration
  key now requires its full path.
- Surface unresolved binding reads across files and withhold a D1 conditional-update mitigation when a trigger
  may undo it.
- Keep diagnostic text scoped to the output that displays it. Mask split credentials and home paths before
  clipping or formatting text, including older records and reports.

- Product search can find candidates for requirements such as preventing double bookings, even when a product's short description omits the requirement. Search and comparison report inferred catalog hints with conditions and dated source links. Japanese phrases keep their English translations together, and product IDs next to Japanese particles remain searchable.

## [0.4.0] - 2026-12-12

### Added

- Install the FlarePlan research skill and its local MCP tools through the native plugin managers in Codex, Claude Code, Grok Build and Antigravity. A tagged source checkout also supplies both executables without a global install.
- `--updates` searches visible article prose in Cloudflare Blog RSS. `--archive` includes official Blog article sitemaps, selected article pages and additional Developer Changelog pages. Results identify why an article matched and how much of each source was read. Continue through the Blog archive with `--archive-page` and page through matching items with `--publication-offset`.
- The daily public check measures the announcement sources alongside the product indexes, and publishes a coverage summary and a JSON artifact.

## [0.3.0] - 2026-12-12

### Added

- Search and compare all observed entries from the Cloudflare Docs Directory, documentation index and commercial product portfolio through `products list`,
  `products search` and `products compare`. Each comparison reports its actual source coverage. Offline clients
  use a dated snapshot. A daily workflow checks the live indexes for changes and a weekly probe measures research coverage for every listing.
- `flareplan-mcp` provides local stdio access for Codex, Claude Code, Grok Build and Antigravity. It supports
  workspace-free product research and a repository-pinned workflow for requirements, proposals and decision review.
- A project reviewer can link product-page evidence to a `project-*` capability, reuse it in comparisons and
  withdraw it. A changed or unreadable source keeps the capability unverified. When a selected service loses the
  last approved citation supporting a required project capability, `check` and `next` request another review.

- A requirement for Git-compatible repositories can select Cloudflare Artifacts using its documented Git
  operations and its GA announcement as separate facts. The seed builder now loads dated research batches.

- `discover REQ-… --updates` and `changes --updates` read recent entries from the official Cloudflare Changelog,
  Cloudflare Blog and Wrangler release notes. `--grep <term>` searches those windows locally. Discovery also links
  to matching uncatalogued products and reports the size of the catalog and Directory listing. Publication leads
  carry separate source coverage and leave existing capability judgments intact.

### Fixed

- Private text in fetched source material is withheld from new facts and public evidence output. Rechecks retain
  the last verified quotation when a current page cannot be safely quoted. Existing record IDs and history remain available.

- `binding.declared-vs-used` (version 44) keeps the run open for a computed binding name or an env handoff the
  scanner cannot follow in a direct local or package call. Its scope lists the source locations. Destructuring
  assignments from the Worker env now contribute their literal binding names (#18, #20).

- The Release workflow staged nothing: `npm stage publish` read the packed tarball's path,
  `package/flareplan-<version>.tgz`, as a GitHub repository. It now passes `./package/…`. 0.2.0 was published by hand
  (CONTRIBUTING.md, "Releasing") from the tarball the workflow had packed: its SHA-256 matched the run's record, and it
  is byte-identical to a pack of the release commit.
- `config.coverage` (version 6) records an unknown and the affected config positions when an expression can set a
  checked section or a binding declaration lacks its required name. Arrays with a spread contribute no bindings. Their discarded literals still receive the home-path
  check. A hidden environment or D1 list prevents `d1.check-then-act` (version 63) from treating another
  environment's UNIQUE constraint as proof. The shared test coverage check also changes `kv.atomic-requirement`
  (31), `kv.flag-propagation` (56), `queues.batch-redelivery` (54) and `queues.idempotency` (46) (#17).
- Concurrent `init` commands using repository-local state can share a new home, including one with missing parent directories.

## [0.2.0] - 2026-12-11

**Rule versions in 0.2.0** (the final `version` of each rule whose version differs from v0.1.0's, which is in
brackets; `config.coverage` is new in this release): `account.resource-exists` 12 (10), `binding.declared-vs-used` 43
(37), `binding.remote-to-prod` 14 (9), `config.coverage` 3 (new), `config.plaintext-secret` 9 (2),
`d1.check-then-act` 62 (52), `do.class-declaration` 40 (34), `evidence.integrity` 17 (10), `kv.atomic-requirement` 30
(22), `kv.flag-propagation` 55 (47), `queues.batch-redelivery` 53 (45), `queues.consumer-dlq` 24 (14),
`queues.idempotency` 45 (37). `env.resource-mapping` (8) and `snapshot.coverage` (9) are unchanged. The entries below
cite the version each change gave a rule, so a rule can appear with several numbers.

### Added

- CI installs the npm package with Bun and runs `init` and `check` on Bun's runtime (`scripts/bun-smoke.sh`); the
  READMEs say how to install and run FlarePlan with Bun.
- A Release workflow: a pushed version tag stages the package on npm through npm's trusted publishing, and a
  maintainer approves the staged version with 2FA before it is public (CONTRIBUTING.md, "Releasing").
- `flareplan req unlink REQ-… --code <key>` removes a key from a requirement's `links.code` (decision 14).

### Changed

- `config.plaintext-secret` (version 7): a person who confirms that a secret-looking plain var is not a secret lists
  it under `plain_vars` in `.flareplan/flareplan.yaml`, and the result becomes `not_applicable`. Before, the answer had
  no place to go and the `unknown` could never be resolved
  (`docs/superpowers/specs/2026-12-10-dogfood-decisions.md`, decision 12). An entry is the result's subject as it is,
  so environment and var names with dots, hyphens or line breaks can be listed too. When the top level and a named
  environment called `default` share that name, `plain_vars` is read for neither: one entry would name the vars of
  both. There, for an environment with an empty name, for two vars whose environment and name join to the same text,
  and for a subject a result cannot show as it is (longer than 300 characters, or holding what output redacts), the
  Action offers only moving the var to a secret.
- `evidence.integrity` (version 15): a code key that only the claims of candidates not selected cite, and that
  resolved when the decision was recorded, no longer fails once the code scan no longer finds it and has not recorded
  its file as skipped (a file the scan no longer reaches counts too); the message lists it. Implementing a decision
  removes the code of the status quo it rejected; before, that failed the decision and pushed agents to delete the
  evidence. `review --rebase` and an update keep such a key's recorded digest, and the rules that read an obligation's
  proof (`d1.check-then-act` 56, `kv.atomic-requirement` 26, `kv.flag-propagation` 51, `queues.batch-redelivery` 49,
  `queues.idempotency` 41) do not count it as a changed dependency, so the decision's obligations do not go stale for
  it. A key that never resolved, or that only a judgment cites, still fails. A decision that cites nothing but keys the
  scan no longer finds is `unknown`, not `pass` (decision 13).
- A new `requirement_link_gone` Action runs `req unlink` for each linked key a complete scan no longer finds; the
  `requirement_link_stale` Action still offers the replacements (decision 14). `requirement_link_gone` lists each key
  once, at most 25 at a time. Its ID follows the keys still gone, so `next` does not count an unlink that removed one
  as an attempt that left the Action pending.
- `queues.consumer-dlq` (version 20): a person's answer to its questions (accept-loss, consumed-elsewhere,
  confirm-dlq-only) goes under `queue_answers` in `.flareplan/flareplan.yaml`, keyed `<environment>.<queue name>`,
  and the result becomes `not_applicable`; before, the answers had nowhere to go (decision 15). An answer settles only
  its environment's queue, never a queue of the same name elsewhere, and is read for neither the top level nor a named
  environment called `default` when both exist. There, where no key can name the queue (an empty environment name,
  a queue name outside `[A-Za-z0-9_-]{1,63}`), and where `untrusted[]` does not show the environment's or the queue's
  name as it is (a line break, a hidden character, more than 300 characters, or what output redacts or hides), the
  Action offers only config changes. While a requirement says no
  message may be lost, accept-loss does not settle the question, and the Action does not offer it.
- `evidence.integrity` (version 15): a cited fact a person set aside for another asks to cite the kept fact, or a
  current fact once the kept one can no longer be cited; before, it asked for a `sources sync` that could never make
  it current.
- The Actions of the rules below no longer carry configuration strings (environment, binding, var and Durable Object
  class names), as the honesty rules require (decision 16). Their `why.params` keys changed: `binding.declared-vs-used`
  (version 42) gives `env_index` and `fact_index` (the code fact that uses the binding) instead of `binding` and `env`;
  `binding.remote-to-prod` (version 13) `env_index` instead of `env`, with `env_binding_index` and `config_path` (the
  binding's place in the config that `inspect --json` shows) in an Action about one binding and `config_path` in
  `remote_binding_unread`; `do.class-declaration` (version 40) gives `env_index`, `binding_index` and `config_path`
  for `do_class_undeclared` instead of `binding` and `env`; `config.plaintext-secret` (version 9) `env_index`,
  `env_binding_index` and `config_path` (the var's place in the config that `inspect --json` shows) instead of `var`
  and `env`; `account.resource-exists` (version 12) `env_index` instead of `env`. Their `done_when` names "this
  result's subject" or a position instead of a name; the result's `subject` is unchanged. An Action whose `why.params`
  carry a position has an ID seeded with its rule's ID and either its subject after `:`, where the subject names one
  entry, or its position after `#`. The Actions of `binding.remote-to-prod`, `do_class_undeclared`,
  `account.resource-exists` and the `binding.declared-vs-used` questions about one binding are seeded by position, as
  is a `config.plaintext-secret` Action whose subject names more than its var (now by the var's place), so
  the top level and an environment called `default`, names that join with a dot (`staging` with `eu.KEY` and
  `staging.eu` with `KEY`) and two entries of one name in one environment keep an Action each. The text of `check`,
  `review` and `doctor` starts each Next line with the Action's ID and gives each result's Action IDs in a new Actions
  column of its table, so two Actions that read alike can be told apart and tied to their results. The
  `--allow-remote` Actions of `attest`, which carried binding names in `why.params` and `do.argv`, now pass a token
  instead (decision 20, below), so no Action carries a configuration string.
- `untrusted[]` now lists the configuration strings that the results of `inspect`, `check`, `next`, `review`, `report`
  and `changes` show: `inspect` lists every string of the config it shows (it listed only `main` and D1
  `migrations_pattern`); `check`, `next`, `review` and `report` list the config strings of what results' subjects and
  scope items name (such as the binding of `default.BOOKINGS`) and of what Actions point at by position, and
  `check --changed` only those of the results it shows; `changes` lists those of the rule result subjects its impacts'
  triggers copy (#14), and a stored subject the config no longer builds (an environment removed since, say) as it is,
  under `<impact ID>#trigger`, unless it is an ID or code key the decision follows or a subject FlarePlan builds by
  position (`default.main`, `environments[N].main`). The new entries' `source` is the string's place in the config
  that `inspect --json` shows, such as `wrangler.jsonc#environments[0].bindings[0].name`. A scope item is matched as
  results show it, an invisible character escaped as `\u{XXXX}`, a missing D1 migrations directory included, which
  every result's scope shows as the scan resolves it, from the repository's root: it is listed as shown, with the
  strings of each binding whose migrations the scan reads there, whatever results are about the binding. Only a scope
  item is looked up so, never a result's subject or a stored trigger that spells a directory. An entry's source and
  text are cleaned before they are cut (to 200 and 300 characters), so a long run that output redacts or strips no
  longer leaves the rest of a string unlisted, nor part of a redacted run in the entry. A text is listed once, at the
  first place found, also when several Actions point at it. Not listed: the values the reader fills in itself
  (`default`, `unspecified`, `*`), which carry no instruction; for a binding a result is about, a D1
  `migrations_pattern` (no rule's result shows it; `inspect` lists it) and a var's kept value (digits only, shown by
  no result). A path field that spells a home path on its way into the repository (`./Users/<name>/../../migrations`)
  is read, but output never shows it as written (decision 21): `inspect` lists a D1 `migrations_dir` as it shows it,
  relative to the config's directory (nothing when it shows `""`), and a scope that shows such a directory missing
  lists it as shown there. A config string that decision 21 leaves unread for its home path (under Security) is shown
  by no result, so nothing lists it. `queues.consumer-dlq` moves to version 24 with this listing; its results do not
  change.

### Changed

- `check --strict` always counts a `fail` a person recorded (a manual reconsider-when condition judged to hold), as it
  already counted ledger problems: `--strict` drops only draft rules' fails (decision 17 of
  `docs/superpowers/specs/2026-12-10-audit-decisions.md`). Manual conditions are evaluated only with `--full`, so it is
  `check --strict --full` that counts such a `fail`.
- `report` returns the same Actions as `check` without `--full` and exits as it does: 4 while Actions remain (unless
  `--allow-needs`), else 1 for a counted `fail`, else 0. The report is still printed. Before, it always said `complete`
  with exit code 0, even when the results it holds had unknowns (decision 18).
- `attest`'s `E_REMOTE_BINDING` Action no longer carries binding names from the config. Its `why.params` are counts:
  `count` (every entry the test can reach, a level-2 or level-3 obligation included), `remote_unknown` (those that may
  be remote, when there are any) and `level` (for level 2 or 3); before, `bindings` and `remote_unknown` listed names.
  Its `do.argv` is `attest <OBL> --allow-remote <token>`: a token, `sha256:` and 64 hex digits, that covers everything
  the run can reach, the Wrangler config file itself, the registered test (its file, arguments and negative control)
  and the runner command `config.json` gives it. `untrusted[]` lists every binding and key the token covers (before,
  only those not allowed yet). A line shows the target the run uses: the preview resource Wrangler's dev paths and the
  Vitest pool's remote bindings use when the config sets `preview_id`, `preview_database_id` or `preview_bucket_name`
  (the other in brackets), an R2 bucket's jurisdiction, a service's or Durable Object's `environment`, and a service's
  `entrypoint`; the config reader now keeps those fields, only when the config writes them, so other configs keep
  their digests. One that holds a home path is not read, as for a binding's other fields (decision 21): the line shows
  it as `not read`, as any value FlarePlan does not read, its field (`kv_namespaces.preview_id`,
  `services.entrypoint`) is listed as unresolved, `config.coverage` reports the environment as `unknown`, and while it
  is not read the code scan is incomplete, so `attest` records no strong proof, whether or not the test reaches the
  binding. An entry whose line does not show it in full gets an error item with `got: not_shown_in_full`: read it in
  the config before saying yes. That is a line output clips, cleans or redacts; one whose parts spell a home path once
  joined (a home directory with a dot in it), which `untrusted[]` leaves out; a target the config leaves out or
  FlarePlan does not read (`not read`); a key FlarePlan does not know; and every `other` binding (a Vectorize index,
  say), whose resource FlarePlan does not keep. The `attest_code_changed` Action passes the same token. Any edit to
  the Wrangler config after the person's OK, another test or runner command registered for the obligation, or a change
  to its level, makes the token stop matching: when no token given is the current one, `attest` refuses with
  `got: token_changed` and an Action with the new token, so the person is asked again; when `attest` no longer finds
  anything the run reaches that needs the OK, the Action runs the test without `--allow-remote` instead of letting the
  old token through. The runner reads the config only after it starts, so an edit made during the run is found after
  the run, when the run may already have read or written what the edited config names, and that run is not recorded.
  `--allow-remote` still takes the binding names and `OBL-…` a person types, and an item of the token's form is never
  read as a name. Names allow whatever the config names at run time and never ask again after a config edit: only the
  token tracks changes. Before, a binding whose name is not identifier-shaped showed as `<binding>` in the Action, so
  following it could never pass. The binding names a run record keeps (`last_run.remote_allowed`, unchanged) are
  listed in `untrusted[]` where `attest`'s summary, `explain` and `obligation waive` show them. What `attest` finds is
  what the Wrangler config `flareplan.yaml` names and the registered test file show: a level-1 test that reaches a
  real resource without a binding (through `fetch`, say) is not found, the runner must use that config, and the token
  does not cover files the test imports (issue #25). A named environment called `default` shows as `env default`,
  apart from the top level. An error path longer than 300 characters is redacted whole, as JSON output redacts it,
  before it is cut to 300 (a shorter one goes out as it is, for output to redact), one whose shown form holds a home
  path (`/root`, cut from `/rooted`) gives the config file alone, and the summary and the scan-gap and cited-file
  paths `attest` lists are left for output to cut. The refusal's summary counts its error items, and an allowed run's
  summary gives the names it reached as `allowed by --allow-remote (reached: …)`, not as a command to copy.
  `explain-code E_REMOTE_BINDING` says what each refusal needs. As decision 16 has it for the other commands,
  `untrusted[]` lists each text once, and a refusal for a part of the config attest cannot read lists the environment
  names its errors' paths show; when a line is left out for a home path its parts spell once joined, what its errors
  show is listed on its own, as it is for a line output cannot show in full: each text whole (the key path, and the
  name `got` shows, which for a key FlarePlan does not know is its last dotted part when that is shaped like a name),
  no other piece of a longer string, and never one whose shown form holds a home path; `explain` lists each name once.
  The rules whose results a home path in one of the new fields changes go up a version (`config.coverage` 3,
  `binding.remote-to-prod` 14, `binding.declared-vs-used` 43, `evidence.integrity` 17, `kv.atomic-requirement` 29,
  `d1.check-then-act` 61, `kv.flag-propagation` 54, `queues.batch-redelivery` 52, `queues.idempotency` 44;
  `docs/superpowers/specs/2026-12-10-trust-decisions.md`, decision 20; issue #15).

### Fixed

- `binding.remote-to-prod` (12) knows the production environments by name. With both the top level and
  `env.default` in the config, a production environment missing from it went unnoticed, and a remote binding in
  another environment could pass.
- `binding.declared-vs-used` (41): a top-level binding an environment does not inherit is `unknown`, not `fail`, while
  that environment leaves unread a key that may declare a binding of any kind (`vars`, a producer list, a key FlarePlan
  does not know), not only the binding's own key.
- `discover` no longer confirms a product in use while the config's `env` could not be read (a spread or a computed
  environment map): an environment not read may bind other products.
- `--json` output could be invalid JSON. A last redaction pass over the serialized text read an escape's letter (the
  `n` of `\n`) as part of a 40-character token and left `\<redacted>`, which no parser takes; a config string such as
  an environment name could trigger it. Every key and string is redacted before it is serialized, each value also with
  its key in front as the serialized text showed them (so `"CLOUDFLARE_API_KEY": "<hex>"` is still caught), and that
  pass now runs on text output only, on each line apart: over the joined text, a line ending in `bearer` was read
  with the next line as a token, and both lines changed.
- The report (JSON, Markdown and HTML) and the ADR no longer present a strong pass as passed once the code or the test
  changed after its run, or the code scan cannot confirm it: the report counts it under `stale`, and the ADR line and
  the HTML proof table mark it `stale`. A strong pass on code no claim of the decision cites, which the rules do not
  count, is counted and marked `uncited`, and `next` and `explain` ask for the review that cites the code, not for an
  `attest` that could not change it.
- A change impact's `remaining_concerns` lists weak passes and stale or uncited strong passes, not only open and failed
  obligations.
- A manual condition judged to hold stays a `fail` of `check --full` after its impact is triaged, while the judgment
  lasts, and now says how to clear it: a person judges it again with `decision judge`. Before, that `fail` had no
  Action. As the Action waits on a person, `check --full` then exits 4, not 1 (1 with `--allow-needs`).
- `next --for <REQ>` lists the Action of a requirement whose linked code the scan could not examine. The Action now
  blocks the requirement, and since it asks a person to make the file readable, the state is `blocked_on_human` instead
  of `needs_input` (exit code 4 either way).
- A requirement linked to code in a file the scan could not examine (a syntax error, no read permission) no longer
  makes `kv.atomic-requirement`, `d1.check-then-act` and `kv.flag-propagation` silent: each such linked key is
  `unknown` until the scan examines the file. Before, `check` could say `complete`.
- `kv.flag-propagation` no longer passes against a limit nobody stated: while a linked requirement leaves
  `max_propagation_seconds` unanswered, the result is `unknown` and asks for it, whatever the requirement's
  capabilities.
- A passing run of a decision whose claims do not cite the tested code is no longer called stale, with an Action that
  could not fix it: the new `obligation_code_uncited` Action asks to cite the code in the decision.
- A weak pass whose obligation registers no negative control is sent to `review` to add one, as `next` already did,
  instead of back to `attest`, which never runs a control that is not registered.
- `next --brief` and `cost` no longer repeat a flag value that spells a home-directory path as output shows it, also
  through a parent directory (`/tmp/../Users/<name>/p`, `../home/<name>`), in the command they print (`--repo`,
  `--state-dir`, `--for`, `--limit`); a relative path such as `../state` is still repeated: `next --brief` asks to
  reuse the original value, as it already did for a value output would redact, and `cost` puts
  `<the original --repo value>` (or `--state-dir`) in its place, in the Actions of `--json` as in the text. Only the
  output-side redaction that decision 21 replaced had hidden it.
- `d1.check-then-act` (62) no longer fails a check-then-act whose D1 binding's migrations FlarePlan did not read: a
  `d1_databases` the config reader could not read whole (a spread or computed part, a binding name that is not a
  string, a `__proto__` key, a shape Wrangler does not read), a `migrations_pattern`, a `migrations_dir` of `""`, a
  configured `migrations_dir` that is missing, a directory read only in part, or environments that use different
  directories. Before, the scan gave such a binding an empty schema, so a linked requirement that needs a single
  winner made the claim `fail` although a UNIQUE constraint in the migrations not read could prevent the race. A
  `migrations_dir` of `""` (decision 21) already gave an INSERT `unknown`, but not an UPDATE; and a binding that a
  `d1_databases` not read whole may declare took the constraints of another environment's directory, so the rule said
  nothing. The result is now `unknown`, whatever the write, with an Action for the cause, by position only: write
  `d1_databases` as a list of plain objects, use `migrations_dir` instead of a pattern, give a non-empty path without
  a home-directory path, create the configured directory or point to the one that exists, let the scan read the
  directory whole, or use one directory for every environment. As for a `migrations_dir` of `""`, a trigger in the
  migrations not read may undo an INSERT's own check, so a checked `INSERT OR IGNORE` or `ON CONFLICT DO NOTHING` that
  the rule left silent is now `unknown` in these cases too; a conditional UPDATE that checks `meta.changes` keeps its
  mitigation, as it does when the migrations are read. The Action blocks every linked requirement that needs a single
  winner (or an atomic conditional write), so `next --for` lists it for each and `check` is `blocked_on_human`. The
  code snapshot's `d1.check-then-act` facts list these places as `migrations_unread` (decision 22 of
  `docs/superpowers/specs/2026-12-11-unread-migrations-decision.md`). A `d1_databases` the config reader could not
  read whole is now a gap of the code scan, as a `migrations_pattern` already was, and so is each D1 entry whose
  migrations directory was read only in part or is configured but missing, even when what was not read shares its
  name's start with a file the scan read: a passing test cannot stand in for the migrations not read
  (`kv.atomic-requirement` 30, `kv.flag-propagation` 55, `queues.batch-redelivery` 53, `queues.idempotency` 45). A
  default migrations directory that is missing or holds no `.sql` file, and a configured one that holds none, are
  still read as empty.

### Security

Found by an audit of the trust boundaries; each fix comes with a test under `test/audit/` that failed before it.

- A ledger write no longer builds a new revision on a record edited outside FlarePlan. Before, `attest` copied a
  hand-edited decision forward, so the edit (for example `reviewed_by_human: true`) got a fresh revision and was no
  longer reported. `doctor`'s remedy for `out_of_band_edit` is to restore the file from git; for a decision, also to
  delete it and record it again by reviewing a new-decision proposal
  (`docs/superpowers/specs/2026-12-10-trust-decisions.md`, decision 19).
- Appending a ledger event refuses a file with a second name (a hard link), as reads already did: the line could
  land in a file outside the state root. The events file is checked before the record is written, so a refused write
  changes nothing.
- `config:` in `flareplan.yaml` can no longer name a secrets file (`.dev.vars*`, `.env*`, any extension, a backslash
  read either way), and the code scan's secrets check folds names the way `isSecretsFile` does, so `.dev.var\u017f`
  (a long s, which a case-insensitive volume opens as `.dev.vars`) is not read either.
- A binding entry with a `__proto__` key, which a reader that assigns keys makes the entry's prototype, has no value
  that it does not write as its own key: `remote`, an R2 jurisdiction and a D1 database ID are not known, and a D1
  entry is not read literally. `attest` then asks for `--allow-remote`. A Durable Object binding whose `script_name`
  is not written as a string key of its own entry is `unknown` in `do.class-declaration` (version 36), not skipped
  as another Worker's class.
- An error's path is shown relative to the working directory, or under `~` for the home directory, so a checkout
  under the home never shows its absolute location; `E_STATE_ROOT` names the rule, not the absolute paths.
- A state root inside `FLAREPLAN_HOME` keeps 0700 directories and 0600 files for every file FlarePlan writes there
  (ledger, inputs, proposals, ADRs, suppressions), not only for what `init` creates; the events file is tightened on
  its next append. A file an earlier version wrote and FlarePlan never rewrites keeps its mode: `doctor` reports it.
- A Wrangler config string that holds a home-directory path is no longer read, so it never reaches output: an
  environment, binding or var name, a resource ID or name, a key FlarePlan does not know, a path field that climbs out
  of the repository into a home directory (`../Users/<name>/…`), and a tsconfig `extends` target that spells one.
  Neither is a binding name the code reads off the env (`env["…"]`) that holds one, also in the parser child, which
  now checks against its parent's home directory: the read is a scan gap of its own (`outside_root`; a plain `=` to it
  is a write, not a read), and `binding.declared-vs-used` reports each environment as `unknown` until the code reads
  no such name; before, it was reported as undeclared, with the path printed. A string is checked as output would show
  it: without the hidden characters JSON output drops, also with every control character dropped, and with the spaces
  the Markdown and HTML reports put for them (`/U\u200Bsers/…`, with a zero-width space, also inside a leading `..`).
  A home directory ends at a closing quote, bracket or space as at a `/`, a backslash in a path is read both as a
  separator and as part of a name, and a key or a name is checked also after a `.` or `#`, where FlarePlan joins it
  into labels. A path that starts with `.` or `..` and spells one only on its way into the repository
  (`./Users/<name>/../../src/index.ts`) is read but never printed; any other path inside the repository, such as
  `home/index.ts`, is read and shown as written. Not read is not absent: the key it sits in is listed as unresolved (a
  key FlarePlan does not know as `unknown_keys`, a section it knows by its name), also when a part that is not literal
  clears it, and the new rule `config.coverage` reports each environment with such a part as `unknown`, including a
  `tsconfig`, `compatibility_date` or Worker name it takes from the top level, with an Action that asks for names and
  values without a home path, so `check` never ends `complete` over it. A part that is not literal under such a key
  directly in an environment no longer reads as one over the whole environment, so `inspect --account --confirm-label`
  still compares the environment's literal `account_id` with the label's account. One inside an environment whose name
  holds a home path no longer clears the other environments. `attest` refuses as it does for a computed part, naming a
  key an environment takes from the top level once, there, and the rules that read such a part ask for a value without
  a home path (`binding.declared-vs-used` 41, `binding.remote-to-prod` 12, `do.class-declaration` 39,
  `queues.consumer-dlq` 23; decision 21 of `docs/superpowers/specs/2026-12-11-home-path-decisions.md`). A field of a
  binding that is read otherwise is listed as the field (`kv_namespaces.id`, `queues.queue`), so it hides no binding:
  a producer whose queue holds one no longer makes `attest` refuse a local run, a Durable Object export or migration
  keeps its classes, and a migrations path that holds one hides only its own D1 binding's migrations, whose schema is
  then unknown, as for a literal empty one. `d1.check-then-act` (60) then reports a check-then-act INSERT there as
  `unknown`, never `fail`, and the rules that check a test's proof hold the scan as incomplete, as they do for a
  binding name the code reads that holds one, and count a code key in its file as not examined, never absent
  (`kv.atomic-requirement` 28, `kv.flag-propagation` 53, `queues.batch-redelivery` 51, `queues.idempotency` 43,
  `evidence.integrity` 16).
  A queue consumer whose dead letter queue holds one is read, and asked for a dead letter queue without it; an
  environment that is not read counts as one that may hold a producer in any account, and `discover` confirms no
  product in use while one is not read, or while a spread over the whole top level may add one. A Durable Object
  binding whose `class_name` is not written literally is `unknown` with its own question (`do_class_unresolved`), not
  asked to declare an empty class name.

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

[Unreleased]: https://github.com/ojungo69/flareplan/compare/v0.10.1...HEAD
[0.10.1]: https://github.com/ojungo69/flareplan/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/ojungo69/flareplan/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/ojungo69/flareplan/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/ojungo69/flareplan/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/ojungo69/flareplan/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/ojungo69/flareplan/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/ojungo69/flareplan/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/ojungo69/flareplan/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/ojungo69/flareplan/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/ojungo69/flareplan/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/ojungo69/flareplan/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/ojungo69/flareplan/releases/tag/v0.1.0
