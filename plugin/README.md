# FlarePlan agent plugin

Ask your coding agent to compare Cloudflare services for a requirement and show its sources. Codex, Claude
Code, Grok Build, Antigravity and Oh My Pi (OMP) load the same `flareplan` skill and start a local MCP server. The plugin
enables public research by default. It can read a single project when explicitly prepared with
`--advice-repo`. Neither mode can call an account API or run the project's code.
[Installation for each client](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md)

## Add to your agent

Choose one command for macOS or Linux. The plugin fetches its verified server and private Node.js
runtime on first use. You need no separate runtime or package manager. Review
[the source](https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin) before granting trust.
The Grok command includes that approval.

| Client | Install from GitHub |
| --- | --- |
| Codex | `codex plugin marketplace add ojungo69/flareplan@v0.10.1 && codex plugin add flareplan@flareplan` |
| Claude Code | `claude plugin install flareplan --marketplace 'https://github.com/ojungo69/flareplan.git#v0.10.1'` |
| Grok Build | `grok plugin install 'ojungo69/flareplan@v0.10.1#plugin' --trust` |
| Antigravity CLI | `agy plugin install https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin` |
| Oh My Pi | `omp plugin marketplace add https://raw.githubusercontent.com/ojungo69/flareplan/v0.10.1/.omp-plugin/marketplace.json && omp plugin install flareplan@flareplan` |

Open a new session and ask FlarePlan to [compare services](#research-a-cloudflare-choice).
[First launch, cache and upgrades](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md#add-the-plugin)

For other stdio clients, use the [standalone public MCP server](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md#standalone-mcp-server).
If you have FlarePlan already,
[switch installations](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md#switch-installations)
before registering another copy under the same name.

## Install from a checkout

Use a local copy for read-only project advice, Claude hooks or your own Node.js runtime.
With Node.js 22.18 or later and pnpm 12.28.0, run these commands at the root of the
[FlarePlan checkout](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md#install-from-a-source-tag).

```sh
pnpm install --frozen-lockfile
PLUGIN_PACKAGE="$PWD/.local-plugins"
node plugin/prepare.mjs "$PLUGIN_PACKAGE"
```

Register the generated copy with one of the following clients. Start a fresh session after installing.

| Client | Commands |
| --- | --- |
| Codex | `codex plugin marketplace add "$PLUGIN_PACKAGE"` then `codex plugin add flareplan@flareplan` |
| Claude Code | `claude plugin marketplace add "$PLUGIN_PACKAGE"` then `claude plugin install flareplan@flareplan` |
| Grok Build | `grok plugin install "$PLUGIN_PACKAGE/plugin" --trust` |
| Antigravity | `agy plugin install "$PLUGIN_PACKAGE/plugin"` |
| Oh My Pi | `omp plugin marketplace add "$PLUGIN_PACKAGE" && omp plugin install flareplan@flareplan` |

The Grok command trusts the chosen directory. Keep the checkout and Node available at the original paths.
The local copy has machine-specific settings. Keep it private. The default copy omits optional hooks.

## Research a Cloudflare choice

Ask, “Which Cloudflare services could handle isolated code execution? Check recent launches and explain
which constraints the sources verify.” The skill searches the public product indexes and compares the
candidates' documentation. For a launch or capability change, it can search the Blog archive, additional
Changelog pages and Wrangler releases. Each result reports the sources and dates covered.
[FlarePlan skill](skills/flareplan/SKILL.md)

Start with `flareplan_recommend`. Give it the goal and known plans. Compare the current stack with
an alternative and a recent announcement. For a multi-service request, keep the original question and pass short
technical phrases in `roles`, such as `["object storage", "image transformation"]`.
Check the additional service's role, overhead and conditions for
skipping it. Use `flareplan_products` and `flareplan_compare` to expand the search and verify sources.

For read-only advice, prepare a separate copy from the [checkout](#install-from-a-checkout).
Replace `../my-worker` with your project path. Choose a new destination when repeating this step.

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins-advice"
node plugin/prepare.mjs "$PLUGIN_PACKAGE" --advice-repo ../my-worker
```

Run the registration command for your client above with the new `PLUGIN_PACKAGE` in the same terminal.
It reads that project only for `project: true` or a recorded requirement ID. It supports an optional
[`inputs/profile.yaml`](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md#read-only-project-advice).
To use a snapshot offline or register a server for a specific project, see the
[MCP client guide](https://github.com/ojungo69/flareplan/blob/v0.10.1/docs/mcp-clients.md#manual-mcp-registration).

## Optional Claude Code hooks

A normal marketplace install does not register project hooks. From the root of a
[trusted checkout](#install-from-a-checkout) with dependencies installed, generate a new local
copy. Set the path to a new directory and keep the generated files private.

```sh
export PATH="$PWD/plugin/scripts:$PATH"
PLUGIN_PACKAGE="$PWD/.local-plugins-hooks"
node plugin/prepare.mjs "$PLUGIN_PACKAGE" --claude-hooks
```

Register this copy in Claude Code instead of the default plugin. For a single session, move to
your project in the same terminal and run `claude --plugin-dir "$PLUGIN_PACKAGE/plugin"`.
You can combine `--advice-repo /absolute/path/to/project` with `--claude-hooks` in that order.

Only the prepared Claude Code plugin registers the two commands in `hooks/claude.json`.
On native Windows, that copy starts the selected runtime directly and loads a fixed hook module
from the installation used to prepare it. Keep the runtime installed. Launcher generation has been tested on
macOS. Installation in a native Windows host remains unverified.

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
