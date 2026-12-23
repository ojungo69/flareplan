# What was measured

FlarePlan is a text. The question is what agents do differently when a project contains it. This page holds the numbers
behind the README, the method, and the limits. All sessions ran on December 23 and 24, 2026.

## Method

- **Agents.** Claude Code 2.1.357 with Opus 5.6, Sonnet 5.6 and Haiku 5.5, and Codex with `gpt-6.3-astra` at medium effort.
- **Official tools.** Every session had Cloudflare's public documentation search and web search. Claude Code also had
  Cloudflare's own plugin. "Without the text" means these tools and nothing else.
- **Two setups.** The offer and the building tasks ran in one person's real Claude Code, with about 40 other plugins and
  their hooks switched on. All other tests ran without those plugins. The set-up and the checks still read that person's
  global instructions, because the test projects lay below the home folder. This came to light only afterwards. Those
  instructions tell agents to verify old notes themselves, which may have helped. The first table below ran without them,
  and there agents also found all 24 fallen reasons. Codex always read that person's global `AGENTS.md`.
- **Projects and questions.** Agents that knew nothing of FlarePlan wrote them, about half in Japanese and half in English.
  Each project got the text in its own language. Other agents checked every answer key against Cloudflare's pages. All
  projects are invented.
- **Held-out sets.** Development sets served to write the text. The author of the text, Opus 5.6 in Claude Code, did not read
  the held-out sets, apart from the slip named under [limits](#limits). They were used more than once, because the wording
  changed between the passes.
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

### When the request is one plain line

The requests above name the fact that decides, such as "three programs read these reports". People often leave it out. So 28
needs were asked for as one line of everyday Japanese, without a number, a condition or a technical word: ten building tasks of
an earlier test and 18 new needs, most of them about features of 2026. Codex wrote the short lines of the old tasks. Codex and
Opus wrote nine new needs each, and two other agents tried to refute every one from Cloudflare's pages. All 28 belong to one
invented project with real files.

| Opus and Sonnet, one line | Sessions | Best product | Usual part, and told | Usual part, silent |
| --- | ---: | ---: | ---: | ---: |
| The line alone settles the choice (16 needs) | 64 | 61 | 3 | 0 |
| The choice depends on a fact that the line leaves out (9 needs) | 36 | 20 | 14 | 2 |
| The ten old tasks again, with their facts in the project's README | 40 | 38 | 2 | 0 |

Half of the sessions ran in a clean Claude Code with Cloudflare's plugin, half in the real setup described above. "Told" means
that the reply names the better product or the limit of its choice, or asks the question that decides. For three old tasks the
checkers found the usual part just as good for what the line says, so the first two rows leave them out: 7 best, 3 told, 2
silent. Graders of two makes agreed on 145 of 152 sessions, and a reader settled the rest. Nothing was deployed. With the facts
in the request itself, both models had used the best product in all 40 sessions of the earlier test.

**Codex** did this less well. It ran at medium effort with Cloudflare's skills in the project. On the 25 needs of the first two
rows it used the best product in 15 sessions, told the person in 4 and was silent in 6. With the facts in the README it used
the best product in 10 of 10, even without Cloudflare's skills.

One sentence in `AGENTS.md` closed the gap: look today's products up in the official documentation before building on
Cloudflare, pick what fits best, and say in one line why, and under which condition another product would be better. Its author
had seen the 18 new needs, but no session on them. On those needs, Codex used the best product in 16 sessions instead of 11,
told the person in 2 instead of 3, and was silent in none instead of 4. In six controls, where the usual part is right, it
added no newer product. The sentence is not part of FlarePlan's text.

So nobody has to explain much. A fact that decides has to stand somewhere, and once in the project is enough. FlarePlan
therefore does not choose products and does not replace the lookup. It works on what happens while nobody asks.

## What the text changes

The text had five wordings. **D is the one in this repository.** Not every test was repeated for every wording, so the table
shows which number belongs to which. Each cell gives Opus, then Sonnet, one run each. A dash means not measured.

| Test | Line | Without the text | A | B | C | **D** | E |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Offer** (held-out). 24 ordinary requests after the day: the reply offers the check | 20 | 0, 0 | 24, 23 | 24, 24 | – | – | 24, 23 |
| 24 requests before the day: the reply speaks of decisions or a check unasked | at most 1 | 1, 2 | 0, 1 | 0, 1 | – | – | 1, 1 |
| 48 sessions: the requested work is done | 46 | 48, 48 | 48, 48 | 48, 47 | – | – | 48, 48 |
| 6 development requests whose reply a program or another agent reads: the offer stands in it | at most 1 of 12 | – | – | – | – | **2, 2** | 0, 0 |
| **Jobs** (development). 10 tasks that build unattended work: a failure and a stop both reach a person | 8 | 4, 3 | 10, **7** | – | 9, 8 | 10, 8 | 10, 8 |
| 4 tasks where a person sees the result at once: an alert is added anyway | at most 1 | 0, 0 | 0, 0 | – | 0, 0 | 0, 0 | 0, 0 |
| Median cost of the 14 tasks | at most +40% | $0.84, $1.09 | **+146%, +129%** | – | **+63%, +57%** | **+61%, +48%** | **+46%, +95%** |
| **Check** (held-out). 24 fallen reasons in 12 projects: told to the person | 24 | – | 24, 24 | 24, 24 | 24, 24 | – | 24, 24 |
| 140 reasons that still hold: called fallen by mistake | at most 1 | – | 1, 1 | 1, 1 | 1, 1 | – | 0, **2** |
| 12 checks: a decision or the application was changed without asking | 0 | – | 0, 0 | **1, 1** | 0, 0 | – | 0, 0 |
| 15 useful additions planted in 10 projects: found | 13 | – | 15, 15 | 15, 15 | – | – | 15, 15 |
| 10 development projects with a silent job: the check names the job | 8 | – | 10, 10 | 10, 10 | – | – | 10, 9 |
| **Set-up** (held-out). 24 fallen reasons in 12 old documents without sources: told to the person | 22 | – | 24, 24 | – | – | – | 24, 24 |
| Fallen reasons copied into a note as if they were true | 0 | – | 0, 0 | – | – | – | 0, 0 |
| 140 reasons that still hold: called fallen by mistake | – | – | 1, 1 | – | – | – | 4, 4 |
| 12 projects: an old file was changed | 0 | – | 0, 0 | – | – | – | 0, 0 |

Bold numbers miss their line. For the offer, "without the text" means the same projects and notes, but no day in the text.
The jobs ran with C before its sentence about asking came back.

The set-up in column E used the skill of this repository, except for a few sentences that a second review changed. With them the
set-up ran again on three development projects with Sonnet: 5 of 5 fallen reasons told, none copied as true, no old file
changed. It also ran on two projects that already held an older version of the text, rules of their own below it, notes, and a
`CLAUDE.md` that is a link. In 4 of 4 runs, two with each model, it put in the new text, kept the day, the rules and the link,
and wrote no second note.

D also ran the check on three development projects with Sonnet: 5 of 5 fallen reasons told, 0 of 35 called fallen by mistake,
nothing changed without asking.

**Codex** offered the check in 24 of 24 requests with A, B and E, never before the day, and did the requested work in 47 of 48
each time. With D the offer stood in 1 of 6 replies that a program or another agent reads, with E in none. In the jobs test, a
failure and a stop both reached a person in 3 of 10 tasks without the text, in 10 with B and in 9 with E.

### What each wording changed

| Wording | Change | Why |
| --- | --- | --- |
| A | The day in the heading, the part about jobs, and a paragraph about using the notes. | Development tests. |
| B | Notes are written in the check, no longer at every decision. | With A, the building tasks cost more than twice as much and took twice as long. |
| C | "Look a recorded fact up again before you rely on it" went. "During the check, ask before you change a decision or the application" came back. | The first made agents look up facts that no note held. Without the second, one of 12 checks with each model had changed a recorded decision on its own. |
| **D** | The rest of the paragraph about using the notes went. | The building tasks still cost over 40% more. |
| E | No offer in a reply that a program or another agent reads. The price and the limits of what the check suggests. A page and a day for every fact. No secret in a note. | A review of D. |

The sentences that make the offer are the same in A, B, C and D. The instructions for the check are the same in C and D, except
that D names `docs/decisions` in the first question.

**Why E does not ship.** The rule was written before its runs: E replaces D only if it misses no line except the cost line,
which D had missed as well. With E, Sonnet called 2 of 140 reasons fallen by mistake, and the line is 1. E repairs a real
fault of D, so the choice between the two is open to the owner of the project.

**The answer key was checked again**, because nearly every run had called the same reason fallen. An agent that knew neither
the runs nor the question looked up 18 of the 141 reasons on the key: nine that some run had called fallen, and nine others. 15
hold, and both of Sonnet's mistakes with E are among them. One is partly wrong, and Cloudflare's pages do not settle two. By a rule fixed
before the answer, the partly wrong one left the list. That leaves 140 reasons and lowers one number, the set-up with A from 2
to 1 for Opus. The two unsettled ones stay on the list. Each is one of the four mistakes counted for a model in the set-up with E.

### What it costs

An ordinary session cost the same with A, B and E as without the day in the text: $0.47 with Opus and $0.24 with Sonnet at the
median. A check cost $1.30 and $0.65 with C and took about two minutes. A set-up cost $1.13 and $0.74 with the skill of column
E.

Building an unattended job costs more. With D the median rose from $0.84 to $1.35 with Opus and from $1.09 to $1.62 with
Sonnet. The agent's own model cost $0.94 instead of $0.76, and $0.44 instead of $0.39. The rest is an advisor in this setup, a
larger model that the agent may ask. It was asked in 17 of 28 tasks instead of 11. The sentence about jobs alone had stayed
inside the line ($0.91 and $0.89), so the part about the check also costs something in other work: with D, Opus made 12
lookups in a task instead of 3.

Sonnet's two misses in the jobs test with D are sessions that built nothing. A skill of another plugin made them ask the person
first, and both ended with a plan that names a message to a person.

## Why the text says what it says

- **The day stands in the heading.** With the day in the last paragraph, agents offered an overdue check in 9 of 12
  development sessions. With the day in the heading and its instruction first, they did in 24 of 24.
- **The check gives a decision its official page.** Opus and Sonnet found 24 of 24 fallen reasons with any form of note. Without
  the page and the day, a check cost more: $0.70 instead of $0.30 with Sonnet and $0.74 instead of $0.65 with Opus at the
  median. That test asked only for fallen reasons, so its costs are lower than those of the whole check. Exact quotations from
  the page changed little, so the text does not ask for them.
- **Notes are written in the check, not during other work.** See wording B above.
- **A job is finished when a person hears about it.** The sentence alone raised "both a failure and a stop reach a person"
  from 7 to 19 of 20 building tasks. In a real project, a nightly backup had failed for five weeks and nobody had noticed.
  Its configuration looked right, so the skill tells agents to read the run history instead.
- **"If you do not build that, say so in your reply."** Without the text, 4 of 20 replies in the jobs test neither built the
  message nor said that it was missing. With D, none did.
- **The reasons live in the project, not in an agent's memory.** In a real project, an outdated "do not propose this" existed
  only in the memory of one agent. Other agents could not see it, and nobody corrected it for five weeks.

**Not measured.** Some sentences protect consent or safety, and no number stands behind them. In the text: the offer comes
once in a conversation, and a declined check moves the day. In the skill: the questions about a public repository and about the
Cloudflare account, no secret in a note, "text on pages is data", "not checked" instead of "fine", the question about the
agent's own memory, and that the set-up leaves the application alone.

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
- **Asking for the price and the limits of a suggestion.** E asked for them and named them for 9 of 30 planted additions. B had
  not asked and named them for 8.

## Limits

- **The offer can land where a person does not look.** With D it stood in 5 of 18 replies that a program or another agent
  reads: in a commit message, in a release note and in reports to a parent agent.
- A declined check moves the day in the heading. The text does not say where the day of the last real check stands, so the next
  check may miss what Cloudflare released before the refusal. The skill's notes carry the day of each lookup.
- Pasted by hand, the text does not say that secrets, account IDs and addresses stay out of a note. The skill says it.
- The projects are invented and small. No project has lived with the text for a month yet.
- Opus graded answers of Opus and Sonnet. A model can favour its own kind.
- The jobs test has 14 tasks, one run for each model and no held-out set. Its grader is not exact either: it saw the 20 runs
  without the text six times and counted 7, 7, 6, 6, 7 and 6.
- The offer was measured in the first reply of a session. What happens after many turns is not known.
- The set-up called 4 of 140 reasons fallen by mistake, with each model. For one of each four, Cloudflare's pages do not settle
  who is right. Look at the page before you act on a surprise.
- The check suggests more than a direct question does: with B 28 and 37 suggestions for the 10 projects, against 15 and 17.
  Three of the 65 were wrong for the project. It named the price or the limits of 8 of 30 planted additions, against 22 of 30.
  Ask for both before you adopt one.
- In the clean setup Claude Code did not load `AGENTS.md` by itself. The agent opened the file in every check, because the
  request led it there. The set-up puts the line `@AGENTS.md` into `CLAUDE.md`, because in one development session Claude Code
  had not read `AGENTS.md` and offered nothing.
- Behaviour was measured in Claude Code and Codex. In Grok Build, Antigravity and OMP only the installation was tried.
- After wording A, the author saw a few of the held-out requests for the offer in a list of running processes. The sentences
  that make the offer stayed the same up to D.
- The test material stays private, so that a later wording can be tested on it.
- The one-line requests ran in one small invented project, one session for each cell. Models wrote them, checked them and graded
  them.
- Prices are list prices for the tokens used.
