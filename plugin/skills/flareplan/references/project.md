# Project reviews and recorded decisions

Use these operations only on the intended project with an authorized local installation.
Keep the permission and evidence rules in the main skill in effect throughout.

## Review an existing project

Pass `--repo <dir>` when the Worker is not in the current directory.

1. `flareplan init --json`, once. It creates `.flareplan/` and is safe to run again.
2. Record each business rule the review is about as a requirement: `flareplan start "<the rule, in the user's
   words>" --json`. Answer its questions from what the user or the task already said, with `req answer`. Leave the
   rest open, and report them as unverified. Then link the code the rule is about with `req link` (step 2 below):
   while a requirement has no linked code, its `link_code` Action lists the candidate code keys in `options`.
   The rules that compare code with a requirement run only once the requirement exists.
3. `flareplan check --json`. Report each `fail` and each `unknown` with its reason. A rule that returns nothing for
   a requirement is not the same as a `pass`. The template `config_not_chosen` means FlarePlan found no Wrangler
   config, or several (a generated one under `dist/`, say): ask the person which one to read, and put it in
   `.flareplan/flareplan.yaml` as `config: <file>`; the Action's `options` list the files found.
   `config_unreadable` means the file `config:` names could not be read. The template `var_may_be_secret` means a
   plain var looks like a secret: ask the person. If it is one, it moves to a secret (`wrangler secret put`) and out
   of `vars`. If the person says it is not, and only then, list it in `.flareplan/flareplan.yaml` as
   `plain_vars: [<environment>.<NAME>]`, exactly as the result's `subject` gives it (the Action's `params` name the var
   only by position), when the Action's `options` include `not-a-secret`; without it, no entry can name that var, and
   only moving it to a secret settles it. The Queues questions
   (`consumer_without_dlq`, `dlq_without_consumer`, `dlq_producers_unresolved`) work the same way: when the person
   accepts losing failed messages, says the dead letter queue is read elsewhere, or confirms only failed messages
   reach it, record that under `queue_answers` as `<environment>.<queue name>: accept-loss | consumed-elsewhere |
   confirm-dlq-only`. The result's `untrusted[]` gives the environment (`.env`; `default` is the top level) and the
   queue (`.queue`, or `.dead_letter_queue` for `dlq_without_consumer`). An answer covers that environment only.
   Offer only the answers in the Action's `options`: where flareplan.yaml cannot hold one, or `untrusted[]` does not
   show a name as it is (a line break, a hidden character, a cut), they are left out.
   While a requirement says no message may be lost, `accept-loss` settles nothing: tell the person about the conflict.
4. When the question is about the account, run `flareplan inspect --account --json` (see Account checks).
5. When the review leads to a design decision, continue with the flow below from step 3.

## The flow

1. Start from the business requirement, in the user's words, without naming a product:
   `flareplan start "<requirement>" --json`. It drafts `inputs/requirements/<key>.yaml` under the state root
   (`.flareplan/` by default, or the `--state-dir` you pass), guesses capabilities (marked as guesses) and returns
   questions as Actions. Ask the user each `ask_user` question, then record the answer:
   `flareplan req answer REQ-<key> Q-<id> --value <v> --json`.
2. Link the code the requirement is about: `flareplan req link REQ-<key> --code '<code key>' --json`. Take the key
   from the Action's `options` and pass it as one single-quoted argument: a key the scan found never holds a quote
   or a backtick. Code keys look like `kv.read-then-write:src/booking.ts#claimSlot`. The `link_code`
   Action that `start`, `req` and `next` return lists the candidate keys in its `options` (the code of the products
   the requirement's capabilities point to, including products that document a gap for them such as KV for
   single-winner, else all code facts but `env.use`; `params.more` counts the keys cut off). The keys the rules
   compare with this requirement come first, regardless of product (`kv.read-then-write` and `d1.check-then-act` for a requirement with
   `single-winner` or `atomic-conditional-write`; `kv.flag-read` for one with a `max_propagation_seconds` limit;
   `params.judged` counts them). The other keys of these three kinds come next, even when the requirement has
   no capabilities yet. Each pattern takes the place of raw keys such as `kv.op` at the same location. Link the
   pattern when it describes the code the requirement is about. A rule may show a narrower list in `check`.
   `params.scan: "partial"` or the template `requirement_unlinked_partial_scan` or
   `requirement_unlinked_scan_failed` means the scan did not examine everything: look with
   `flareplan inspect --json`, do not conclude that no code exists. Even `params.scan: "complete"` and the plain
   "no candidate" template only mean that no file the scanner followed was left unexamined: imports of packages
   (including workspace packages) are not followed, so code that lives only in a package is not listed.
   `requirement_link_stale` means a complete scan did not find one or more linked keys. The one-based
   `params.missing_link_positions` identify those entries in `links.code`. Use `inspect` to find
   replacements, link them where applicable, and remove obsolete entries from `links.code` in the requirement YAML.
   `requirement_link_unverified` means the scan did not examine everything. Fix what `inspect` reports, then verify
   every linked key. If `check` returns `requirement_link_needs_repair`, inspect the file of the
   old link. Link the current KV pattern if it decides the winner. If the old link is obsolete, remove it from
   `links.code` in the requirement YAML. `flareplan inspect --json` lists every key in the snapshot.
3. Compare the candidates, including keeping the current setup, with `flareplan discover REQ-<key> --updates --json`.
   Read the capabilities, conditions and fact IDs alongside `selection_scope`. Check `listed_products` for
   options that match the requirement text, including products without a reviewed capability association.
   `--query <words>` focuses the listing search and `--grep <term>` filters recent publications. For a
   promising new service, use the comparison and evidence steps under **Research a service choice**.
4. Scaffold a proposal: `flareplan proposal new REQ-<key> --key <decision-key> --json`, then fill every TODO.
   Every claim cites evidence: a fact ID (`flareplan facts search <words> --json`), a code key, or an
   observation. To cite a page that is not a fact yet, register it: it fetches the page and checks the quote.
   `flareplan sources add <url> --key <topic> --quote "<exact sentence>" --claim "<what it shows>" --json`.
   If the quote is not found, it returns the nearest sentences; retry with one of them. Never paraphrase a quote.
5. Record and check it: `flareplan review .flareplan/inputs/proposals/<decision-key>.json --json`. Use the path
   `proposal new` printed and, if you gave `proposal new` a `--state-dir`, give `review` the same one. It writes the
   decision, runs the rules and writes an ADR under the state root's `adr/`.
6. Semantic review: `flareplan review --packet DEC-<id> --json` gives one packet per candidate (only the
   quotes and code its claims cite) and a response schema. Judge each requirement against the packet, write the
   judgments file, then `flareplan review --judgments <file> --json`. A `supports` on a `must` requirement
   counts only if each required capability has a cited fact linked to the candidate through the built-in
   catalog or an active, reviewed project association.
7. Prove the risky parts. `flareplan next --for REQ-<key> --json` returns test templates (proof obligations).
   Write the test, then register it: add it to the selected candidate's `obligations` in the proposal with `key`
   (the template's `obligation_key`), `level` (2 for `propagation-measure`, which reaches the real service; 1 for the
   local kinds), `statement`, `test.runner` (a runner in `config.json`), `test.file` and `negative_control`
   (`{"env": {...}, "expect": "fail"}`: variables that make the code under test wrong, never credentials or runner
   settings; without it a pass never counts as tested); set
   `decision.existing` and `decision.expect_revision` to the decision's ID and revision; and run `review` again;
   that gives the `OBL-<id>`. The new revision has no semantic review yet, so do step 6 again for it. Then
   `flareplan attest OBL-<id> --json`. A pass counts only when the test also fails against
   the negative control. Vitest must write its built-in JSON report to the destination requested by `attest`.
   Run attest only with a runner and tests you trust. The test process can write to the report destination.
   A test that can reach real resources through what attest finds (a remote binding, one that may be remote, an unknown
   key, or a level-2 or level-3 obligation) is refused with `E_REMOTE_BINDING` and an `attest_remote_binding` or
   `attest_remote_unknown` Action; a level-1 test that reaches a real resource without a binding (through `fetch`,
   say) is not found, so check such a test yourself. Then: ask the person, showing them `untrusted[]` (the bindings
   and keys the test can reach), the obligation's level when `why.params.level` is set, and the Action's `do.argv`.
   For an error with `got: not_shown_in_full` (an unknown key, every `other` binding, a target left out, a target
   FlarePlan does not read, which the line shows as `not read` (one not stated literally or one that holds a home
   path), a line whose parts spell a home path once joined, which `untrusted[]` leaves out), tell them that line is
   not shown in full and they must read that entry in the config. Only with their explicit OK, run that argv as it
   is: its `--allow-remote` token covers what they saw, the Wrangler config, the registered test and its runner
   command. It also covers the selected Vitest or Vite config and statically resolved local test imports.
   The Workers pool must name the same Wrangler config as FlarePlan. If the config or imports are unresolved,
   correct the inputs and retry. A token cannot override that check. After any change to these it no
   longer matches (`got: token_changed`): ask again, or, when the new Action has no `--allow-remote` (attest no
   longer finds anything the run reaches that needs the OK), run it. An edit to the config during the run is found
   after it, when the run may already have read or written what the edited config names, and that run is not
   recorded. A person may type binding names, full unknown key paths and the `OBL-…` instead, but names allow whatever the config names
   at run time and never ask again after a config edit; only the token tracks changes.
   For a numeric propagation requirement, register the `propagation-measure` template with a Vitest runner.
   Keep the native numeric comparison and throw at the end of its single test. The test can await a polling helper
   declared in the same file to obtain measured `seconds`. For older matcher-based runs, update the test, register
   it again through `review`, and repeat `attest` and human review. A passing Node run leaves this bound unverified.
   Never weaken a test or its control to get a pass.
8. After any code edit: `flareplan check --json` re-runs only what changed. Implementing a decision removes code that
   the candidates it rejected cited: that is expected, and `evidence.integrity` lists it without failing. A linked key
   the code no longer has comes back as two Actions: `requirement_link_gone`, whose `options` list the gone keys (25 at
   a time; `params.more` counts the rest), and `requirement_link_stale`, whose `options` are candidates to replace
   them. Remove each gone key with
   `flareplan req unlink REQ-<key> --code '<code key>' --json`, taking the key from the `requirement_link_gone`
   options, then link the code that replaced it if the requirement applies to it. A key written by hand in the
   requirement file may hold a single quote: write each one as `'\''` inside the quotes. Never delete evidence from a
   recorded decision's proposal to make a check pass. After changes to Cloudflare sources, run
   `flareplan changes --refresh-sources --updates --json` or use
   `flareplan_changes({"refresh_sources":true,"updates":true})` with a network-enabled project server.
   Read `source_refresh` and the publication coverage separately. Review `decision_updates` for relevant
   changes to the selected products, deferred or rejected options and other ways to meet a recorded need.
   Use its own per-source `next_offset` to look beyond the first five matches. Check `timing` against
   the actual decision and effective dates. Only a recorded impact can be triaged. Compare the current evidence with
   `previous_reason` and the original requirement before you triage an impact with
   `flareplan change triage IMP-<id> --verdict <still-valid|needs-redecision|dismissed> --json`.
9. When unsure what to do next: `flareplan next --json`.

## Account checks

`flareplan inspect --account --json` lists resources read-only through the `cf` CLI. A listing that was denied
(403) or cut off part-way is reported as not complete, and the finding stays `unknown` with the permission it
needs. Never report such a resource as missing. FlarePlan never runs an auth command: if `cf` is not signed in,
ask the user to sign in.

## Optional Claude Code hooks

Only a local copy prepared with `--claude-hooks` registers these hooks. In a repository a person trusted with
`flareplan trust`, the hooks provide two kinds of context.

- At session start, lines beginning `FlarePlan next:`: the open items as IDs and template names (see
  `flareplan next --brief`). Run `flareplan next --json` for each item's command.
- After an Edit or Write, `FlarePlan: the file just edited is a recorded input of DEC-…`. Run
  `flareplan check --json` before you finish, and report what it finds.

Silence from the hooks proves nothing. They say nothing in an untrusted repository, after `flareplan.yaml` changed,
on any error, after an edit made through Bash, or when they run out of time. Run `flareplan check --json` after
code edits whether or not a notice appeared.
