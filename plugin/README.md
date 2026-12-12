# FlarePlan plugin for Claude Code

FlarePlan helps choose Cloudflare services, records the evidence behind project decisions and rechecks
them when a premise changes. This Claude Code plugin adds the `flareplan` skill and two optional hooks.
Its shell launcher, `scripts/flareplan`, runs the CLI supplied by the same checkout or npm package.
The npm package also includes `flareplan-mcp` for clients with local MCP support. Use Node.js 22.18 or later.

Install the package, add its directory as a Claude Code marketplace and enable the plugin.

```sh
npm install -g flareplan
claude plugin marketplace add "$(npm root -g)/flareplan"
claude plugin install flareplan@flareplan
```

A marketplace added from the git repository copies only this folder, without the CLI, so the launcher stops and
says how to install it as above.

## Research a Cloudflare choice

Ask Claude to find services for a requirement, for example, “Compare Cloudflare options for serving image
files, cite the product documentation and check recent announcements.” The skill searches the official
product indexes, compares candidate documentation and checks the Cloudflare Changelog, Blog and Wrangler
release notes for recent changes. It identifies coverage gaps and distinguishes a listing or announcement
from a verified fact linked to a capability. Projects can use both built-in associations and associations
a person reviews against the product's official documentation. [FlarePlan skill](skills/flareplan/SKILL.md)

When the client offers `flareplan_products` and `flareplan_compare`, it can do this research through MCP.
Start the server with `--allow-network` to read live public documentation or announcements. Its default
is the bundled offline index. Add `--repo` and the project directory to work with recorded requirements,
evidence and decisions. [Connect Claude Code, Codex CLI, Grok Build or Antigravity CLI](../docs/mcp-clients.md)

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
