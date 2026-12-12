# Connect a coding agent to FlarePlan

Codex CLI, Claude Code, Grok Build and Google Antigravity CLI can launch the same local
`flareplan-mcp` executable over standard input and output. Product search and comparison work
without initializing a project or signing in to Cloudflare.

The registration examples enable live public product research with `--allow-network`. The query stays on your
machine. Omit that switch to use the packaged snapshot entirely offline.

Use Node.js 22.18 or later. FlarePlan 0.3.0 introduces the `flareplan-mcp` executable.
Run `command -v flareplan-mcp` in your terminal to check which executable the client will start.
If the client has a different `PATH`, use the full path printed by that command. [Installation](../README.md#install)

For a source checkout, run `pnpm install --frozen-lockfile` and `pnpm build` in the checkout, then
use `node /path/to/FlarePlan/dist/mcp.js` as the server command in the examples below.

## Codex CLI

Register the server in your Codex configuration, then inspect the entry.

```sh
codex mcp add flareplan -- flareplan-mcp --allow-network
codex mcp get flareplan
```

Start a Codex session and open `/mcp` to inspect the tools. For a shared project configuration,
Codex also reads `.codex/config.toml` in a trusted project. [Codex MCP guide](https://developers.openai.com/codex/extend/mcp)

## Claude Code

Run these commands in the project where you want to use FlarePlan. The local scope registers it for
your use in that project. The second command checks the server connection.

```sh
claude mcp add --transport stdio --scope local flareplan -- flareplan-mcp --allow-network
claude mcp get flareplan
```

Open `/mcp` inside Claude Code to inspect the tools. You can also install the FlarePlan Claude Code
plugin for its skill and optional hooks. [Claude Code MCP guide](https://code.claude.com/docs/en/mcp) ·
[FlarePlan plugin](../plugin/README.md)

## Grok Build

From your trusted project, register the server in `.grok/config.toml`. The connectivity check and
tool listing both start the configured server.

```sh
grok mcp add --scope project flareplan -- flareplan-mcp --allow-network
grok mcp doctor flareplan
grok mcp list-tools flareplan
```

If Grok reports that the folder is untrusted, review the project configuration and trust the
folder in Grok before checking again. [Grok Build MCP guide](https://docs.grok.com/build/features/mcp-servers)

## Google Antigravity CLI

Register the server in your Antigravity configuration and check that it is listed.

```sh
agy mcp add --type stdio flareplan -- flareplan-mcp --allow-network
agy mcp list
```

For a single workspace, you can instead include the server in `.agents/mcp_config.json`.

```json
{
  "mcpServers": {
    "flareplan": {
      "command": "flareplan-mcp",
      "args": ["--allow-network"]
    }
  }
}
```

Open `/mcp` in an Antigravity session to see the connection status and available tools.
Antigravity prompts when a tool needs your approval. For a large result it can return a local
`file:` reference. Ask the agent to read that file for the full FlarePlan envelope.
[Antigravity CLI MCP guide](https://antigravity.google/docs/cli/mcp/)

## Search and compare products

Try this request in any of the four clients.

> Use FlarePlan to find object storage. Compare R2 and Workers KV for serving image files.
> Which sources support each choice, and what still needs checking?

The tool names are `flareplan_products` and `flareplan_compare`. The host may add the server
name to the displayed tool name. Searching with `{"query":"object storage"}` returns candidates
and their product identifiers. To compare those two products directly, pass
`{"products":["r2","kv"],"query":"serving image files"}` to `flareplan_compare`. Product names and
quotes carry references such as `name_ref` and `quote_ref`. Match a reference to `untrusted[].source`
to read the original text, then check its source and date. A directory entry or a keyword match
is a lead for research. An `unknown` needs the evidence described by its Action.

The server starts offline with the bundled catalog. Append `--allow-network` to the server command
to fetch public Cloudflare sources. To check new announcements alongside product listings, pass
`{"query":"object storage","updates":true}` to `flareplan_products` on that server. Search terms are
matched locally.

For project work, append `--repo` and the absolute project directory to the server command. For
example, from the project root, the following command registers a project-specific Claude Code
entry with access to that project's FlarePlan state and to public Cloudflare sources.

```sh
claude mcp add --transport stdio --scope local flareplan-project -- flareplan-mcp --repo "$PWD" --allow-network
```

The server resolves `--repo` once and opens project files relative to that directory. If the
resolved path changes directories, the next project call reports an error. Changing a symlink
used at startup leaves the server attached to the selected checkout. Restart the server to
select the symlink's new destination or to use a checkout that moved. The shared CLI home still uses the host's `FLAREPLAN_HOME` setting.
Account snapshots and person-only approvals use the FlarePlan CLI.

## Verified client versions

On December 12, 2026, all four clients launched a local install of the FlarePlan 0.3.0 npm tarball
on macOS. Each returned the first page of the 217-entry bundled inventory with a continuation offset,
found the exact `r2` ID by query, and compared both `r2` with `kv` and `product:rdp` with `sandbox`. The offline comparison reported `listing_only` evidence and
`not_assessed` fit for each product. Each client also recorded a requirement in a separate
temporary project using `--repo`.

| Client | Registration and discovery | How the client invoked tools |
| --- | --- | --- |
| Codex CLI 0.177.1 | `mcp add`, `mcp get` and the app-server tool list | `mcpServer/tool/call` on a local thread |
| Claude Code 2.1.345 | Local registration, `mcp get` reported connected, session listed both public tools | A headless session called the registered MCP tool |
| Grok Build 1.0.106 | Project registration, `mcp doctor` and `mcp list-tools` | A headless session used Grok's `search_tool` and `use_tool` |
| Antigravity CLI 1.5.29 | `agy mcp add` and `mcp list` for user scope, tool discovery from workspace JSON | A headless session used `call_mcp_tool` and read back a saved project result |

The Claude Code, Grok Build and Antigravity sessions received deterministic tool requests from
a local model fixture. The checks followed the tool results back to each client's model interface.
Codex invoked the tool directly through its app-server API. With `--allow-network`, Codex also
retrieved two source excerpts from Cloudflare's R2 guide. The comparison kept the project fit
as `not_assessed`. [R2 source used by the live check](https://developers.cloudflare.com/r2/get-started/index.md)
