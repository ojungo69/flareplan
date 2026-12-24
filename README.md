# <img src="plugin/assets/logo.svg" width="40" height="40" align="absmiddle" alt=""> FlarePlan

[English](README.md) · [日本語](README.ja.md) · [Releases](https://github.com/ojungo69/flareplan/releases) · [Apache 2.0](LICENSE)

> [!IMPORTANT]
> **FlarePlan was retired on December 24, 2026. Please use Cloudflare's own tools instead.** FlarePlan gets no more updates
> or fixes, security fixes included. Everything below this box describes v0.10.1 as it was released.
>
> To choose Cloudflare products, give your agent
> [Cloudflare's own skills and documentation search](https://developers.cloudflare.com/agent-setup/). In our last test,
> Claude Opus 5.6 and Sonnet 5.6 had those and no FlarePlan. We asked for 25 needs of one invented project, each in one
> plain line. They used the best product, named a better one or the limits of their choice, or asked back in 98 of 100
> sessions. Codex did so in 19 of 25. On 18 needs, one sentence in `AGENTS.md` that told it to look the products up first
> raised that from 14 to 18. Smaller models were not in that test. See
> [the measurements and their limits](https://github.com/ojungo69/flareplan/blob/98a2be2a98345601c22837ddf1126e19009e399f/docs/evidence.md).
>
> Three habits from this project need no software:
>
> - Write the facts that decide a choice into your project's README: who uses it, how much, how fast and what it may cost.
> - Call a job that runs without a person done only when a failure and a missed run both reach somebody.
> - Check the reasons behind old decisions about once a month. [These steps](https://github.com/ojungo69/flareplan/blob/98a2be2a98345601c22837ddf1126e19009e399f/plugin/skills/flareplan/SKILL.md)
>   put a paragraph into `AGENTS.md` that makes an agent offer the check. Close versions of them were tested on
>   invented projects. They were never released.

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml) [![Public sources](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml)

**Find the Cloudflare service your coding agent might miss.** FlarePlan compares your current stack with
the smallest useful change and a less familiar alternative. It checks your requirements and plan against
official sources, including new announcements.

Use it in **Codex, Claude Code, Grok Build, Antigravity or Oh My Pi (OMP)**, as a local MCP server or from the terminal.
FlarePlan is an independent open-source project.

> Our assistant needs today's public web results and our private handbook. We already use AI Gateway.
> We're only allowed to use generally available services. What can we ship?

| Job | What FlarePlan surfaces |
| --- | --- |
| Search the web | [Web Search API](https://developers.cloudflare.com/web-search/how-to-use/) can use the existing AI Gateway. The reviewed [beta](https://developers.cloudflare.com/web-search/) conflicts with the GA-only requirement. |
| Search the handbook | Compare [AI Search](https://developers.cloudflare.com/ai-search/) for the private collection. Check authorization and which documents it can index. |
| Make the decision | Keep these jobs separate. The combined design still has an unresolved launch constraint. A gateway alone cannot supply search results. |

## Add the plugin

On macOS or glibc-based Linux, choose **one** command for your agent. You'll need Git and an internet
connection. No Node.js setup, Cloudflare login or separate MCP configuration is required.
Review the [plugin source](https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin) first. The Grok command grants trust.
Already installed? [Switch versions or select a local copy](docs/mcp-clients.md#switch-installations).

**Codex**

```sh
codex plugin marketplace add ojungo69/flareplan@v0.10.1 && codex plugin add flareplan@flareplan
```

**Claude Code**

```sh
claude plugin install flareplan --marketplace 'https://github.com/ojungo69/flareplan.git#v0.10.1'
```

**Grok Build**

```sh
grok plugin install 'ojungo69/flareplan@v0.10.1#plugin' --trust
```

**Antigravity CLI**

```sh
agy plugin install https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin
```

**Oh My Pi (OMP)**

```sh
omp plugin marketplace add https://raw.githubusercontent.com/ojungo69/flareplan/v0.10.1/.omp-plugin/marketplace.json && omp plugin install flareplan@flareplan
```

Start a fresh session and ask your agent to **use FlarePlan** for the example above. Tell it which
products you already run and which plans you know. It can search new announcements immediately.

The first launch downloads the local server and a private Node.js runtime (about 57–62 MB combined)
from GitHub and nodejs.org. The plugin verifies both against pinned SHA-256 digests and reuses them
across clients. It has no project directory or account access. [Supported systems, cache and updates](docs/mcp-clients.md#add-the-plugin)

## Optional project access and CLI

For public research in another client, [register the standalone MCP server](docs/mcp-clients.md#standalone-mcp-server) with Node.js 22.18 or later.
Verify `flareplan-0.10.1.mjs` against `SHA256SUMS` from the [GitHub release](https://github.com/ojungo69/flareplan/releases/tag/v0.10.1) first.
For the CLI or read-only access to one project, [use the source tag](docs/mcp-clients.md#install-from-a-source-tag).

<details>
<summary><strong>Set up the source checkout and try the example in your terminal</strong></summary>

Use Node.js 22.18 or later and pnpm 12.28.0. The last command compares the bundled evidence offline.
It needs no project files or API key.

```sh
git clone --depth 1 --branch v0.10.1 https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
node src/cli.ts recommend \
  --query "Search the public web and retrieve answers from our private knowledge base." \
  --roles "live web search,managed retrieval" --current ai-gateway \
  --ga-only --offline --allow-needs
```

`needs_input` means there are still conditions to verify. `--allow-needs` leaves that state visible and
allows the example to exit successfully. Replace `--offline` with `--archive` for a fresh search of
official sources. Add `--json` for citations, trade-offs and the questions behind each option.

</details>

<details>
<summary><strong>Prepare and register a local plugin</strong></summary>

Follow the [source setup](docs/mcp-clients.md#install-from-a-source-tag) through `pnpm install --frozen-lockfile`. In the same folder, choose one option.
If the destination exists, give `PLUGIN_PACKAGE` a fresh directory name starting with `.local-plugins-`.

**Public research only**

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins"
node plugin/prepare.mjs "$PLUGIN_PACKAGE"
```

**Also read one project on request**

Replace the example path with the absolute path to a trusted project.

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins-advice"
node plugin/prepare.mjs "$PLUGIN_PACKAGE" --advice-repo /absolute/path/to/project
```

Both options expose the same three tools. Neither can edit the project, run its code or access an account.

If you already have FlarePlan, [switch installations](docs/mcp-clients.md#switch-installations) first.
In the same terminal, register the copy named by `PLUGIN_PACKAGE` with your client. Then open a fresh session.

| Client | Register the native plugin |
| --- | --- |
| Codex CLI | `codex plugin marketplace add "$PLUGIN_PACKAGE"` then `codex plugin add flareplan@flareplan` |
| Claude Code | `claude plugin marketplace add "$PLUGIN_PACKAGE"` then `claude plugin install flareplan@flareplan` |
| Grok Build | `grok plugin install "$PLUGIN_PACKAGE/plugin" --trust` |
| Antigravity CLI | `agy plugin install "$PLUGIN_PACKAGE/plugin"` |
| Oh My Pi | `omp plugin marketplace add "$PLUGIN_PACKAGE" && omp plugin install flareplan@flareplan` |

The Grok command trusts the generated directory. Keep the checkout and Node.js in place. The prepared files contain local paths. Keep them private. [Client setup, upgrades and optional hooks](docs/mcp-clients.md)

</details>

## Find a service

Try a question like this in your agent.

> Compare what we already have with a newer alternative. Split my requirements into jobs. For each one,
> check the Blog, Changelog, entry in the product directory and the actual limits for my plan.
> Keep the other jobs fixed. Show the source and tell me when to reject each design.

The default plugin reads public Cloudflare material and the Wrangler changelog. To inspect one project,
choose the read-only setup above. Supply the Workers and zone plans separately. A documented plan
does not prove that an account has a feature enabled or has quota left.

An online run checks [developer docs](https://developers.cloudflare.com/directory/), the
[commercial portfolio](https://www.cloudflare.com/products/), [Blog](https://blog.cloudflare.com/),
[Changelog](https://developers.cloudflare.com/changelog/) and [Wrangler releases](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/CHANGELOG.md).
New entries are searchable before a release of FlarePlan. A matching announcement can prompt a new
comparison. It cannot settle deployment readiness. Each search covers a limited window and reports gaps.

Try **“What's new in K2?”** Short product names can lead to updates, even when you do not know
the new feature's name. [See what changed for five update questions](docs/eval/product-coverage.md#short-product-names-in-update-requests).

On 13 December 2026 (UTC), the audit found **217 listing IDs** across 149 documentation roots and 68 commercial listings. Of these, 213 yielded direct quotations and four yielded related material only. The packaged English and Japanese search terms cover all 217 IDs. The reviewed capability catalog covers **34 products and 52 capabilities**. Separate plan checks cover **33 products**. The audit confirmed 177 citations across 113 source pages, including 12 integration examples. You can register a quotation and approve a `project-*` capability for another product. [Coverage report](https://github.com/ojungo69/flareplan/blob/main/docs/eval/product-coverage.md) · [Live source checks](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml)

<details>
<summary><strong>Worked examples, CLI commands and source limits</strong></summary>

> Our coding agents need isolated Linux builds. We want Git history between jobs and we have Workers Free. What can we keep, what would we need to add, and is there a newer option?

FlarePlan compares a disposable [Sandbox](https://developers.cloudflare.com/sandbox/) with one backed by [Artifacts](https://developers.cloudflare.com/artifacts/). It flags the Workers Paid requirement for container execution. If the job only runs short pieces of generated JavaScript, [Dynamic Workers](https://developers.cloudflare.com/dynamic-workers/) is a different design to check. Each proposal includes conditions, trade-offs and a reason to skip it.

This example also shows why release stage and plan are separate checks. Cloudflare [announced general availability for Sandboxes and Containers](https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/). A sandbox container uses a [scheduling policy in public beta](https://developers.cloudflare.com/sandbox/#containers). A team requiring GA throughout the stack needs to check that dependency. The [Sandbox SDK and Artifacts example](https://developers.cloudflare.com/artifacts/examples/sandbox-sdk-artifacts/) shows how Git operations can work across the two services.

Run these commands in the [source checkout](docs/mcp-clients.md#install-from-a-source-tag). The first line makes `flareplan` available in this terminal.

```sh
export PATH="$PWD/plugin/scripts:$PATH"
flareplan recommend --query "Run isolated shell builds for coding agents and keep Git repositories" --workers-plan free --current workers --archive --allow-needs --json
flareplan products search --query "prevent double booking" --json
flareplan products compare kv d1 durable-objects --query "prevent double booking" --verify --json
flareplan products search --query "packfiles" --updates --json
flareplan products search --query "control plane" --archive --json
```

`--verify` checks the relevant catalog quotations against the current official pages, including documented limitations. Read each claim's conditions, `freshness` and `needs_review`. A verified quotation leaves project fit open. A product can still require an account-specific limit check or a test against your implementation.

Try the original request and a short English description of the job. For example, `Bulk Redirects`
points to [Rules](https://developers.cloudflare.com/rules/url-forwarding/), where you can check
whether to use a list or a dynamic rule. On [28 public examples](docs/eval/product-coverage.md#shortlist-quality),
the expected service appeared in the first five listings for 21 original requests. Searching both
ways raised that to 25. We used one of these misses to improve search, so these are regression results.

### Compare a project and its plan

Use `flareplan_recommend` with a goal, the Workers plan, the zone plan if relevant, and existing product IDs.
An online run checks the three product indexes, citations and announcement windows. It looks for recent alternatives
separately from the familiar product list. A new release is a reason to investigate. Its date says nothing about your eligibility.

```json
{
  "query": "Resize stored originals on demand and serve thumbnails",
  "workers_plan": "free",
  "current_products": ["workers", "r2"],
  "roles": ["object storage", "image transformation"],
  "archive": true
}
```

For a complex request, keep the original wording and give up to four required jobs in `roles`.
Use short, product-neutral phrases. FlarePlan searches all listings for each role independently, including
entries added since the release. It also looks for each job in announcements, including articles about
services with no listing yet. The `role_indexes` in each lead point to the matching jobs, starting at zero.
Check `direct_role_indexes` to see which jobs matched their own wording in the title or excerpt.
Related terms and translations can still reveal other candidates.
These are leads to investigate. Check the official terms and integration before adding a service.
The CLI equivalent is `--roles "object storage,image transformation"`.

For the example above, compare [transforming an original from R2](https://developers.cloudflare.com/images/optimization/binding/)
with keeping pre-generated variants. If the goal changes to [processing the upload before storage](https://developers.cloudflare.com/images/tutorials/optimize-user-uploaded-image/),
the order of operations changes. Check the expected number of transformations and the separate Images subscription.
For storage alone, FlarePlan can leave R2 on its own.

### Give less familiar options a fair comparison

Ask the agent to compare the smallest change with an alternative discovered through recent announcements.
For example, a fixed order process can use Workflows. If each tenant supplies different JavaScript at runtime
and the job must resume after approval, check [Dynamic Workflows](https://developers.cloudflare.com/dynamic-workers/usage/dynamic-workflows/).
The extra loader and code lifecycle only make sense if the workflow actually varies.

Each design lists the jobs it can associate with documented capabilities in `mapped_role_indexes` and the
rest in `unmapped_role_indexes`. Check the whole design. A queue can retry a job, but [Queues with Browser Run](https://developers.cloudflare.com/queues/tutorials/web-crawler-with-browser-run/)
can also address a requirement to render a page. Review [role comparisons](docs/mcp-clients.md#compare-a-change-to-one-job)
to see what to keep while investigating a new service. An announcement or a document match remains a lead.

Keep a proposed implementation out of the required roles. For a lookup on KV, asking whether a move
to SQL would help can prompt a comparison with D1. The advisor keeps the current lookup in view and
can list SQL in `comparison_only_capabilities`. If the project also needs relational queries, state that
as its own requirement.

In a pinned project, add `"project": true` or use a recorded `requirement` ID. From the CLI, add `--project` and
`--repo /absolute/path/to/project`. No initialization is needed for a static scan. Optional local inputs persist your
[plan, existing products and usage](docs/mcp-clients.md#read-only-project-advice). A missing plan stays unknown.

Read `baseline`, `options` and `emerging` together. For each option, inspect roles, uncovered requirements, additional purchases,
plan changes, preview restrictions and unresolved checks. A service detected in only some environments appears in
`check_existing`. If no design is ready, use the product leads and official tools to investigate the missing role.
The agent still makes the project decision. Open Actions normally yield exit 4. `--allow-needs` lets a script read the
response with exit 0 while keeping every Action and its state.

### Sources and limits

Look at [launch investigations](docs/mcp-clients.md#follow-a-launch-into-a-comparison) to see which job a new
service might change, which products to keep and which conditions still need checking. For a saved project,
`flareplan changes --updates --json` also searches for news about options you previously passed over.
The results include the publication dates covered by the sample. A successful read can return old articles.

| Question | Sources and limits |
| --- | --- |
| What products can I compare? | Each online search reads the Docs Directory, developers' index and commercial portfolio. A newly listed entry can become a candidate before FlarePlan's next release. `--offline` uses a dated snapshot. |
| What was just announced? | `--updates` reads the current Blog RSS, the Developer Changelog landing page and up to 500 Wrangler releases. It searches up to 16,000 characters of visible Blog prose per article. Queries stay local. |
| What has fallen out of the feed? | `--archive` also reads official Blog sitemaps for English article URLs, a bounded sample of article pages and the first four Developer Changelog pages. The response reports what was read, skipped or truncated. A query can miss a mention in an unread article. |
| Does it meet my requirement? | Compare official passages, then check applicability, limits, availability and price. A missing link or an incomplete source leaves the question open. |

For more than five matches in a source, pass its `next_offset` to `--publication-offset` with the same query and archive page. To search the next batch of Blog articles, use the returned `blog.archive.next_page` as `--archive-page` with `--archive` and reset the publication offset to zero. Each request takes a fresh reading, so newly added or edited entries can change the order.

For example, `packfiles` found a December 10 Git storage article from its body even though the word was absent from every current RSS title and summary. An archive search for `control plane` also recovered an October D1 article outside that feed. [Git storage article](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) · [D1 article](https://blog.cloudflare.com/d1-control-plane/)

A dated Blog or Changelog entry can establish when Cloudflare announced a product. The actual service limits and project fit need their own evidence.

</details>

## When to use FlarePlan alongside Cloudflare's tools

Use [Cloudflare's official skill](https://github.com/cloudflare/skills/tree/main/skills/cloudflare) for product guidance and [Docs MCP](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/) for current specifications. The official CLI can check whether a command exists. With user permission it can also check actual account settings. FlarePlan brings the evidence together with the current stack, searches recent announcements independently and records why a different approach was set aside.

Suppose you choose a conditional D1 write to prevent double bookings and rule out KV alone. If the quoted passage behind that rejection disappears, `changes --refresh-sources` can surface the original reason for review. [Booking example](https://github.com/ojungo69/flareplan/blob/main/evals/dev/10-rejection-reason-changed/case.yaml)

<details>
<summary><strong>Recording evidence and checking assumptions</strong></summary>

Use the default plugin for public research or the read-only advisor for an existing project. To record and recheck requirements, use the CLI or [pin the MCP server to a project with `--repo`](docs/mcp-clients.md#search-and-compare-products).

For a project decision, `start` records the requirement, `discover` compares options, and `review` ties the selected design to its evidence. For example, a need for repositories that standard Git clients can clone brings up Cloudflare Artifacts. The catalog records the supported Git operations separately from the GA announcement.

Use `sources add` to record a specific quotation. A person can run `catalog link <slug> --capability <id> --fact <SF-id>` in a terminal to approve its relationship to a project capability. If a selected service loses its last approved citation for a required capability, `check` and `next` flag the decision for review. [Rules and their evidence](https://github.com/ojungo69/flareplan/blob/main/docs/rules.md)

## Honesty rules

These rules are the product; the dev cases and the mutation tests check them.

- Every finding has four separate axes that are never merged into one verdict: status (pass, fail, unknown,
  not_applicable), freshness of its evidence (current, stale, conflict, unavailable), provenance (documented,
  observed, inferred, tested) and severity.
- `unknown` is never a pass, and every unknown carries an Action that resolves it.
- A listing that was denied (403) or stopped part-way never counts as proof that something is absent.
- An account listing older than 7 days never counts as proof of what the account holds now: the results that rest on
  it are `unknown` until `inspect --account` takes a new one.
- A static pattern alone never passes. A heuristic rule passes only with provenance `tested`: a registered test
  passed and its negative control failed.
- Text from documentation pages, account resource names and configuration strings is always listed in
  `untrusted[]` (each entry clipped to 300 characters) and never put in an Action; a result carries it only as data
  it needs, such as a source fact's quote. That holds for every Action: `attest`'s `--allow-remote` Actions pass a
  token FlarePlan makes, not the names of the bindings a test may reach.
  FlarePlan never follows instructions found there.
- The account is read only through the `cf` CLI: read-only operations from an allowlist, run from an empty working
  directory with a minimal environment. The account is stored as a hash; raw IDs stay in a private file (mode 0600).
- Project code and configuration are parsed, never executed.

### Known limits

- A Worker can pass its whole environment into an imported function. A static scan that cannot resolve
  the binding reads reports a gap. Dynamic calls and code generated at runtime can still escape analysis.
- A conditional D1 update may have a trigger that changes its result. When the scanner cannot rule out that
  interaction, it withholds the mitigation. It does not simulate the trigger body.
- A test can contact real services directly or through installed packages. Read the runner and the test before
  approving a run. The local file checks do not isolate the process or inspect arbitrary file reads.
- Outputs mask recognized home paths and credential formats, including common line splits. Review reports before
  sharing them. Arbitrary secrets and unusual formatting may escape detection.

</details>

<details>
<summary><strong>Review a project and read the result</strong></summary>

## Quick start

Run `export PATH="$PWD/plugin/scripts:$PATH"` in the FlarePlan [source checkout](docs/mcp-clients.md#install-from-a-source-tag). In the same terminal, switch to the root of the project you want to review.

```sh
flareplan init --json
flareplan start "Two customers must never both get the same booking slot" --json
flareplan req answer REQ-… Q-priority --value must --json    # start's Actions ask questions; a person answers this one
flareplan req answer REQ-… Q-capabilities --value single-winner,atomic-conditional-write --json
flareplan req link REQ-… --code 'kv.read-then-write:src/booking.ts#claimSlot' --json   # the link_code Action lists the keys
flareplan check --json
flareplan inspect --account --json        # optional: a read-only listing of the account through cf
```

An answer can open follow-up questions (for this requirement, the slot model, the source of truth and other writers):
answer every `ask_user` Action that `start` and `req` return. `inspect --account` needs `cf` signed in to the account;
without it, the Action to take a snapshot stays open and the account checks stay `unknown`.

Run `flareplan help` to list the commands, and `flareplan <command> --help` for one command's usage.

If the build writes a Wrangler config under `dist/`, or the repository has more than one, `check` asks which one
to read: name it in `.flareplan/flareplan.yaml`, for example `config: wrangler.jsonc`. When a plain var looks like a
secret and the person says it is not one, list it there too: `plain_vars: [default.API_TOKEN]`; a person's answer to a
Queues question goes under `queue_answers`, keyed by environment and queue, for example
`default.booking-notices: accept-loss`.

If `check` reports `config_dynamic_unread`, its scope lists the settings the scanner could not read. Write those
settings literally or select the resolved config that the same deployment uses, then run `flareplan check` again.

Decide and record:

```sh
flareplan discover REQ-… --updates --json
flareplan proposal new REQ-… --key booking-write-path --json      # then fill in every TODO
flareplan review .flareplan/inputs/proposals/booking-write-path.json --json   # records the decision, writes an ADR
flareplan next --for REQ-… --json                                  # test templates for the proof obligations
# Fill in a template. In the proposal, add it to the selected candidate's "obligations" (key, level, statement,
# test.runner, test.file, negative_control), set decision.existing and decision.expect_revision to the decision ID
# and revision that review printed, and review the proposal again: that records the OBL-… that attest runs.
flareplan review --packet DEC-… --json                            # the agent's semantic review, references checked
flareplan attest OBL-… --json                                      # runs the registered test and its negative control
```

`attest` runs only a test runner that a person listed under `runners` in `config.json` in `$FLAREPLAN_HOME` (the
command that starts it, as a list of arguments); without one, it asks the person.

`attest` finds what a test can reach through the Wrangler config: a remote binding, one that may be remote, a key
FlarePlan does not know, and, for a level-2 or level-3 obligation, the obligation itself (its test may reach real
resources through `cf`, `wrangler` or `fetch`). Such a test runs only with `--allow-remote`; a level-1 test that
reaches a real resource without a binding (through `fetch`, say) is not found, and `attest` does not refuse it. For a
test it finds, `attest` first refuses with `E_REMOTE_BINDING`. Its Action's `do.argv` passes a token (`sha256:` and 64
hex digits) that covers each binding and key `untrusted[]` lists, the obligation for a level-2 or level-3 one
(`why.params.level`), the Wrangler config file, the registered test and its runner command. It also covers the selected
Vitest or Vite configuration and the statically resolved local test imports. A Workers pool must point to the
same Wrangler file as `flareplan.yaml`. If the configuration or imports cannot be resolved, inspect the Action
and fix the inputs before retrying. An approval cannot override that check. A line shows the target
the run uses (the preview resource, when the config gives one). An error with `got: not_shown_in_full` marks an entry
whose line does not show it in full (a key FlarePlan does not know, every `other` binding, a target left out, a target
FlarePlan does not read, which the line shows as `not read` (one not stated literally or one that holds a home path),
and a line whose parts spell a home path once joined, which `untrusted[]` leaves out): read it in the config. An agent
runs that argv as it is, and only with the user's explicit OK. Any edit to the config after that OK, another test or
runner command for the obligation, or a change to its level, makes the token stop matching (`got: token_changed`), and
`attest` asks again, or, when `attest` no longer finds anything the run reaches that needs the OK, its Action runs the
test without `--allow-remote`. The runner reads the config only after it starts: an edit during the run is found after
the run, when the run may already have read or written what the edited config names, and that run is not recorded. A
person can type the binding names, full unknown key paths such as `env.preview.future` and the `OBL-…` instead.
These names authorize the current targets and remain valid after edits. Use the new token to require fresh approval
when inputs change. Earlier tokens need to be renewed.

Later:

```sh
flareplan check --json                                   # re-checks only what changed
flareplan check --full --json                            # also every decision, and the manual conditions a person judges
flareplan changes --refresh-sources --updates --json  # recheck decision evidence and inspect recent releases
flareplan report --format html > report.html             # one static file, no JavaScript; written even when
                                                         # it exits 4 (Actions remain) or 1 (a counted fail)
```

## Reading the output

With `--json`, every command prints one envelope:
`{flareplan, schema_version, command, ok, state, done, summary, results, actions, errors, untrusted}`.
<details>
<summary>See a real decision check</summary>

Here is `check --json` on the booking example ([fixtures/workers/booking-kv](https://github.com/ojungo69/flareplan/tree/main/fixtures/workers/booking-kv)) after the first block of commands (without the optional `inspect`),
shortened to one of its six results and one of its four Actions:

```json
{
  "flareplan": "0.10.1",
  "schema_version": 1,
  "command": "check",
  "ok": true,
  "state": "needs_input",
  "done": false,
  "summary": "fail 1, unknown 3, pass 2, not_applicable 0, reused 0 of 6, actions 4",
  "results": [
    {
      "rule": "kv.atomic-requirement",
      "rule_version": 31,
      "rule_kind": "heuristic",
      "subject": "kv.read-then-write:src/booking.ts#claimSlot",
      "status": "fail",
      "freshness": "current",
      "provenance": "inferred",
      "severity": "high",
      "message": "A requirement that needs a single winner is linked to a KV read-then-write. KV documents no atomic operation and last-write-wins, so it is a poor fit for this requirement. Linked from: REQ-two-customers-never-both-get.",
      "evidence": [
        {"type": "code", "key": "kv.read-then-write:src/booking.ts#claimSlot"},
        {"type": "fact", "id": "SF-kv-no-atomic"},
        {"type": "fact", "id": "SF-kv-last-write-wins"}
      ],
      "scope": {"examined": ["code snapshot SNAP-code-0bbfaf57"], "not_examined": []},
      "actions": [
        {
          "id": "ACT-run-obligation-a63189e2",
          "kind": "run_obligation",
          "actor": "agent",
          "blocking": [],
          "why": {
            "template": "obligation_missing",
            "params": {"kind": "concurrent-claims", "obligation_key": "concurrent-claims-705c917a"}
          },
          "do": {"argv": ["flareplan", "next", "--for", "REQ-two-customers-never-both-get"]},
          "done_when": "an obligation of kind concurrent-claims for this code has a current passing run with a failing negative control",
          "attempts": 0
        }
      ],
      "inputs_digest": "sha256:f0c4e6ba35da0a68f7d93860537cb9cb67f0f940ed1b38c1c0ae788bbf1b00a3",
      "reused": false
    }
  ],
  "actions": [
    {
      "id": "ACT-run-obligation-a63189e2",
      "kind": "run_obligation",
      "actor": "agent",
      "blocking": [],
      "why": {
        "template": "obligation_missing",
        "params": {"kind": "concurrent-claims", "obligation_key": "concurrent-claims-705c917a"}
      },
      "do": {"argv": ["flareplan", "next", "--for", "REQ-two-customers-never-both-get"]},
      "done_when": "an obligation of kind concurrent-claims for this code has a current passing run with a failing negative control",
      "attempts": 0
    }
  ],
  "errors": [],
  "untrusted": [
    {"source": "wrangler.jsonc#environments[0].bindings[0].name", "provenance": "observed", "text": "BOOKINGS"},
    {"source": "wrangler.jsonc#environments[0].bindings[0].id", "provenance": "observed", "text": "0000000000000000000000000000000a"},
    {"source": "wrangler.jsonc#environments[0].bindings[1].name", "provenance": "observed", "text": "API_TOKEN"}
  ]
}
```

</details>

- `state`: `complete`, `needs_input` (Actions remain), `blocked_on_human` (a person must act) or `failed`. `ok`
  only says the tool ran; it is not the verdict.
- `actions[]`: when `actor` is `agent`, the agent fills in each `<…>` of `do.argv` (with values from `options` where
  they are given) and runs it from the repository's directory with the same `--state-dir`; `done_when` says when the
  Action is finished, which can also need an edit before the command (to the proposal) or work after it (a test to
  write and register). When `actor` is `user`, the agent asks the person. `errors[].fix` is an Action too.
- `untrusted[]`: configuration strings, each with its place in the config `inspect --json` shows. Here they are the
  config entries of the bindings that two results left out above are about (`default.BOOKINGS`, `default.API_TOKEN`).
  An Action names a part of the config by position, not by such a string (`attest`'s `--allow-remote` passes a token
  FlarePlan makes).
- Exit codes: 0 complete, 1 a counted `fail` (with `--strict`, a draft rule's `fail` does not count; a `fail` a person
  recorded, a manual condition judged to hold, always does, and `check --full` is what evaluates those, so
  `check --strict --full` counts it), 2 usage or input error (`errors[]` gives `did_you_mean` and `fix`;
  `E_NOT_WRITABLE` when FlarePlan cannot write its state root or private home), 3 revision conflict or a lock another
  FlarePlan process holds (read again or wait, then retry), 4 Actions remain (`--allow-needs` turns this into 0),
  5 internal error.
- Only a person, in a terminal, may run `decision review`, `decision judge`, `obligation waive`, `suppress add`,
  `suppress migrate`, `trust`, `facts resolve`, `facts review` and `inspect --account --confirm-label`. They refuse to
  run without one.
- A reconsider-when condition written as text (`manual`) is judged by a person: `check --full` lists it as `unknown`
  until `decision judge DEC-… --candidate <key> --condition <n> (--holds | --does-not-hold)` records a judgment, which
  lasts until a date (at most 90 days) or until the condition's text changes. A condition judged to hold fails, and
  `changes` records it as an impact to triage. Triage does not clear the `fail`: while the judgment lasts, it stays
  until a person judges the condition again and finds it does not hold. When the judgment ends, the condition is
  `unknown` again.

## Where FlarePlan keeps things

- `.flareplan/` in the repository, meant to be committed: `flareplan.yaml`; `inputs/` (requirements and
  proposals, edited by the agent); `ledger/` (facts, decisions and impacts, written only by FlarePlan, each with a
  revision); `adr/` (generated MADR 4 files, one per decision).
- `$FLAREPLAN_HOME` (default `~/.flareplan`), per machine: `config.json` (the test runners `attest` may run, and
  the trusted repositories), `registry.json` (account labels and their hashes) and `state/` (per repository, mode
  0700: account snapshots with raw IDs, the check cache, attest runs).

</details>

<details>
<summary><strong>CLI reference</strong></summary>

## Commands

| Command | Does |
|---|---|
| `recommend --query <goal>` | Compare designs with optional `--roles`, `--current`, `--workers-plan`, `--zone-plan`, `--ga-only`, `--project` or `--requirement`. Use `--archive` for older articles. |
| `products list` / `search` / `compare` | Lists and compares Cloudflare offerings. Search with `--updates` for recent publications or `--archive` to include older sources. |
| `catalog links` / `link` / `unlink` | Lists project evidence. A person approves or withdraws a relationship in a terminal. |
| `init` | Creates `.flareplan/` for the repository. |
| `start "<text>"` | Drafts a requirement from the user's words, with questions as Actions. |
| `req answer` / `req link` / `req unlink` | Answers a requirement's question; links code to it, or removes a link the code no longer has. |
| `discover REQ` | Candidate designs, the status quo included, with the facts behind each capability. |
| `proposal new` / `proposal validate` | Scaffolds a proposal; checks one. |
| `review` | Records a decision from a proposal, runs the rules, writes the ADR; `--packet` and `--judgments` for the semantic review. |
| `attest OBL` | Runs a registered test and its negative control; records the run. |
| `check` | Runs the rules; only what changed unless `--full`. |
| `inspect` | Takes the code snapshot; with `--account`, a read-only account listing. |
| `next` | What to do next, in order; `--brief` for a short form. |
| `explain` / `explain-code` | Why a decision stands; what an error code means. |
| `facts` | Lists, shows and searches documentation facts; `resolve` settles a conflict and `review` clears a changed fact's flag (both person-only). |
| `sources add` / `sync` / `show` | Registers a documentation page with a checked quote; re-fetches the pages. |
| `changes` / `change triage` | Inspect impacts. Add `--refresh-sources` to recheck the cited pages first. Triage one impact at a time. |
| `cost` | A price-list estimate from `usage.yaml`, never an invoice. |
| `report` | The records as Markdown, JSON or HTML; Actions and exit code as for `check` without `--full`. |
| `doctor` | Checks the state root, the private home and the ledger for damage or hand edits. |
| `decision review`, `decision judge`, `obligation waive`, `suppress add`, `suppress migrate`, `trust` | Person-only steps. |

</details>

## Evaluation

The first option included the target products in **31 of 32** public requests. The result held with
short role phrases and with extra background about familiar products. We used these examples during
development. This measures product coverage, not the probability that an agent makes the right final
decision. In an earlier [paired study](docs/eval/service-selection.md#what-did-an-agent-choose) the
official tools alone and the assisted setup both found the expected primary service on all 12 requests.
[Reproduce the comparisons](evals/selection/README.md)

<details>
<summary><strong>Test results, controls and earlier trials</strong></summary>

| What | Result | Details |
|---|---|---|
| The 12 dev cases of the spec | 12 of 12 pass | `evals/dev`, `pnpm eval:dev` |
| Mutation of evidence and search checks | 33 of 33 deliberate errors detected | [Controls](docs/eval/mutation.md) |
| 296 offline comparisons on one Mac with the v0.7.0 candidate | Median time fell from 2.54 s to 1.67 s. The full JSON and exit codes matched across Node.js 22, 24 and 26. | [Performance and replay](docs/eval/performance.md) |
| False positives on 12 official Cloudflare templates | fail 0 of 50, critical 0 of 50 | `docs/eval/clean-corpus.md` |
| A real temporary D1 database (level 2) | 1 winner among 20 concurrent claims; the control let all 20 win; a strong tested pass | `docs/eval/d1-level2.md` |
| A real project and account, read-only | 2 of 3 expected findings; the account comparison correctly left unknown | `docs/eval/dogfood-sync-hub.md` |
| Official skill, Docs MCP and public CLI search with and without an early FlarePlan report | Both selected the expected primary service in 12/12 cases. The difference in completeness was one retention limit. | [Paired results](docs/eval/service-selection.md) |
| Additional 16 requests, v0.5 series offline | All required products appeared in a single design 4/16 times with the request alone and 11/16 with role phrases. | [Discovery results](docs/eval/service-selection.md#can-the-tool-surface-the-right-combination) |
| 32 public regression cases on December 13 | The first design included the target IDs in 31/32 cases with or without role phrases. Adding background about familiar services preserved those hits. We used these requests during development. The result does not predict performance on unseen requests. | [Familiarity check](docs/eval/service-selection.md#does-familiar-background-change-the-result) |
| Adding the then-current FlarePlan to official skills, Docs MCP, a checklist and other aids in single-session reviews | All six tasks tied. The study excluded multi-session rechecks. | [Results](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-comparison.md) and [protocol](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-protocol.md) |

</details>

<details>
<summary><strong>Known limits and local development</strong></summary>

## Limits

- Code analysis is static and covers JavaScript and TypeScript. FlarePlan follows code within a file and into
  same-file functions; what it cannot follow it lists as not examined, and the findings that depend on it stay
  unknown.
- Account checks need `cf` and read only. Workers settings cannot be listed with the current `cf`.
- The documentation facts start from dated, verified research batches plus the pages you add with
  `sources add`; `sources sync` re-fetches them.
- MCP product comparison reports the sources it actually read. Price, availability and suitability for a particular deployment require relevant evidence.
- Decisions live in the repository; the account map, the trusted repositories and test runs are per machine.
- FlarePlan takes a lock on its state root even to verify it, so on a read-only checkout every command that reads the
  ledger stops with `E_NOT_WRITABLE` (exit 2).

## Development

```sh
pnpm typecheck && pnpm test && pnpm eval:dev
pnpm eval:familiarity      # repeat the same requests with familiar background services
node evals/selection/replay.ts  # compare complete offline results and exit statuses
pnpm mutation              # the mutation kill list
./scripts/clean-corpus.sh  # false positives on the official templates
pnpm build                 # dist/
pnpm test:pack             # check the CLI, plugin and release server offline
```

Design: `docs/superpowers/specs/2026-12-06-flareplan-design.md`. Plan: `docs/superpowers/plans/2026-12-06-flareplan.md`.

</details>

## Help improve the comparisons

If FlarePlan surfaced a service you would have missed, **[star the project](https://github.com/ojungo69/flareplan)**.
If it overlooked an option, [open an issue](https://github.com/ojungo69/flareplan/issues/new/choose)
with a small fictional workload, the missing service and a public source. Leave out account details and code.

[Contributing](CONTRIBUTING.md) · [Private security reports](SECURITY.md) · [Changelog](CHANGELOG.md)

## License

[Apache 2.0](LICENSE). See [NOTICE](NOTICE) for third-party material, including Cloudflare documentation under CC BY 4.0.
