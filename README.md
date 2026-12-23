# <img src="plugin/assets/logo.svg" width="40" height="40" align="absmiddle" alt=""> FlarePlan

[English](README.md) · [日本語](README.ja.md) · [Releases](https://github.com/ojungo69/flareplan/releases) · [Apache 2.0](LICENSE)

[![CI](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml/badge.svg)](https://github.com/ojungo69/flareplan/actions/workflows/ci.yml)

**Your coding agent speaks up when a Cloudflare decision has gone stale or a job could go silent.**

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
in every session.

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

For the offer, "without" means the same projects and notes, but no day in the text.

The check then found all of the recorded reasons that were no longer true (48 of 48), and so did the set-up in old
documents without sources (48 of 48). Agents find them without FlarePlan too, once somebody asks. FlarePlan is there
because nobody does.

An ordinary session cost the same with the text. A check took about two minutes and cost about $1.30 with Opus and $0.65 with
Sonnet, in tokens at list prices. Building an unattended job cost about half as much again: $1.35 instead of $0.84 with Opus, and
$1.62 instead of $1.09 with Sonnet.

[How this was measured, and what it leaves open](docs/evidence.md)

## What it does not do

- **It does not choose products.** Current agents with Cloudflare's own plugin and documentation search already do that
  well. An earlier FlarePlan tried to improve on them and made some answers worse.
- **It does not start by itself.** The offer comes when somebody works in the project after the day has passed.
- **It does not watch a running job.** It makes agents build a message that reaches you, and it asks about jobs that have
  none.
- **It can be overlooked.** It is an instruction to a language model. The numbers above show how often it worked.

## Coming from version 0.10

Versions up to 0.10.1 ran a local server that compared products. Version 1.0.0 removes the server, its three tools, the
command line and the catalog. An installed 0.10.1 keeps working, because its tag and its files stay.

Nothing reads the old records in `.flareplan/` any more. Ask your agent to take over the decisions in them before you
delete the folder. After the change you can also delete `~/.flareplan` and `~/.cache/flareplan`. The
[changelog](CHANGELOG.md) has the details.
