# FlarePlan agent plugin

Ask your coding agent to compare Cloudflare services for a requirement and show its sources. Codex, Claude
Code, Grok Build and Antigravity load the same `flareplan` skill and start a local MCP server. The plugin
enables public network research. Project files and account resources are outside this connection.
[Installation for each client](https://github.com/ojungo69/flareplan/blob/main/docs/mcp-clients.md)

## Install from a checkout

Use Node.js 22.18 or later. From a FlarePlan checkout containing this plugin, install its dependencies
and put its launchers on the search path of the shell that will start the client.

```sh
pnpm install --frozen-lockfile
export FLAREPLAN_PLUGIN_DIR="$PWD/plugin"
export PATH="$FLAREPLAN_PLUGIN_DIR/scripts:$PATH"
```

For Codex, add the checkout as a marketplace and install FlarePlan.

```sh
codex plugin marketplace add "$PWD"
codex plugin add flareplan@flareplan
```

For Claude Code, run the corresponding installer, then open a new session.

```sh
claude plugin marketplace add "$PWD"
claude plugin install flareplan@flareplan
```

You can also add the Git repository as the marketplace. The host then copies the plugin into its cache.
Keep the installed `flareplan-mcp` executable on the client's search path. Source dependencies and CLI
binaries are provided by the checkout or installed FlarePlan package.

## Research a Cloudflare choice

Ask, “Which Cloudflare services could handle isolated code execution? Check recent launches and explain
which constraints the sources verify.” The skill searches the public product indexes and compares the
candidates' documentation. For a launch or capability change, it can search the Blog archive, additional
Changelog pages and Wrangler releases. Each result reports the sources and dates covered.
[FlarePlan skill](skills/flareplan/SKILL.md)

The plugin exposes `flareplan_products` and `flareplan_compare`. To use a packaged snapshot offline or
register a server for a specific project, see the [MCP client guide](https://github.com/ojungo69/flareplan/blob/main/docs/mcp-clients.md).

## Optional Claude Code hooks

Run this command from the Worker project, using the `FLAREPLAN_PLUGIN_DIR` path set above. Loading the
plugin directly from a FlarePlan checkout with dependencies installed, or from its installed npm package,
puts the CLI and hook code beside the plugin. A detached Git marketplace copy supports the skill and MCP
tools. The hooks in a detached copy exit quietly because their runtime is outside that copy.

```sh
claude --plugin-dir "$FLAREPLAN_PLUGIN_DIR"
```

Only Claude Code registers the two commands in `hooks/claude.json`.

- **SessionStart** gives Claude the counts and up to five IDs and template names for open FlarePlan items.
- **PostToolUse** runs after Edit and Write. If the file is a recorded decision input, it names the decision
  so Claude can run `flareplan check`.

They do nothing until you trust the repository. Run `flareplan trust` yourself, in a terminal, in the repository:
it records the repository and the digest of its `.flareplan/flareplan.yaml` in `~/.flareplan/config.json`. When
`flareplan.yaml` changes, the hooks stop until you run `flareplan trust` again.

In a repository without a trusted `.flareplan/flareplan.yaml`, they print nothing and write nothing. They never
block Claude: on any error, or after about 8 seconds, they exit quietly. The 8 seconds are a timer, so work that
never yields (rules over a very large repository) can run past it; Claude Code's own 10-second limit then cancels the
hook and its output. They never pass text from the repository (resource names, quotes, config strings) to Claude,
only IDs and fixed words. One channel stays: an ID is built from the keys the repository chose, so it can carry
lower-case words, digits and hyphens (at most 80 characters, e.g. `REQ-some-key`); the text around the IDs is
fixed. In a trusted repository they keep FlarePlan's private state and check cache
under `~/.flareplan/state/`, as the CLI does.

When Claude's working directory is below the repository root, the commands the hooks name carry `--repo ..` (the
CLI does not look upward for `.flareplan`). A notice names at most five decisions, and a brief line at most five
blocked records, then "and N more".

To turn them off:

- For one repository: remove its entry from `trusted` in `~/.flareplan/config.json`.
- For every repository: disable the plugin with `claude plugin disable flareplan` (this also turns off the skill),
  or set `"disableAllHooks": true` in your Claude Code settings (this turns off every hook, not only FlarePlan's).
  Claude Code has no switch for one hook alone.
