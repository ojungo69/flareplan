# FlarePlan plugin for Claude Code

FlarePlan records design decisions for Cloudflare Workers projects with the evidence behind them, and re-checks
them when a premise changes. This plugin gives Claude Code the `flareplan` skill (`skills/flareplan/SKILL.md`) and
runs the FlarePlan CLI of the checkout or npm package it lives in by path (`scripts/flareplan`), so it needs Node.

Install it from the npm package, which carries both:

```sh
npm install -g flareplan
claude plugin marketplace add "$(npm root -g)/flareplan"
claude plugin install flareplan@flareplan
```

A marketplace added from the git repository copies only this folder, without the CLI, so the launcher stops and
says how to install it as above.

## Hooks

The plugin has two hooks (`hooks/hooks.json`):

- **SessionStart**: gives Claude the open FlarePlan items when a session starts: the counts and up to five items,
  as IDs and template names (see `flareplan next --brief`).
- **PostToolUse** (Edit and Write): when Claude edits a file that a recorded decision depends on (the file of one
  of its code keys, or an obligation's test file), it names the decision and tells Claude to run `flareplan check`
  before finishing.

They do nothing until you trust the repository. Run `flareplan trust` yourself, in a terminal, in the repository:
it records the repository and the digest of its `.flareplan/flareplan.yaml` in `~/.flareplan/config.json`. When
`flareplan.yaml` changes, the hooks stop until you run `flareplan trust` again.

In a repository without a trusted `.flareplan/flareplan.yaml`, they print nothing and write nothing. They never
block Claude: on any error, or after about 8 seconds, they exit quietly. The 8 seconds are a timer, so work that
never yields (rules over a very large repository) can run past it; Claude Code's own 10-second limit then cancels the
hook and its output. They never pass text from the repository (resource names, quotes, config strings) to Claude,
only IDs and fixed words. One channel stays: an ID is built from the keys the repository chose, so it can carry
lower-case words, digits and hyphens (at most 80 characters, e.g. `REQ-some-key`); the text around the IDs is
fixed. They never write in the repository; in a trusted one they keep FlarePlan's private state and check cache
under `~/.flareplan/state/`, as the CLI does.

When Claude's working directory is below the repository root, the commands the hooks name carry `--repo ..` (the
CLI does not look upward for `.flareplan`). A notice names at most five decisions, and a brief line at most five
blocked records, then "and N more".

To turn them off:

- For one repository: remove its entry from `trusted` in `~/.flareplan/config.json`.
- For every repository: disable the plugin with `claude plugin disable flareplan` (this also turns off the skill),
  or set `"disableAllHooks": true` in your Claude Code settings (this turns off every hook, not only FlarePlan's).
  Claude Code has no switch for one hook alone.
