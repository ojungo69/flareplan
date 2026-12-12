# FlarePlan

[English](README.md) · [日本語](README.ja.md)

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml) [![Source coverage](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml) [Apache-2.0](LICENSE)

Choose Cloudflare services from your coding agent. Describe what the project needs, compare candidates against official sources, and keep the evidence for the next time the decision comes up. FlarePlan complements Cloudflare's official tools by connecting their material to the requirements, alternatives and code in a particular project.

> Find ways to run customer code in isolation. Compare Cloudflare Sandboxes and Containers. Check recent announcements and show which limits I still need to verify.

FlarePlan runs locally as a **plugin for Codex, Claude Code, Grok Build or Antigravity**, a standalone CLI, or a stdio MCP server. Public product research works without a Cloudflare account.

## Install

All four plugins run from the public GitHub tag with Node.js 22.18 or later and pnpm 12.28.0. You can skip npm login and a global FlarePlan install. Run these commands in the terminal that will start your agent.

```sh
git clone --depth 1 --branch v0.4.0 https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
export PATH="$PWD/plugin/scripts:$PATH"
flareplan --version
```

From that checkout, run the row for your agent, then start a new session. Keep the checkout where you installed it. To use the same runtime in future terminals, add its absolute `plugin/scripts` directory to your shell's `PATH`.

| Agent | Register the native plugin |
| --- | --- |
| Codex CLI | `codex plugin marketplace add "$PWD"` then `codex plugin add flareplan@flareplan` |
| Claude Code | `claude plugin marketplace add "$PWD"` then `claude plugin install flareplan@flareplan` |
| Grok Build | `grok plugin install "$PWD/plugin" --trust` |
| Antigravity CLI | `agy plugin install "$PWD/plugin"` |

The Grok command trusts that plugin directory. All four plugins supply the research skill and the public research MCP tools. For npm installation, optional Claude hooks, desktop launch paths, offline use, or a server pinned to one project, see the [client setup guide](docs/mcp-clients.md). Published package versions are listed on [npm](https://www.npmjs.com/package/flareplan?activeTab=versions).

## Find a service

```sh
flareplan products search --query "isolated code execution" --json
flareplan products compare sandbox containers --query "isolated execution" --json
flareplan products search --query "packfiles" --updates --json
flareplan products search --query "control plane" --archive --json
flareplan products search --query "Workers" --archive --archive-page 2 --publication-offset 5 --json
```

**Where the results come from**

| Question | Sources and limits |
| --- | --- |
| What products can I compare? | Each online search reads the Docs Directory, developers' index and commercial portfolio. A newly listed entry can become a candidate before FlarePlan's next release. `--offline` uses a dated snapshot. |
| What was just announced? | `--updates` reads the current Blog RSS, the Developer Changelog landing page and up to 500 Wrangler releases. It searches up to 16,000 characters of visible Blog prose per article. Queries stay local. |
| What has fallen out of the feed? | `--archive` also reads official Blog sitemaps for English article URLs, a bounded sample of article pages and the first four Developer Changelog pages. The response reports what was read, skipped or truncated. A query can miss a mention in an unread article. |
| Does it meet my requirement? | Compare official passages, then check applicability, limits, availability and price. A missing link or an incomplete source leaves the question open. |

For more than five matches in a source, pass its `next_offset` to `--publication-offset` with the same query and archive page. To search the next batch of Blog articles, use the returned `blog.archive.next_page` as `--archive-page` with `--archive` and reset the publication offset to zero. Each request takes a fresh reading, so newly added or edited entries can change the order.

For example, `packfiles` found a December 10 Git storage article from its body even though the word was absent from every current RSS title and summary. An archive search for `control plane` also recovered an October D1 article outside that feed. [Git storage article](https://blog.cloudflare.com/scaling-artifacts-to-40-million-repos/) · [D1 article](https://blog.cloudflare.com/d1-control-plane/)

A dated Blog or Changelog entry can establish when Cloudflare announced a product. The actual service limits and project fit need their own evidence.

The December 12, 2026 audit found **217 listing IDs** across 149 documentation roots and 68 commercial listings. Of these, 213 yielded direct quotations and four yielded related material only. The bundled capability catalog covers 13 products and 19 capabilities. You can register a quotation and approve a `project-*` capability for another product. [Coverage report](https://github.com/ojungo69/flareplan/blob/main/docs/eval/product-coverage.md) · [Live source checks](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml)

## When to use FlarePlan alongside Cloudflare's tools

For a one-off product recommendation, a current specification or implementation help, start with [Cloudflare's skill](https://github.com/cloudflare/skills/tree/main/skills/cloudflare) and [official MCP servers](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/). FlarePlan helps you check that choice against your project and revisit it later.

Suppose you choose a conditional D1 write to prevent double bookings and rule out KV alone. If the quoted passage behind that rejection disappears, `sources sync` and `changes` can surface the original reason for review. [Booking example](https://github.com/ojungo69/flareplan/blob/main/evals/dev/10-rejection-reason-changed/case.yaml)

The default plugin searches and compares public information. To record and recheck requirements, use the CLI or [pin the MCP server to a project with `--repo`](docs/mcp-clients.md#search-and-compare-products).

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

## Quick start

Review an existing project, from its repository root:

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
flareplan sources sync --json && flareplan changes --updates --json  # recheck decision evidence and inspect recent releases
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
  "flareplan": "0.4.0",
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

## Commands

| Command | Does |
|---|---|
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
| `changes` / `change triage` | Impacts of changes on recorded decisions; the agent's verdict on one. |
| `cost` | A price-list estimate from `usage.yaml`, never an invoice. |
| `report` | The records as Markdown, JSON or HTML; Actions and exit code as for `check` without `--full`. |
| `doctor` | Checks the state root, the private home and the ledger for damage or hand edits. |
| `decision review`, `decision judge`, `obligation waive`, `suppress add`, `suppress migrate`, `trust` | Person-only steps. |

## Evaluation

| What | Result | Details |
|---|---|---|
| The 12 dev cases of the spec | 12 of 12 pass | `evals/dev`, `pnpm eval:dev` |
| Mutation of the honesty rules | 23 of 23 mutants caught | `docs/eval/mutation.md` |
| False positives on 12 official Cloudflare templates | fail 0 of 50, critical 0 of 50 | `docs/eval/clean-corpus.md` |
| A real temporary D1 database (level 2) | 1 winner among 20 concurrent claims; the control let all 20 win; a strong tested pass | `docs/eval/d1-level2.md` |
| A real project and account, read-only | 2 of 3 expected findings; the account comparison correctly left unknown | `docs/eval/dogfood-sync-hub.md` |
| Adding the then-current FlarePlan to official skills, Docs MCP, a checklist and other aids in single-session reviews | All six tasks tied. The study excluded multi-session rechecks. | [Results](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-comparison.md) and [protocol](https://github.com/ojungo69/flareplan/blob/main/docs/eval/bc-protocol.md) |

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
pnpm mutation              # the mutation kill list
./scripts/clean-corpus.sh  # false positives on the official templates
pnpm build                 # dist/
pnpm test:pack             # pack the npm package, install it and run it
```

Design: `docs/superpowers/specs/2026-12-06-flareplan-design.md`. Plan: `docs/superpowers/plans/2026-12-06-flareplan.md`.

## Contributing and security

Contributions are welcome: `CONTRIBUTING.md` explains the gates and the rules a change must keep. Report a
vulnerability privately, as `SECURITY.md` describes, not in a public issue. Changes are listed in `CHANGELOG.md`.

## License

FlarePlan is licensed under the Apache License, Version 2.0 (`LICENSE`). It includes third-party material under its
own licenses, among them excerpts of the Cloudflare documentation under CC BY 4.0; `NOTICE` lists them.
