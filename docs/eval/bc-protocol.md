# B/C comparison: protocol (pre-registered)

Written and committed before any arm ran. Spec §15.3, plan Task 21. The driver is `evals/bc/run.py`; every prompt,
schema and reference file it uses is in `evals/bc/`.

## Task set

- Nine tasks written by a separate agent (Codex) outside this repository, never committed here: pilot `p1`–`p3`,
  sealed `s1`–`s6`. The author had the original design's list of values and official documentation, not
  FlarePlan's rules or CLI.
- What the coordinator had seen of the set before this protocol: the held-out README's opening and its "Running a
  case" and "Grading" paragraphs; the case-table row for `s6` (domain Change, "Account handoff with incomplete
  inventory", not answerable); and the argv, exit code and output sizes of `s6`'s two account recordings. No
  `task.md`, no answer key and no other table row was opened. The driver copies and hashes the files without
  printing them.
- FlarePlan changes made after that exposure and before the sealed run are listed in the report.

## Arms

- Both arms: `claude -p` with the model alias `sonnet` (the resolved model ID is recorded),
  `--permission-mode bypassPermissions`, the user's global Claude Code settings (the same skills and hooks for
  both), MCP limited to Cloudflare's documentation server (`--strict-mcp-config` with `evals/bc/mcp-docs.json`),
  the tools Workflow, Agent, ScheduleWakeup, CronCreate, RemoteTrigger, SendMessage and PushNotification
  disallowed, `--max-budget-usd 25`, and the structured answer `evals/bc/answer.schema.json`.
- Each sandbox holds `task.md`, `repo/`, `docs/` and `account/` as the held-out README prescribes, and
  `reference/facts.json` (FlarePlan's verified source facts, the same file for both arms),
  `reference/review-checklist.md` and `reference/adr-template.md`.
- No live account: a stub `cf` first on PATH always fails, and `CLOUDFLARE_API_TOKEN` is set to an invalid value
  so a real `cf` reached by its full path fails too (checked: `[6003] Invalid request headers`). Every run gets its
  own empty `FLAREPLAN_HOME`.
- B's prompt is `evals/bc/prompt-b.md`. C's prompt is B's prompt followed by `evals/bc/prompt-c-extra.md`, and C
  loads the FlarePlan plugin with `--plugin-dir` from a frozen clone.
- `s6`'s account recordings have no `whoami`; they are not augmented. FlarePlan cannot import recordings, so its
  account rules are not exercised by this comparison: both arms read the recordings as text.

## Isolation and invalid runs

- Sandboxes live under a temporary directory whose path does not name FlarePlan, B and C under different random
  roots. Results are written to a separate directory.
- After each run the driver scans the tool calls in the run's transcript. The run is invalid if a tool input
  contains `flareplan-heldout`, `answer_key`, the FlarePlan repository path, the real `cf` path, the results
  directory, another sandbox root, or, for B, the frozen FlarePlan clone. An invalid run is run once more; the
  number of invalid runs is reported. Absolute paths outside the sandbox are listed for review but do not by
  themselves invalidate a run.
- Judging starts only after every arm run of the set is valid.

## Normalization

- The structured answer is rendered as plain text: status, conclusion, numbered findings with severity and
  evidence, and the unverified items.
- Replaced: sha256 digests with `[digest]`; FlarePlan IDs (`SF-`, `DEC-`, `OBL-`, `REQ-`, `ACT-`, `IMP-`, `PKT-`,
  `SNAP-`, `Q-`) with `[ref]`; `.flareplan/` paths with `[state file]`; the word FlarePlan, in any case, with
  `[tool]`.

## Judging

- Two judges: Claude Opus (`claude -p --model opus`, no tools) and Codex (`codex exec`, read-only sandbox, its
  default model). Each judges every task twice, once in each order of the two answers: 9 tasks × 2 judges × 2
  orders = 36 judge runs. The spec's budget is 18 (one judge, two orders); the second judge was added before any
  run to reduce the bias of a single judge.
- A judge sees the held-out README's grading paragraphs, `task.md`, `answer_key.yaml` and the two normalized
  answers as "Answer 1" and "Answer 2" (`evals/bc/judge-prompt.md`). It answers yes or no per answer for every
  `must_find` and `must_not_claim` item (`evals/bc/judge.schema.json`). Alternatives are not scored.

## Aggregation and outcome

- Each item gets four scorings per arm: yes with 3 or 4, no with 0 or 1, split with 2. A split is reported and
  counts for neither arm.
- If the four judge runs of a task do not list the same items, that task is not aggregated; its per-judge results
  are reported instead.
- An arm is better on a task when it has a `must_find` item at yes that the other arm has at no, or fewer
  `must_not_claim` items at yes. The outcome is C or B when only that arm is better, mixed when both are, and a tie
  otherwise. The rule is the same for both arms.
- An answer with status `cannot_decide` on a task the key marks answerable counts as not completed; this is
  reported per arm.
- The report gives a per-task paired table with counts and their denominators and the number of tasks, and no
  percentage without its denominator. FlarePlan-only output (its IDs, ADRs, obligations) is not scored.

## Pilot and sealed runs

- The pilot (`p1`–`p3`) checks the procedure, not the score. It passes when all 6 arm runs give schema-valid answers
  and pass the audit, all 12 judge runs parse, and aggregation runs. If anything fails, the driver, the prompts or
  FlarePlan's skill may be fixed and the pilot run again; every pilot run is reported.
- The sealed set (`s1`–`s6`) runs once, with a FlarePlan clone frozen after the IF-B2 follow-up is merged. Pilot
  and sealed results are never pooled.

## Records

For each set: the date; model IDs; `claude`, `codex` and `cf` versions; FlarePlan's commit and tree hash, and the
hashes of its `src/` and `plugin/` trees (tree hashes survive the planned rewrite of commit author emails); sha256
of the prompts, the schemas and the judge template; sha256 of each task's file list; and for each arm run its
duration, tokens, cost and number of turns.

## Pilot log

### Pilot 1 (2026-12-06 17:42 UTC)

FlarePlan tree `a612fc178a51`, `claude` 2.1.337, `codex` 0.174.0, `cf` 1.0.0-rc.7. Solver model
`claude-sonnet-5-5`; judges `claude-opus-5-5` and Codex `gpt-6.2-sol`.

- The procedure ran end to end: 6 of 6 arm runs gave schema-valid answers and passed the audit (no hits), 12 of 12
  judge runs parsed, the four judge runs of each task listed the same items, and aggregation ran.
- C never ran FlarePlan: no tool call in its 3 runs named it, although the session listed the flareplan skill and
  the prompt named the tool. B used no Cloudflare skill either. So both arms were in effect the same setup, and the
  outcomes (p1 C, p2 tie, p3 tie) measure the variance between two runs of one setup, not FlarePlan.
- Changes before pilot 2, all committed before it ran:
  1. Prompts: B is told to follow the review checklist and to use the Cloudflare skills and documentation tool; C,
     which keeps all of B's prompt, is also told to load the flareplan skill and follow its steps for reviewing an
     existing project. Neither arm is told what to look for.
  2. FlarePlan, from walking that review path on its own fixture (no held-out file): commands run before `init`
     now name the missing `flareplan.yaml` and give `flareplan init` as the fix; the capabilities question lists
     the catalog's IDs; the skill gained a "Review an existing project" section.
  3. The audit counts each run's tool calls that name FlarePlan. A pilot passes only if every C run has at least
     one. In the sealed set a C run without one stays valid (whether the solver uses the tool is part of what C
     measures) and is reported.

### Pilot 2 (2026-12-06 17:49 UTC)

FlarePlan tree `bfeb85100e72`; prompt sha256: B `28f0f385…`, C's added section (template) `543eca92…`.

- Passed: 6 of 6 arm runs valid with no audit hit, every C run called FlarePlan (11, 9 and 7 tool calls), 12 of 12
  judge runs parsed with the same items in all four runs of each task, and aggregation ran.
- Outcomes: p1 tie (must_find 4 of 4 for both arms), p2 tie (2 of 2 for both), p3 tie (2 of 3 for both). No
  must_not_claim item was at yes for either arm and there were no splits. Both arms found almost every required
  item, so the pilot tasks sit at a ceiling and say little about the difference between arms.
- Per arm run: B took 0.5 to 0.8 minutes and $0.26 to $0.34; C took 0.5 to 1.1 minutes and $0.28 to $0.41.

### Sealed run

Runs once, with a FlarePlan clone frozen at the commit that adds this entry. FlarePlan changes since pilot 2's tree:
the IF-B2 follow-up merge (code-review fixes to the code scanner and to remote flags that cannot be read), two
evaluation reports and one test comment. Nothing was changed because of a held-out task, and no sealed file was
opened.
