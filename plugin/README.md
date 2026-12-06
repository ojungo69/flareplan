# FlarePlan plugin for Claude Code

FlarePlan records design decisions for Cloudflare Workers projects with the evidence behind them, and re-checks
them when a premise changes. This plugin gives Claude Code the `flareplan` skill (`skills/flareplan/SKILL.md`) and
runs the FlarePlan CLI of the checkout it lives in by path (`scripts/flareplan`), so it needs Node.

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
block Claude: on any error, or after 8 seconds, they exit quietly. They never pass text from the repository
(resource names, quotes, config strings) to Claude, only IDs and fixed words. They never write in the repository;
in a trusted one they keep FlarePlan's private state and check cache under `~/.flareplan/state/`, as the CLI does.

To turn them off:

- For one repository: remove its entry from `trusted` in `~/.flareplan/config.json`.
- For every repository: disable the plugin with `claude plugin disable flareplan` (this also turns off the skill),
  or set `"disableAllHooks": true` in your Claude Code settings (this turns off every hook, not only FlarePlan's).
  Claude Code has no switch for one hook alone.
