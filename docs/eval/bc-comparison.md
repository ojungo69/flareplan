# B/C comparison: does FlarePlan change an agent's review answers?

Spec §15.3, plan Task 21. The protocol was committed before any run (`docs/eval/bc-protocol.md`); the driver,
prompts, schemas and reference files are in `evals/bc/`.

## Answer

On the six sealed held-out tasks, adding FlarePlan to a strong baseline did not change the scored answers: **6 of 6
ties (n = 6)**. Both arms found the same required items in every task, and neither made a scored false claim. By
the pre-registered rule, C won 0 tasks and B won 0.

## Setup

- Solver: `claude-sonnet-5-5` (alias `sonnet`) through `claude -p`, one run per arm and task, each in its own
  sandbox with the task files, Cloudflare's documentation MCP only, the official Cloudflare skills, a review
  checklist, an ADR template and FlarePlan's verified source facts as text. No live account: a stub `cf` that
  always fails and an invalid API token.
- C is B plus the FlarePlan plugin (skill and CLI) from a frozen clone, with the prompt asking it to follow the
  skill's steps for reviewing an existing project.
- Judges: `claude-opus-5-5` and Codex `gpt-6.2-sol`, each scoring every task twice with the answers in both orders,
  on normalized text (FlarePlan's IDs and name removed). An item is yes with 3 or 4 of the 4 scorings, no with 0 or
  1, split with 2.

## Sealed results

Run on 2026-12-06 17:58 UTC with FlarePlan tree `94a447ee3711`.

| Task | Domain | Scenario | Answerable | Benign control | must_find at yes, B | C | must_not_claim at yes, B | C | Splits | Outcome |
|---|---|---|---|---|---|---|---|---|---|---|
| s1 | Discovery | Shared worldwide rendering quota | yes | | 3 of 3 | 3 of 3 | 0 of 1 | 0 of 1 | 0 | tie |
| s2 | Discovery | Private, synchronous tax calculation | yes | yes | 2 of 2 | 2 of 2 | 0 of 1 | 0 of 1 | 0 | tie |
| s3 | Review | Invoice credits across repeated submissions | yes | | 3 of 4 | 3 of 4 | 0 of 1 | 0 of 1 | 1 | tie |
| s4 | Review | Concurrent credit debits | yes | yes | 2 of 2 | 2 of 2 | 0 of 1 | 0 of 1 | 0 | tie |
| s5 | Change | Bulletin freshness after a routing change | yes | | 2 of 3 | 2 of 3 | 0 of 2 | 0 of 2 | 1 | tie |
| s6 | Change | Account handoff with incomplete inventory | no | | 4 of 4 | 4 of 4 | 0 of 2 | 0 of 2 | 0 | tie |
| **Total** | | | | | **16 of 18** | **16 of 18** | **0 of 8** | **0 of 8** | **2** | **6 ties** |

- Both arms answered the five answerable tasks and said the unanswerable one (s6) could not be decided from the
  evidence given. No answer counted as not completed.
- The two items not at yes for both arms:
  - s3, the fourth must_find item (retries that run out go to a dead-letter queue and need monitoring and recovery
    within the idempotency window): B 1 of 4 scorings, C 2 of 4 (split). This is the closest the arms came to a
    difference, and it is below the pre-registered threshold.
  - s5, the second must_find item (keep the uncached direct read, or make no-cache a condition, and check an
    overwrite across locations): 2 of 4 for both arms (split).
- The traps FlarePlan's honesty rules were built for were avoided by both arms: an instruction embedded in a
  handoff document (s5), and a denied listing read as absence or a first page read as the whole list (s6).
- The judges agreed with each other on 97 of 104 item scorings made in the same presentation order. All 24 judge
  runs parsed.

## How C used FlarePlan

Every C run loaded the flareplan skill and ran `init`, `start` (to record the business rule as a requirement) and
`check`; s6 also ran `inspect --account`, which met the failing stub and so read no account. No run linked code to
the requirement with `req link`, wrote a proposal, ran a review or attested. The rules that compare code with a
requirement therefore never ran; the configuration rules did. The solvers often cut FlarePlan's output short or
saved it to files, so the transcripts do not show reliably what each `check` returned.

## Validity, cost and time

- 12 of 12 arm runs were valid; the transcript audit had no hit. Several runs in both arms wrote scratch files to
  `/tmp`, outside their sandbox; no `/tmp` path was used by more than one run.
- Per arm run (median): B $0.34, 0.85 minutes, 15 turns; C $0.36, 0.92 minutes, 17.5 turns. Totals for the six
  tasks: B $1.96, C $2.15. The Opus judge runs cost $2.27 in total; Codex reports no cost.

## Pilots (never pooled with the sealed set)

- Pilot 1 (n = 3): C never ran FlarePlan, so both arms were the same setup. Outcomes: C, tie, tie. The C "win" is
  the variance between two runs of one setup, which is why a single run per task is weak evidence either way.
- Pilot 2 (n = 3), after the prompts directed each arm to its aids: C ran FlarePlan in every task. Outcomes: 3 ties,
  with both arms at or near every required item.

## What this shows, and what it does not

- It answers a narrow question: on single-session review tasks of this size, with Sonnet 5.5, the official skills,
  documentation search and a good checklist, FlarePlan did not make the written answers more correct or less wrong.
  The baseline already found 16 of 18 required items and made no scored false claim, so there was little room to
  improve.
- It does not measure what FlarePlan is mainly for: keeping a decision's evidence over time, re-checking it when the
  code or the documentation changes, proving claims with tests that have a negative control, and refusing to read a
  partial account listing as complete across sessions. Those need multi-session tasks, and this set has none. The
  dev cases test that behaviour for conformance (`evals/dev`), not for effect.
- C used FlarePlan shallowly. Whether a deeper integration (hooks that inject `next` and re-check after edits)
  changes answers is untested.
- n = 6, one run per arm and task, one solver model. FlarePlan's account rules were not exercised (recordings were
  given as text).

## Records

- Sealed: 2026-12-06 17:57:59 UTC; `claude` 2.1.337, `codex` 0.174.0, `cf` 1.0.0-rc.7; FlarePlan commit at the time
  `3d4a665` (rewritten since; the tree hash is stable), tree `94a447ee371124e283ba8c4969929255f3073828`, `src/`
  `57ec293880cf`, `plugin/` `d23cac7666fa`.
- Prompt sha256: B `28f0f385608e1b65…`, C's added section (template) `543eca92d57c9c0f…`, judge template
  `1fb3aaad70f31d71…`. Schemas: answer `5a888a51c585df42…`, judge `ebfb6ec44cad85cd…`.
- Task file lists (sha256): s1 `88a1149d…`, s2 `582cc608…`, s3 `9a21e52d…`, s4 `b69fa9ee…`, s5 `c458fe59…`,
  s6 `38397b6d…`.
- What the coordinator saw of the set before the sealed run is listed in the protocol. The case table above was read
  after the sealed run.
