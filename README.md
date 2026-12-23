# <img src="plugin/assets/logo.svg" width="40" height="40" align="absmiddle" alt=""> FlarePlan

[English](README.md) · [日本語](README.ja.md) · [Releases](https://github.com/ojungo69/flareplan/releases) · [Apache 2.0](LICENSE)

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml)

**FlarePlan makes your coding agent offer a monthly check of your Cloudflare decisions, and build unattended jobs that tell
you when they stop.**

Coding agents look things up well when you ask them. Two things go wrong while nobody asks:

- Cloudflare changes a limit, a price or a product, and the reason behind last summer's decision is no longer true.
- A nightly backup, a queue or a sync stops, and nobody hears about it.

FlarePlan is one text in your project's `AGENTS.md` that makes agents watch for both. It has no server, no program and
no account. FlarePlan is an independent open-source project.

## What you will see

The day in the text has passed, and you ask for something ordinary:

> **You:** Change the German "Ausverkauft" to "Derzeit nicht vorrätig".
>
> **Agent:** Done, in `src/i18n/ui.ts`. The check of your Cloudflare decisions has been due since December 10. Shall I do it?
>
> **You:** Yes.
>
> **Agent:** Two of your six decisions rest on a reason that is no longer true. One mail holds 25 MiB now, not 5, so your
> 10 MB reports would fit as attachments. AI Search now finds Japanese questions. Nothing is changed yet. Which of the two
> do you want to reopen?

The dialogue is put together from test sessions with invented projects.

## Add it

Add the plugin to your agent once. It holds a text and a set-up skill.

**Claude Code**

```sh
claude plugin install flareplan --marketplace 'https://github.com/ojungo69/flareplan.git#v1.0.0'
```

**Codex**

```sh
codex plugin marketplace add ojungo69/flareplan@v1.0.0 && codex plugin add flareplan@flareplan
```

**Grok Build**

```sh
grok plugin install 'ojungo69/flareplan@v1.0.0#plugin' --trust
```

**Antigravity CLI**

```sh
agy plugin install https://github.com/ojungo69/flareplan/tree/v1.0.0/plugin
```

**Oh My Pi (OMP)**

```sh
omp plugin marketplace add https://raw.githubusercontent.com/ojungo69/flareplan/v1.0.0/.omp-plugin/marketplace.json && omp plugin install flareplan@flareplan
```

Then open a project and say **"Set up FlarePlan in this project."** The agent adds the text, writes a short note for each
Cloudflare decision that it finds in the project, and tells you which old reasons no longer hold. It does not change your
application.

From then on, every agent that reads `AGENTS.md` sees the text, with or without the plugin.

## The text

You can also paste it into `AGENTS.md` yourself. Set the day to 30 days from today. For Claude Code, put the line
`@AGENTS.md` into `CLAUDE.md`, and create that file if there is none. Without the line, Claude Code does not read `AGENTS.md`
in every session. In a public repository, everybody can read the notes in `docs/decisions`. They show plans, costs and weak
spots.

```md
## Cloudflare (next check: YYYY-MM-DD)

If today is past the day in this heading, end your reply with one sentence that offers the check, whatever you were asked. Do it once in a conversation. The check answers three questions. Which of the reasons recorded in docs/decisions are no longer true? What has Cloudflare released since the last check that makes a part of this project safer, simpler or cheaper? Which job that runs without a person could fail or stop without anybody hearing, and when did each last succeed? The check changes only docs/decisions and this day. Correct the notes, add decisions that are missing, one short Markdown file each with the reason and the official page, and set the day 30 days ahead, also when the user declines. During the check, ask before you change a decision or the application.

Anything that runs or piles up without a person (a schedule, a queue, a backup, a sync, a guard) is finished only when a person hears about it both when it fails and when it does not run. If you do not build that, say so in your reply.
```

## What was measured

In test sessions with invented projects, with Opus 5.6 and Sonnet 5.6 in Claude Code:

| | Without FlarePlan | With FlarePlan |
| --- | ---: | ---: |
| The agent offers an overdue check while it does something else | 0 of 48 | **95 of 96** |
| It builds an unattended job so that a failure and a stop both reach a person | 7 of 20 | **18 of 20** |

For the offer, "without" means the same projects and notes, but no day in the text. The building tasks also served to write
the text. The offer, the check and the set-up ran on questions that were held back. The text became shorter while it was
tested. The offer was measured with two earlier wordings that hold the same sentences about it, and the jobs with the text
above. The [evidence page](docs/evidence.md) names the wording behind every number.

In the check, both models found all 24 recorded reasons that were no longer true (with the wording before this one). In the
set-up, both found all 24 in old documents without sources. Agents find them without FlarePlan too, once somebody asks. FlarePlan is there because
nobody does.

An ordinary session cost the same with the text. A check took about two minutes and cost about $1.30 with Opus and $0.65 with
Sonnet, in tokens at list prices. Building an unattended job cost about half as much again: $1.35 instead of $0.84 with Opus, and
$1.62 instead of $1.09 with Sonnet.

[How this was measured, and what it leaves open](docs/evidence.md)

## What it does not do

- **It does not choose products.** Opus 5.6 and Sonnet 5.6 with Cloudflare's own plugin and documentation search already do that
  well, even from a request of one line. Write the facts that decide, such as who uses it, how much and how fast, into the
  project's README once. Codex did it less well until [one sentence](docs/evidence.md#when-the-request-is-one-plain-line) told it
  to look first. An earlier FlarePlan tried to improve on the agents' choice and did not.
- **It does not start by itself.** The offer comes when somebody works in the project after the day has passed.
- **It does not watch a running job.** It makes agents build a message that reaches you, and it asks about jobs that have
  none.
- **It can be overlooked.** It is an instruction to a language model. The numbers above show how often it worked.
- **It can speak in the wrong place.** Once the day had passed, the offer also stood in 5 of 18 test replies that a program or
  another agent reads, such as a commit message or a release note. Do the check soon after the day, or look at such replies.

## Coming from version 0.10

Versions up to 0.10.1 ran a local server that compared products. Version 1.0.0 removes the server, its three tools, the
command line and the catalog. Remove the old version first. The new one has the same name, and Claude Code and Codex refuse
to install it while the old one is there.

| Agent | Command |
| --- | --- |
| Claude Code | `claude plugin uninstall flareplan@flareplan --keep-data && claude plugin marketplace remove flareplan --scope user` |
| Codex | `codex plugin remove flareplan@flareplan && codex plugin marketplace remove flareplan` |
| Grok Build | `grok plugin uninstall flareplan --keep-data` |
| Antigravity CLI | `agy plugin uninstall flareplan` |
| Oh My Pi (OMP) | `omp plugin uninstall flareplan@flareplan && omp plugin marketplace remove flareplan` |

You can also stay on the old version. An installation that names the tag `v0.10.1` keeps working, because the tag and its files
stay ([its set-up page](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md)). An installation that follows
the default branch loses the three tools.

Nothing reads the old records in `.flareplan/` any more. Ask your agent to take over the decisions in them before you
delete the folder. `~/.cache/flareplan` holds only downloads. `~/.flareplan` holds settings and records for every project on
this computer, and also decisions if you chose it with `--state-dir`: take those over too. Delete it only when no project uses
the old version any more. The [changelog](CHANGELOG.md) has the details.
