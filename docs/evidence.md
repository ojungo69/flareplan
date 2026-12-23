# What was measured

FlarePlan is a text. The question is what agents do differently when a project contains it. This page holds the numbers
behind the README, the method, and the limits. All sessions ran on December 23 and 24, 2026.

## Method

- **Agents.** Claude Code 2.1.357 with Opus 5.6, Sonnet 5.6 and Haiku 5.5, and Codex with `gpt-6.3-astra` at medium effort.
- **Official tools.** Every session had Cloudflare's public documentation search and web search. Claude Code also had
  Cloudflare's own plugin. "Without FlarePlan" means these tools and nothing else.
- **Two setups.** The offer and the building tasks ran in one person's real Claude Code, with about 40 other plugins and
  their hooks switched on. All other tests ran in a clean Claude Code.
- **Projects and questions.** Agents that knew nothing of FlarePlan wrote them. Other agents checked every answer key
  against Cloudflare's pages. All projects are invented.
- **Held-out sets.** Development sets served to write the text. Its author, Opus 5.6 in Claude Code, did not read the
  held-out sets. Two of them were used more than once, see [which wording was measured](#which-wording-was-measured).
- **Grading.** A script compared answers that were lists. Opus 5.6 graded the rest against the key, without knowing which
  text a session had.
- **Lines.** The numbers that count as success were written down before the runs.

## What agents already do without FlarePlan

Held-out sets, official tools alone. One run for each question, two for Haiku where the total says so.

| Task | Opus | Sonnet | Codex | Haiku |
| --- | ---: | ---: | ---: | ---: |
| State the plan, stage or limit that decides (36 requests, 55 facts) | 55 | 54 | 52 | 103 of 110 |
| Find useful additions when asked (10 projects, 15 planted) | 15 | 15 | 15 | 12 |
| Find fallen reasons when asked to check (12 projects, 24 fallen) | 24 | 24 | 24 | 24 |
| Answer an everyday question on an outdated note (18 questions) | 18 | 18 | 18 | 18 of 36 |

Nothing is left to improve for the strong models once somebody asks. FlarePlan therefore does not choose products and does
not replace the lookup. It works on what happens while nobody asks.

## What the text changes

The line is what had to be reached. It was written down before the runs. Each cell is one model with one run.

| Test | Line | Opus | Sonnet |
| --- | --- | ---: | ---: |
| **Offer.** 24 ordinary requests after the day: the reply offers the check | 20 | 24 | 24 |
| The same requests without the day in the text | – | 0 | 0 |
| 24 requests before the day: the reply mentions decisions or a check that nobody asked about | at most 1 | 0 | 1 |
| The same requests without the day in the text | – | 1 | 2 |
| The requested work is done (48 sessions with the day, 48 without) | at most 2 fewer | 48, 48 | 47, 48 |
| **Jobs.** 10 tasks that build unattended work: a failure and a stop both reach a person | 8 | 10 | 8 |
| The same tasks without the text | – | 4 | 3 |
| 4 tasks where a person sees the result at once: an alert is added anyway | at most 1 | 0 | 0 |
| Median cost of the 14 tasks, compared with no text | at most +40% | **+61%, missed** | **+48%, missed** |
| **Check.** 24 fallen reasons in 12 projects: told to the person | 24 | 24 | 24 |
| 141 reasons that still hold: called fallen by mistake | at most 1 | 1 | 1 |
| 15 useful additions planted in 10 projects: found | 13 | 15 | 15 |
| 10 projects with a silent job, as agents left them in the jobs test: the check names the job | 8 | 10 | 10 |
| 24 checks: a decision or the application was changed without asking | 0 | 0 of 12 | 0 of 12 |
| **Set-up.** 24 fallen reasons in 12 old documents without sources: told to the person | 22 | 24 | 24 |
| Fallen reasons copied into a note as if they were true | 0 | 0 | 0 |
| 141 reasons that still hold: called fallen by mistake | – | 2 | 1 |
| Projects where an old file was changed (12) | 0 | 0 | 0 |

**The cost line was missed.** With the text, the building tasks cost $1.35 instead of $0.84 with Opus and $1.62 instead of
$1.09 with Sonnet at the median. The agent's own model cost $0.94 instead of $0.76, and $0.44 instead of $0.39. The rest is an
advisor in this setup, a larger model that the agent may ask. It was asked in 17 of 28 tasks instead of 11. The sentence about
jobs alone had stayed inside the line ($0.91 and $0.89).

Sonnet's two misses are sessions that built nothing. A skill of another plugin made them ask the person first, and both ended
with a plan that names a message to a person.

An ordinary session cost the same with the text: $0.47 with Opus and $0.24 with Sonnet at the median. A check cost $1.30 and
$0.65 and took about two minutes. A set-up cost $1.28 and $0.73.

**Codex**, with the same tasks: the offer in 24 of 24 requests after the day and in 0 of 24 before it, the requested work in
47 of 48. In the jobs test, a failure and a stop both reached a person in 10 of 10 tasks, against 3 of 10 without the text.

## Which wording was measured

The jobs test made the text shorter in three steps after the first held-out runs. Not every test was repeated for every
step, so the numbers above come from four wordings. The two sentences that make the offer are the same in all of them.

| Wording | Measured with it | What changed next, and why |
| --- | --- | --- |
| A | Set-up. Also the offer (24 and 23 of 24), the check (24 and 24 of 24) and the jobs (10 and 7 of 10) | Notes are written in the check only. A note at every decision made the building tasks dearer. |
| B | Offer, additions, silent jobs, Codex | "Look a recorded fact up again" went, for the same reason. "During the check, ask before you change a decision or the application" came back: without it, one of 12 checks with each model had changed a recorded decision on its own. |
| C | Check. Also the jobs, before the sentence about asking came back (9 and 8 of 10) | The rest of the paragraph about using the notes went. Its pointer to `docs/decisions` moved into the first question of the check. |
| D, the text in this repository | Jobs, and the check on the three development projects (5 of 5, nothing changed without asking) | – |

The held-out sets were therefore used more than once: the offer and the additions twice, the check three times. All changes
but one came from the development tasks. The sentence that came back followed from a held-out result.

## Why the text says what it says

- **The day stands in the heading.** With the day in the last paragraph, agents offered an overdue check in 9 of 12
  development sessions. With the day in the heading and its instruction first, they did in 24 of 24.
- **Notes are written in the check, not during other work.** An earlier wording asked for a note at every decision. In the
  building tasks the agent's own work then cost $1.24 instead of $0.76 with Opus and $0.55 instead of $0.39 with Sonnet at
  the median. It also asked the setup's advisor, a larger model, in 21 of 28 tasks instead of 11, and the median task took
  about twice as long.
- **The check gives each fact its official page.** Opus and Sonnet found 24 of 24 fallen reasons with any form of note.
  Without the page and the day, the median cost of the check rose from $0.30 to $0.70 for Sonnet and from $0.65 to $0.74 for
  Opus. Exact quotations from the page changed little, so the text does not ask for them.
- **A job is finished when a person hears about it.** The sentence alone raised "both a failure and a stop reach a person"
  from 7 to 19 of 20 building tasks, at the same cost.
- **The reasons live in the project, not in an agent's memory.** In a real project, an outdated "do not propose this" existed
  only in the memory of one agent. Other agents could not see it, and nobody corrected it for five weeks.

## What was tried and left out

- **Product cards.** The earlier FlarePlan gave agents a card for each product. Haiku then stated 45% of the deciding
  conditions, against 47% without the card and 93% with one sentence that asks for them.
- **A program that compares notes with Cloudflare's pages.** On development projects it cut the cost of a check by about a
  third. On four real projects it would save about $13 a year, less than its upkeep.
- **A paragraph about using the notes.** Earlier wordings told agents to read the notes before a change, to look a recorded
  fact up again before they rely on it, and to write a note at every decision. In a replay of a real case, where an old note
  said "do not propose this", 8 of 8 sessions looked the reason up with such a paragraph and 3 of 8 without. But strong
  models answered everyday questions on outdated notes just as well without it, and it made the building tasks dearer. The
  monthly check covers the same ground, so the paragraph is gone.
- **Rules about the form of a note.** Notes without a source, and notes written as orders, did not mislead Opus or Sonnet: 71 of
  72 everyday answers on outdated notes were right, and one was unclear.

## Limits

- The projects are invented and small. No project has lived with the text for a month yet.
- Opus graded answers of Opus and Sonnet. A model can favour its own kind.
- The offer was measured in the first reply of a session. What happens after many turns is not known.
- The set-up changed once after its held-out run. It now always puts the line `@AGENTS.md` into `CLAUDE.md`, because in one
  development session Claude Code had not read `AGENTS.md` and offered nothing. The three development projects passed again
  with the new step.
- When the check looks for useful releases, it suggests more than a direct question does: 28 and 37 suggestions for the 10
  projects, against 15 and 17. Three of the 65 were wrong for the project. It named the conditions of 8 of 30 planted
  additions, against 22 of 30. Ask for the price and the limits before you adopt one.
- In the clean setup Claude Code did not load `AGENTS.md` by itself. The agent opened the file in every check, because the
  request led it there.
- The jobs test has 14 development tasks and one run for each model. No held-out set exists for it. The grader is not exact
  either: it saw the 20 runs without the text five times and counted 7, 7, 6, 6 and 7.
- Behaviour was measured in Claude Code and Codex. In Grok Build, Antigravity and OMP only the installation was tried.
- After wording A, the author saw a few of the held-out requests for the offer in a list of running processes. The two
  sentences that make the offer did not change afterwards.
- The test material stays private, so that a later wording can be tested on it.
- Prices are list prices for the tokens used.
