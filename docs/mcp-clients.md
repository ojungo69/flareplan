# Install FlarePlan in a coding agent

The four plugins load the same `flareplan` skill and a local MCP server. Native installations enable public research with `--allow-network`. The client looks for `flareplan-mcp` on its own `PATH`. Cloudflare receives requests for the public pages FlarePlan reads. It receives no search parameters containing the query, requirement or project code.

## Choose the runtime

Use Node.js 22.18 or later. From the [source installation](../README.md#install), open a terminal in the checkout and run the following commands. The checked-out launchers run the local TypeScript source. Start the agent from a shell that has this `PATH`.

```sh
pnpm install --frozen-lockfile
export PATH="$PWD/plugin/scripts:$PATH"
PLUGIN_PACKAGE="$PWD"
command -v flareplan-mcp
flareplan --version
```

An npm package with the 0.4.0 native manifests also works. To use a published version in a separate prefix, run these commands and use the same plugin installation instructions below. Check that the requested version appears in the [published versions](https://www.npmjs.com/package/flareplan?activeTab=versions).

```sh
RUNTIME_DIR="$HOME/.local/share/flareplan-runtime"
npm install --prefix "$RUNTIME_DIR" --no-save flareplan@0.4.0
export PATH="$RUNTIME_DIR/node_modules/.bin:$PATH"
PLUGIN_PACKAGE="$RUNTIME_DIR/node_modules/flareplan"
flareplan --version
```

A graphical client needs the runtime on the path it inherits at startup. The manual MCP settings below also accept the absolute executable path printed by `command -v flareplan-mcp`.

## Register the native plugin

Use the instructions for your client, restart the session, and ask it to search for `r2` with FlarePlan. Product search and comparison need no Cloudflare credentials or initialized project.

### Codex

```sh
codex plugin marketplace add "$PLUGIN_PACKAGE"
codex plugin add flareplan@flareplan
codex plugin list
```

Codex reads FlarePlan's portable plugin manifest, skill and `mcp.json`. The registered public tools are `flareplan_products` and `flareplan_compare`. [Codex plugin packaging](https://developers.openai.com/plugins/build/plugins)

### Claude Code

```sh
claude plugin marketplace add "$PLUGIN_PACKAGE"
claude plugin install flareplan@flareplan
claude plugin list
```

The skill is `flareplan:flareplan`. Claude's optional hooks require a trusted project and a complete runtime alongside the plugin. For a detached Git marketplace copy, the skill and MCP remain available. To use the hooks, launch `claude --plugin-dir "$PLUGIN_PACKAGE/plugin"` against the complete checkout or installed package. [Claude plugin guide](../plugin/README.md)

### Grok Build

```sh
grok plugin install "$PLUGIN_PACKAGE/plugin" --trust
grok inspect --json
grok mcp list-tools flareplan
```

`--trust` approves the directory you supply. The inspection shows that the skill and MCP server came from the plugin. A manually configured MCP entry also named `flareplan` takes precedence. Give an intentional project-specific registration its own name, such as `flareplan-project`. [Grok plugin guide](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/09-plugins.md)

### Antigravity

```sh
agy plugin install "$PLUGIN_PACKAGE/plugin"
agy plugin list --json
```

Antigravity discovers the skill and the `flareplan` server from its native plugin configuration. Its tool caller uses server name `flareplan_flareplan`. Use the plugin list to inspect this installation. [Antigravity plugin guide](https://antigravity.google/docs/build-plugins/)

## Manual MCP registration

For an offline server, omit `--allow-network`. For decision records, add `--repo` followed by the absolute path to that project. Give it a distinct name if the plugin already supplies the public tools. The examples below register the public research server by itself.

### Codex CLI MCP

Register the server in your Codex configuration, then inspect the entry.

```sh
codex mcp add flareplan -- flareplan-mcp --allow-network
codex mcp get flareplan
```

Start a Codex session and open `/mcp` to inspect the tools. For a shared project configuration,
Codex also reads `.codex/config.toml` in a trusted project. [Codex MCP guide](https://developers.openai.com/codex/extend/mcp)

### Claude Code MCP

Run these commands in the project where you want to use FlarePlan. The local scope registers it for
your use in that project. The second command checks the server connection.

```sh
claude mcp add --transport stdio --scope local flareplan -- flareplan-mcp --allow-network
claude mcp get flareplan
```

Open `/mcp` inside Claude Code to inspect the tools. [Claude Code MCP guide](https://code.claude.com/docs/en/mcp)

### Grok Build MCP

From your trusted project, register the server in `.grok/config.toml`. The connectivity check and
tool listing both start the configured server.

```sh
grok mcp add --scope project flareplan -- flareplan-mcp --allow-network
grok mcp doctor flareplan
grok mcp list-tools flareplan
```

If Grok reports that the folder is untrusted, review the project configuration and trust the
folder in Grok before checking again. [Grok Build MCP guide](https://docs.grok.com/build/features/mcp-servers)

### Google Antigravity CLI MCP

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

In builds after the 0.4.0 tag, try `{"query":"prevent double booking"}`. An optional `catalog_hint` records
which capability FlarePlan inferred and when the packaged catalog entry was checked. Resolve each claim's
`condition_ref` and its facts' `url_ref` through `untrusted[].source`. The dates refer to the packaged evidence.
Read the linked sources to confirm their current scope. The hint can coexist with an empty `listing_matches`
or a live comparison that finds no matching excerpt.

A manually registered server starts offline with the bundled catalog. Append `--allow-network` to the server command
to fetch public Cloudflare sources. To check new announcements alongside product listings, pass
`{"query":"object storage","updates":true}` to `flareplan_products` on that server. Search terms are
matched locally.

For project work, append `--repo` and the absolute project directory to the server command. For
example, from the project root, the following command registers a project-specific Claude Code
entry with access to that project's FlarePlan state and to public Cloudflare sources.

```sh
claude mcp add --transport stdio --scope local flareplan-project -- flareplan-mcp --repo "$PWD" --allow-network
```

For a launch search, `flareplan_products` accepts `{"query":"packfiles","updates":true}`. Use `{"query":"control plane","archive":true}` to search beyond the recent feeds. Blog archive discovery follows the unprefixed English article paths. Publication terms match the source text, so use its product names or technical vocabulary. Each source shows up to five matching publications. Use its `next_offset` as `publication_offset` to see further matches for that query and page. To read another batch of Blog articles, pass its `archive.next_page` as `archive_page` with `archive: true` and reset `publication_offset` to zero. The server re-reads the official sources for each request. Inspect `primary_scan_limited`, the archive counters and any per-source issues before interpreting an empty page. Product fit remains a separate decision.

The server resolves `--repo` once and opens project files relative to that directory. If the
resolved path changes directories, the next project call reports an error. Changing a symlink
used at startup leaves the server attached to the selected checkout. Restart the server to
select the symlink's new destination or to use a checkout that moved. The shared CLI home still uses the host's `FLAREPLAN_HOME` setting.
Account snapshots and person-only approvals use the FlarePlan CLI.

## Verified client versions

The native checkout and package checks ran on macOS with Codex CLI 0.177.1 and 0.177.3, Claude Code 2.1.346, Grok Build 1.0.106, and Antigravity CLI 1.5.29 and 1.5.30. Isolated profiles loaded the shipped skill and called the plugin's MCP server. Each client received a successful product search with the exact `r2` listing ID. Codex also queried the Blog archive through its app-server tool API. Claude Code, Grok Build and Antigravity used a deterministic local model fixture to issue the request and observe the result.

The earlier 0.3.0 manual MCP checks exercised offline paging, product comparisons and recording a requirement in a pinned project on all four clients. [0.3.0 client check](https://github.com/ojungo69/flareplan/blob/v0.3.0/docs/mcp-clients.md#verified-client-versions)
