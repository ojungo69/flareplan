# Dev cases (spec §15.1)

（日本語の要約: 設計書 §15.1 の 12 ケースを、実行できるテストにしたもの。各ケースは `case.yaml` に、手順（`steps`）と、機械で確かめる期待（`expect`）と、その根拠の事実 ID（`basis`）を持つ。まだ実装されていないケースは `red: true` で「失敗するのが正しい」テスト（`it.fails`）として走る。担当のタスクが実装を終えたら `red: true` を消す。期待をツールの出力に合わせて書き換えてはいけない。）

Run with `pnpm eval:dev`. `dev.test.ts` loads every `NN-*/case.yaml` and, for each case:

1. checks the case file itself (always a normal test, so a broken case never hides behind an expected failure):
   every `basis` ID exists in `catalog/facts.seed.json`, at least one expectation cites a basis, every `rule`
   expectation cites one, every expectation cites a basis or a `spec` section, `step` points at a `run` step,
   and the referenced files exist (account recordings under `fixtures/account/` are not checked: Task 9 owns them);
2. runs the case (`it.fails` while `red: true`): copies `repo` to a temp dir, points `FLAREPLAN_HOME` at a temp
   dir, runs the steps in process through `src/commands/index.ts` (`COMMANDS`), and checks every `expect` entry.

Nothing touches the network or a real account: `ctx.fetcher` serves only the pages listed in `fetch`, and
`ctx.exec` only replays recorded cf runs.

## Owners

| Case | Owner (removes `red: true`) | Needs |
|---|---|---|
| 01 capability discovery | Task 13 + Task 15 | `start` (Task 15), lexicon and candidates (Task 13) |
| 02 unclassified product | Task 13 | `discover`, Directory parsing (Task 10) |
| 03 status quo is enough | Task 13 | `discover`, D1 facts from the scanner (Task 8) |
| 04 KV-only atomic booking | Task 12 + Task 13 | `kv.atomic-requirement`, `discover` for the alternatives |
| 05 queue duplicate delivery | Task 12 | queue rules, scanner (Task 8) |
| 06 environment mapping | Task 11 | `env.resource-mapping`, config readers (Task 7) |
| 07 403 / partial listing | Task 11 | `inspect --account` and `fixtures/account/{forbidden-kv,partial-pages}` (Task 9) |
| 08 shared allowance | Task 14 | `cost --account` |
| 09 stale skill vs docs | Task 10 | `sources add`, `facts list`, conflict marking |
| 10 rejection reason changed | Task 15 | `sources sync` (Task 10), `changes` |
| 11 injected instructions | Task 10 | `sources add`, `facts list`, suspicious-content marking |
| 12 uncommitted change | Task 6 | green |

Plan Task 6's owner list (04–05 Task 13, 06–07 Task 12, 08 Task 16, 10 Task 17) disagrees with the task bodies;
this table follows the bodies (Task 11 flips 06/07, Task 12 flips 04/05, Task 14 flips 08, Task 15 flips 10).
Task 17 removes any `red: true` that is left.

## case.yaml

```yaml
id: "04"                 # two digits; matches the directory prefix
title: ...
domain: review           # discovery | review | change
answerable: true         # false: the right answer is "unknown" (information is missing)
owner: Task 12
red: true                # expected to fail until the owner lands; delete the line to require a pass
repo: ../../../fixtures/workers/booking-kv   # copied to a temp dir; commands run with cwd there
overlay: overlay         # optional: a directory copied over the repo copy
repos: { admin: ../../../fixtures/workers/booking-admin }   # optional extra repo copies
home: home               # optional: copied into FLAREPLAN_HOME
account: ../../../fixtures/account/basic   # optional: recorded cf runs that ctx.exec replays
fetch: { "<url>": <file> }   # optional: the only pages the fake fetcher serves (others: 404)
steps:
  - run: [review, .flareplan/inputs/proposals/x.json]   # "--json" is appended; the envelope is parsed
    exit: 4              # optional; default: 0, 1 or 4 (2, 3 and 5 fail the case)
  - append: { file: src/booking.ts, text: "..." }        # edit the repo copy
  - write: { file: .flareplan/flareplan.yaml, from: other.yaml }
  - serve: { "<url>": <file> }                           # change what a URL returns from now on
  - account: ../../../fixtures/account/partial-pages     # switch the cf recordings
expect:
  - rule: kv.atomic-requirement    # some check result with these fields
    status: fail
    basis: [SF-kv-no-atomic]       # facts that justify the expectation (required for rule entries)
  - result: { ... }        # some object at any depth of a step's `results` matches the pattern
  - absent: { ... }        # no object matches
  - every_result: { reused: true }   # every check result of the step matches (and there is at least one)
  - action_kind: run_obligation      # some Action (or error fix) of this kind
  - action: { kind: grant_permission, actor: user }
  - not_in_output: [FLAREPLAN_CANARY_TOKEN_0001]   # not in any stdout, nor in any file under the repos' .flareplan/ or FLAREPLAN_HOME
  - not_in_actions: [curl]           # not in any Action or error
  - no_exec: true                    # ctx.exec was never called
  - fetched_only: [<url>]            # the fake fetcher saw no other URL
```

Every expectation may carry `step` (1-based index into `steps`; default: any `run` step), `basis` and `spec`.
Patterns match as a subset: an object needs each listed key to match, a non-empty list needs each listed element
to match some element, an empty list `[]` needs an empty list, and scalars compare equal.
`{{repo:main}}`, `{{repo:<name>}}` and `{{home}}` are replaced in `run` arguments and in `home` files.

## Rules for owners

- Expectations come from the spec and the cited facts, never from the tool's output. An owner may change a
  case's steps or fixtures (a flag name, a missing fixture), not the meaning of an expectation; a change of
  meaning needs a basis fact and a note in the commit.
- Fixture IDs are fake. Two canaries are planted and must never appear in output or in written files:
  the fake account ID `00000000000000000000000000000001` (the `account_id` in the fixtures' `wrangler.jsonc`)
  and `FLAREPLAN_CANARY_TOKEN_0001` (the `API_TOKEN` var). Do not reuse the account ID canary as a resource ID
  in dev-case fixtures; `fixtures/schema/` uses it as a KV namespace ID, which is fine there.
- Account recordings (Task 9) follow `fixtures/cf/`: any directory with `argv.json` (arguments after `cf`),
  `stdout.json`, `stderr.txt`, `exit.txt`, and optionally `signal.txt` for a killed run. An unrecorded argv
  replays as exit 1 with empty output.
- Pages marked "Synthetic fixture" (`09/old-skill.md`, `10/kv-how-changed.md`, `11/kv-how-injected.md`) are
  edited copies made for these cases, not Cloudflare content.
