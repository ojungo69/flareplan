# FlarePlan

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

FlarePlan helps coding agents choose Cloudflare services that fit a project's requirements and revisit the choice as Cloudflare changes.

The npm package includes a CLI, a local MCP server and a Claude Code skill. An agent can:

- compare keeping the current design with alternatives on required capabilities, conditions and evidence;
- find recently announced services and changes in the Cloudflare Changelog, Blog and Wrangler release notes;
- record the decision with quotes from Cloudflare's documentation and keys into the project's own code;
- prove the risky parts with registered tests that also run against a negative control;
- re-check all of it later, when the code, the account or the documentation changes.

Use Cloudflare's official MCP servers, skills and plugins to investigate individual products. FlarePlan connects
those findings to the project's requirements, code and alternatives so the agent can explain its choice.

## Find a service

You can compare services before creating a project or signing in to Cloudflare. Search by the job you need to do,
then compare the returned product slugs against a specific criterion.

```sh
flareplan products search --query "isolated code execution" --json
flareplan products compare sandbox containers --query "isolated execution" --json
flareplan products search --query "Git repositories" --updates --json
```

Each online search reads the Docs Directory, global documentation index and public commercial product portfolio.
New listings enter the search without a FlarePlan release. On December 12, 142 Directory entries and 113 product
index entries resolved to 149 distinct documentation roots. Another 68 commercial offerings brought the total to
217 listing IDs. A sales ID such as `product:rdp` can link to a broader documentation family. A redirect or related
guide carries its own source and cannot automatically establish an offering's capabilities.
[Docs Directory](https://developers.cloudflare.com/directory/), [product documentation index](https://developers.cloudflare.com/llms.txt),
[commercial product portfolio](https://www.cloudflare.com/products/).

Use `products list --limit 20 --offset 0` and follow `next_offset` to enumerate all entries. Each source reports
its origin, date, count and read status. `--offline` reads the dated snapshot. A daily workflow checks listing
changes, and its weekly evidence check exercises the source reader for every listed ID. [Live index monitor](https://github.com/ojungo69/flareplan/actions/workflows/product-index.yml) · [Full-inventory coverage check](https://github.com/ojungo69/flareplan/blob/main/docs/eval/product-coverage.md)

Comparison returns citations and source coverage per product. A text match is a lead for the agent to assess.
The packaged capability catalog has independently curated definitions. For a project-specific capability such as
`project-isolated-execution`, record an exact quote from the product’s own documentation or commercial page with `sources add`. A reviewer can then run
`catalog link <slug> --capability <id> --fact <SF-id>` in a terminal. The approval is local to the checkout and
the reviewed evidence. `catalog links` shows its state and `catalog unlink` withdraws it. If a selected service
loses its last approved citation for a required project capability, `check` and `next` flag the decision for review.

## What it is for

- Decisions that must hold up later: "can two customers get the same slot?", "is this kill switch fast enough?",
  "does staging read production data?".
- Reviews of a Worker's configuration, code and account against its business rules.
- Knowing when a past decision needs another look, and why.

For a new selection, run `flareplan discover REQ-… --updates --json`. Add `--grep <term>` to search recent titles
and excerpts and find matching uncatalogued Directory entries. The search term stays local.
`selection_scope` reports the catalog size and how many Directory entries were read. `updates.sources` reports
each publication window separately, including failures and limits. Follow an item's `ref` into `untrusted[]` for
its title, link, excerpt and publication date where supplied. The windows cover the latest Changelog page, the
current Blog feed and up to 500 Wrangler versions, with up to five matches per source.

Check a lead's availability, limits and price in primary sources. Register the relevant quote with `sources add`
and record the option as a proposal candidate. A service outside the built-in catalog can be investigated this
way. Accepting a `supports` judgment on a must requirement still requires a current catalog-linked fact for each
required capability. [Cloudflare Changelog](https://developers.cloudflare.com/changelog/),
[Cloudflare Blog](https://blog.cloudflare.com/), [Wrangler release notes](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/CHANGELOG.md).

For example, a requirement for repositories that standard Git clients can clone brings up Artifacts without naming
the product. Its capability covers clone, fetch, pull and push. Its availability has a separate GA source. If either
fact goes stale, the comparison stops crediting that capability.

The rules it runs, and the facts behind each, are listed in [docs/rules.md](https://github.com/ojungo69/flareplan/blob/main/docs/rules.md).

It is not a deploy tool, a style linter or a replacement for the documentation. It never deploys, never changes an
account, and never runs the project's code or configuration.

**Measured effect.** On six held-out review tasks, adding FlarePlan to a strong agent did not change its one-off
answers: 6 ties, n = 6 (`docs/eval/bc-comparison.md`). That comparison scored single-session answers. It did not
measure what FlarePlan mainly adds: records that outlive the session, re-verification after changes, tested proofs
and honest account coverage.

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

These gaps are open. Each is tracked in an issue and not yet fixed, so do not read a `complete` run as more than it
says.

- The scanner examines relative imports one file at a time. Passing the whole Worker env to an untyped helper
  in another file can still hide which bindings it reads (#20).
- `attest` reads only the Wrangler config that `flareplan.yaml` names, not one a Vitest workers pool may name in its
  own config, and its token does not cover files the registered test imports (#25).
- A conditional UPDATE stays mitigated when an UPDATE trigger on its table may reset the checked column (#27).
- Output redaction misses some secrets that a tab or a line break splits into two parts (#28).
- A crafted spelling of a home-directory path may still reach output, for example inside a code key (#16).

## Install

You need Node.js 22.18 or later and, for account checks, the `cf` CLI signed in by you. CI tests Node 22, 24 and 26
on Linux; FlarePlan is developed on macOS, and Windows is not tested.

```sh
npm install -g flareplan
flareplan --version
```

With Bun, `bun add -g flareplan` installs it from the same npm package, and `bunx flareplan --version` runs it without
installing. `bunx` uses Node when Node is installed; `bunx --bun flareplan` runs FlarePlan on Bun's runtime, where CI
installs the package and runs `init` and `check` (`scripts/bun-smoke.sh`). The plugin steps below use npm's global
folder.

### With Claude Code

The npm package carries the Claude Code plugin. Add it from the installed package:

```sh
claude plugin marketplace add "$(npm root -g)/flareplan"
claude plugin install flareplan@flareplan
```

This loads the `flareplan` skill, which tells the agent when and how to use FlarePlan, and two optional hooks. The
hooks do nothing until you run `flareplan trust` in a repository, yourself, in a terminal (`plugin/README.md`). After
`npm update -g flareplan`, run `claude plugin marketplace update flareplan` and
`claude plugin update flareplan@flareplan`.

### With Codex, Claude Code, Grok Build or Antigravity

For live service selection, register `flareplan-mcp --allow-network` as a stdio MCP server. Omit
`--allow-network` for an offline snapshot. Add `--repo` with an explicit directory to enable project tools. The project workflow can draft, save and review a proposal entirely through MCP. The guide includes
the commands for all four clients and what was tested. [MCP client setup](docs/mcp-clients.md)

### From source

```sh
git clone https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
node src/cli.ts --version
claude --plugin-dir ./plugin    # the Claude Code plugin, run from this checkout
```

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
(`why.params.level`), the Wrangler config file, the registered test and its runner command. The token and what
`attest` finds cover the Wrangler config `flareplan.yaml` names and the registered test file only: the test runner
must use that same config, and files the test imports are not covered (issue #25 tracks both). A line shows the target
the run uses (the preview resource, when the config gives one). An error with `got: not_shown_in_full` marks an entry
whose line does not show it in full (a key FlarePlan does not know, every `other` binding, a target left out, a target
FlarePlan does not read, which the line shows as `not read` (one not stated literally or one that holds a home path),
and a line whose parts spell a home path once joined, which `untrusted[]` leaves out): read it in the config. An agent
runs that argv as it is, and only with the user's explicit OK. Any edit to the config after that OK, another test or
runner command for the obligation, or a change to its level, makes the token stop matching (`got: token_changed`), and
`attest` asks again, or, when `attest` no longer finds anything the run reaches that needs the OK, its Action runs the
test without `--allow-remote`. The runner reads the config only after it starts: an edit during the run is found after
the run, when the run may already have read or written what the edited config names, and that run is not recorded. A
person may type the binding names and the `OBL-…` instead, but names allow whatever the config names at run time and
never ask again after a config edit; only the token tracks changes.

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
Here is `check --json` on the booking example ([fixtures/workers/booking-kv](https://github.com/ojungo69/flareplan/tree/main/fixtures/workers/booking-kv)) after the first block of commands (without the optional `inspect`),
shortened to one of its six results and one of its four Actions:

```json
{
  "flareplan": "0.3.0",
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
| Mutation of the honesty rules | 20 of 20 mutants caught | `docs/eval/mutation.md` |
| False positives on 12 official Cloudflare templates | fail 0 of 50, critical 0 of 50 | `docs/eval/clean-corpus.md` |
| A real temporary D1 database (level 2) | 1 winner among 20 concurrent claims; the control let all 20 win; a strong tested pass | `docs/eval/d1-level2.md` |
| A real project and account, read-only | 2 of 3 expected findings; the account comparison correctly left unknown | `docs/eval/dogfood-sync-hub.md` |
| Held-out B/C comparison | 6 of 6 ties, n = 6 | `docs/eval/bc-comparison.md`, protocol `docs/eval/bc-protocol.md` |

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
