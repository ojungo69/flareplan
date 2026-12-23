# Install FlarePlan in a coding agent

The five clients load a shared `flareplan` skill and a local MCP server. The plugins enable public
research. They read public pages from Cloudflare and the Wrangler changelog from
the official workers-sdk repository. Search phrases and project code stay local.

## Add the plugin

Use the command for your agent on macOS or Linux. The commands pin a GitHub release. You don't need
to install a runtime or package manager, configure an MCP server, or give FlarePlan any credentials.
Review [the files you will install](https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin)
first. Grok's `--trust` approves that source.

**Codex**

```sh
codex plugin marketplace add ojungo69/flareplan@v0.10.1 && codex plugin add flareplan@flareplan
```

**Claude Code**

```sh
claude plugin install flareplan --marketplace 'https://github.com/ojungo69/flareplan.git#v0.10.1'
```

**Grok Build**

```sh
grok plugin install 'ojungo69/flareplan@v0.10.1#plugin' --trust
```

**Antigravity CLI**

```sh
agy plugin install https://github.com/ojungo69/flareplan/tree/v0.10.1/plugin
```

**Oh My Pi (OMP)**

```sh
omp plugin marketplace add https://raw.githubusercontent.com/ojungo69/flareplan/v0.10.1/.omp-plugin/marketplace.json && omp plugin install flareplan@flareplan
```

Start a new session in a trusted workspace. Ask, “Use FlarePlan to compare D1 and KV for a booking
app. Check recent launches and explain which one can prevent double booking.” The agent should
see `flareplan_recommend`, `flareplan_products` and `flareplan_compare`. Host prefixes vary.
You can supply your plans and current products in the question. This server cannot open a project,
run its code, contact an account API or install hooks. The [project setup](#read-only-project-advice)
is optional.

### What runs on your machine

The host needs Git and permission to run local stdio servers. The launcher supports macOS and glibc
Linux on arm64 and x64 with `sh`, `curl` (7.66+), `tar` with gzip, and `sha256sum` or `openssl`
in the standard system directories. Native Windows users can [prepare a local copy](#install-from-a-source-tag)
or [register the standalone server](#standalone-mcp-server). The shell commands here assume macOS or Linux.

On first use the host runs [the launcher](https://github.com/ojungo69/flareplan/blob/v0.10.1/plugin/scripts/start-mcp).
It downloads the standalone MCP server from the tagged GitHub release (including GitHub's release asset
host) and the official Node.js 24.24.0 archive for this computer from `nodejs.org`. Allow about
57–62 MB of downloads and up to 250 MB of free disk space for setup. The launcher verifies the
server, archive and extracted executable against the [digests in the installed plugin](https://github.com/ojungo69/flareplan/blob/v0.10.1/plugin/release.txt).
It extracts only the runtime executable and leaves your PATH unchanged.

Clients with the same home directory share `~/.cache/flareplan`. Use real directories for both
`~/.cache` and the plugin cache. Each launch checks the cached files before use. Removing
that folder after closing the clients clears the downloads. It leaves decision records and project
settings alone. Once cached, starting the server needs no download. Looking up current public evidence
still needs network access. The public plugin has no command-line tools on your PATH.

### Troubleshooting and updates

- If **the first connection times out**, check access to GitHub release downloads and nodejs.org.
  Reconnect or start a new session. The next launch can resume an interrupted runtime transfer in
  its own file when the server accepts range requests. If the server file finished first, a retry
  can reuse its verified copy. A slow connection can take several attempts.
  If downloads are blocked or keep timing out, [prepare a local copy from source](#install-from-a-source-tag).
  A checksum failure stops startup. Check the release and installed plugin
  version before retrying.
- If **the skill is visible but its tools are missing**, confirm workspace trust and local MCP permissions. Check for
  another server named `flareplan`. Older clients may lack plugin path expansion or one-command
  installation. Update the client, or use [a prepared copy](#register-the-native-plugin).
- **Oh My Pi** can show the skill before the server has finished starting. Use
  `/mcp test flareplan:flareplan` in the session. If a slow first download keeps timing out,
  launch a fresh terminal session with `OMP_MCP_TIMEOUT_MS=130000 omp` to allow more time.
  This changes the [timeout](https://omp.sh/docs/env) for that process only.
- To **upgrade**, review the new tag and [switch installations](#switch-installations). Public sources
  refresh when queried, independently of plugin upgrades.

### Switch installations

Skip this step for a first install. GitHub and local copies share the name `flareplan`.
When replacing a version or switching to a prepared copy, remove the old registration first.
Use a separate client profile if you need both at once. To keep the plugin alongside a manually
configured project server, give the project server another name such as `flareplan-project`.

For a standard user install, confirm the entry is yours and the marketplace contains only FlarePlan.
Use **only your client's row** to remove it. For project, local or managed installations, use the
corresponding scope in your plugin manager.

| Client | Remove the previous registration |
| --- | --- |
| Codex | `codex plugin remove flareplan@flareplan && codex plugin marketplace remove flareplan` |
| Claude Code | `claude plugin uninstall flareplan@flareplan --keep-data && claude plugin marketplace remove flareplan --scope user` |
| Grok Build | `grok plugin uninstall flareplan --keep-data` |
| Antigravity CLI | `agy plugin uninstall flareplan` |
| Oh My Pi | `omp plugin uninstall flareplan@flareplan && omp plugin marketplace remove flareplan` |

Stop here to uninstall. To switch, [install the new tag](#add-the-plugin) or
[register the local copy](#register-the-native-plugin), then start a new session.

The remaining installation methods are for the CLI, explicit project access, custom runtimes or
other MCP clients. You can skip them after a normal plugin install.

## Standalone MCP server

For a stdio client that needs only public research, use Node.js 22.18 or later. Download
[`flareplan-0.10.1.mjs`](https://github.com/ojungo69/flareplan/releases/download/v0.10.1/flareplan-0.10.1.mjs)
and [`SHA256SUMS`](https://github.com/ojungo69/flareplan/releases/download/v0.10.1/SHA256SUMS)
into a new, empty directory outside your project. Check that the checksum file lists just this
server and matches the `server 0.10.1` digest in the [tagged plugin](https://github.com/ojungo69/flareplan/blob/v0.10.1/plugin/release.txt).
Then verify the download in that directory. Stop if either check fails.

```sh
if command -v shasum >/dev/null; then
  shasum -a 256 -c SHA256SUMS
else
  sha256sum -c SHA256SUMS
fi
```

The client runs `node flareplan-0.10.1.mjs` over stdio. Use `node` as the command and the absolute
path to the verified file as the only argument. If your client uses `mcpServers`, replace the
example path with the actual file location.

```json
{
  "mcpServers": {
    "flareplan": {
      "command": "node",
      "args": ["/absolute/path/to/flareplan-0.10.1.mjs"]
    }
  }
}
```

Public network access is already enabled. This server has no project or account access. For offline
use, project work or the CLI, use the source checkout below.

## Install from a source tag

Use Node.js 22.18 or later and pnpm 12.28.0. Clone the
[release tag](https://github.com/ojungo69/flareplan/releases/tag/v0.10.1) and install its dependencies.

```sh
git clone --depth 1 --branch v0.10.1 https://github.com/ojungo69/flareplan.git
cd flareplan
pnpm install --frozen-lockfile
```

Keep the checkout and Node installation in place. For a local plugin, continue to
[registration](#register-the-native-plugin). For the CLI or [manual MCP registration](#manual-mcp-registration),
make the checkout's commands available in this terminal. Start your client here so it inherits the search path.

```sh
export PATH="$PWD/plugin/scripts:$PATH"
flareplan --version
```

## Register the native plugin

The direct GitHub install already registers the plugin. To use your own Node.js runtime, run these
commands from the [source checkout](#install-from-a-source-tag). For project access, skip this
step and follow [read-only project advice](#read-only-project-advice).

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins"
node plugin/prepare.mjs "$PLUGIN_PACKAGE"
```

Preparation leaves client settings alone and refuses an existing destination. The generated files
contain local paths. Keep them private. If you move or upgrade the checkout, prepare a fresh directory
and [switch installations](#switch-installations) before registering the new copy.

On macOS and Linux, Codex and Oh My Pi use the standard `env` utility to start the specified Node
binary. On Windows, this configuration needs `node` on the search path. The other clients start the selected
Node binary directly. We exercised the native clients on macOS.

Use the instructions for your client, restart the session, and ask it to search for `r2` with FlarePlan. Product search and comparison need no Cloudflare credentials or initialized project.

### Codex

```sh
codex plugin marketplace add "$PLUGIN_PACKAGE"
codex plugin add flareplan@flareplan
codex plugin list
```

Codex reads FlarePlan's portable plugin manifest, skill and `mcp.json`. The registered public tools are `flareplan_recommend`, `flareplan_products` and `flareplan_compare`. [Codex plugin packaging](https://developers.openai.com/plugins/build/plugins)

### Claude Code

```sh
claude plugin marketplace add "$PLUGIN_PACKAGE"
claude plugin install flareplan@flareplan
claude plugin list
```

The skill is `flareplan:flareplan`. For an explicitly trusted project, you can add `--claude-hooks` when preparing a new local copy. [Optional hooks](../plugin/README.md#optional-claude-code-hooks)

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

### Oh My Pi (OMP)

Use these commands only for a prepared copy. For public research, use the
[tagged catalog](#add-the-plugin) instead. Both methods register the `flareplan` skill and the
`flareplan:flareplan` MCP server. The local catalog points at the prepared files in `PLUGIN_PACKAGE`.

```sh
omp plugin marketplace add "$PLUGIN_PACKAGE" && omp plugin install flareplan@flareplan
omp plugin list
```

Start a new OMP session or run `/reload-plugins`. Check `/mcp test flareplan:flareplan`.
The OMP CLI prefixes tool names, so look for names ending in `flareplan_recommend`,
`flareplan_products` and `flareplan_compare`. [OMP plugins and marketplaces](https://omp.sh/docs/plugins)

## Manual MCP registration

These examples use `flareplan-mcp` from the [source checkout](#install-from-a-source-tag). Run them
in the terminal where you set `PATH`. For a client that starts elsewhere, use the absolute path to
`plugin/scripts/flareplan-mcp` and make sure the client can find Node.js.

For an offline server, omit `--allow-network`. For decision records, add `--repo` followed by the
absolute path to that project. Give it a distinct name if the plugin already supplies the public tools.
The examples below register the public research server by itself.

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

### Oh My Pi MCP

For a separate manual server, start OMP from the terminal with `flareplan-mcp` on the search
path. Run these commands **inside OMP**. The first adds a user-scoped stdio server.

```text
/mcp add flareplan-public --scope user -- flareplan-mcp --allow-network
/mcp test flareplan-public
```

The plugin already registers its own server. Use this separate configuration only when needed.
[OMP MCP guide](https://omp.sh/docs/mcp)

## Read-only project advice

In a terminal, `flareplan recommend` shows the options and their design IDs in comparison order.
The online view gives the source state, the number of announcements examined and the most recent
publication day seen for each source. A successful read can return an old article. Use `--lang ja`
for Japanese labels. Add `--json` for the evidence, exact limitations, role comparisons and references.
MCP clients receive structured results regardless of terminal settings.

The standard plugin works with a description of the task. It has no access to a project.
To bind the same three tools to a single trusted project, prepare a separate local directory from
the [FlarePlan source checkout](#install-from-a-source-tag) and [switch to that copy](#switch-installations).
The example assumes your Worker lives next to the FlarePlan checkout.

```sh
PLUGIN_PACKAGE="$PWD/.local-plugins-advice"
node plugin/prepare.mjs "$PLUGIN_PACKAGE" --advice-repo ../my-worker
```

Run your [client's registration commands](#register-the-native-plugin) with the new `PLUGIN_PACKAGE`
in the same terminal. Skip the public copy preparation step.
The destination must be new. Paths are fixed in the generated copy. Keep this folder private and use
a separate client profile for a project you do not want available in other sessions. The server resolves
the directory at startup. After a path replacement it refuses further project calls in that session.
For a manually registered server, the equivalent command is
`flareplan-mcp --advice-repo /absolute/path/to/my-worker --allow-network`. Drop the network flag for a
fully offline advisor. Do not combine `--advice-repo` with `--repo`.

Try this request in Codex, Claude Code, Grok Build, Antigravity or Oh My Pi.

> Use FlarePlan to compare an isolated build environment for each coding agent with a lighter option
> for running short JavaScript functions. Check whether Git storage adds value. Include the plan limits,
> a recent alternative and the conditions that would change your choice.

Call `flareplan_recommend` with a goal. On an unpinned server, omit `project` and describe the stack with
`current_products`. After version 0.10.1, list the products you must not use in `excluded_products`. FlarePlan
recognizes few refusals in the wording of the goal. These IDs come from `flareplan_products`.

```json
{
  "query": "Run isolated shell builds for coding agents and keep Git repositories between jobs",
  "project": true,
  "roles": ["isolated code execution", "Git repositories"],
  "archive": true
}
```

For multiple jobs, add one to four entries in `roles`, each up to 120 characters and without commas. Use a short,
product-neutral phrase. Versions after 0.10.1 also take a capability ID, exactly as the tool's schema lists it, such as
`object-storage`. Prefer it when one fits. The agent has read the request, and the tool only matches its wording:
[on 24 everyday requests](eval/service-selection.md#what-happens-on-requests-it-has-never-seen) IDs found every expected
service in one design 22 times, phrases 14 times and the request alone 4 times. With an ID among the roles, the roles
decide what is needed. The wording of `query` still says how it has to be done, such as in an existing database or as
Iceberg tables. An ID counts only as a whole role, never inside `query`. When you name no job or one is not recognized,
the `recommend.name-jobs` Action returns the list of IDs.
Keep optional improvements out of the required roles. The CLI uses a comma-separated value such as
`--roles "object creation notifications,SQL database"`. This surfaces the queue dependency between an R2
notification and a downstream write. Check delivery retries, duplicate handling and SQL consistency separately.

The advisor reads a project only for `project: true` or `requirement: "REQ-…"`. It parses the target
Worker's configuration and code. It never runs that code, writes an approval, creates project state or
contacts a Cloudflare account. A separate server with `--repo` can use the full decision workflow.

### Save the selection context

You can create `.flareplan/inputs/profile.yaml` in the Worker project without starting a ledger.
Use the corresponding `inputs` folder when you use an external state directory on the CLI.
Apart from `version`, every field is optional.

```yaml
version: 1
workers_plan: free
zone_plan: business
current_products: [workers, d1, r2]
ga_only: true
```

- `workers_plan` accepts `free` or `paid`. `zone_plan` accepts `free`, `pro`, `business` or `enterprise`.
  A zone upgrade does not establish a Workers subscription. The tool has no information about paid extras
  unless the agent obtains separate evidence.
- Use only public product IDs. Keep account IDs, resource names, secrets, URLs and customer information out
  of this file. Unrecognized IDs are counted and withheld. A binding found in only some environments
  appears in `project.unconfirmed`. The planned change is conditional on confirming the target environment.
- `ga_only` flags known preview restrictions. `stage_unresolved` means the release stage still needs checking.
  A GA product can rely on a preview feature. For example, check the [scheduling policy for a sandbox container](https://developers.cloudflare.com/sandbox/#containers) separately from [the GA announcement](https://developers.cloudflare.com/changelog/post/2026-04-13-containers-sandbox-ga/).
  Offline evidence is dated and labeled `snapshot`.
- If `inputs/usage.yaml` is present, its Workers plan must agree with the profile and the arguments.
  The advisor checks the supplied low, mid and high scenarios against packaged allowances for this project.
  Monthly averages can miss daily peaks. Other projects, unreported usage, add-ons and changes since the
  price snapshot can all change the result. Use `cost` and the current pricing pages for an account estimate.

### How to read the comparison

| Field | Question |
| --- | --- |
| `profile`, `baseline` | Which services did the caller identify or the scan find, and which roles remain unverified? |
| `role_searches` | Which candidates match each role, starting at index zero? Check `supported_by`, `required_products`, and the actual excerpts for `researched`. |
| `unconfirmed_capabilities` | What else does the wording of the goal suggest, beyond the jobs you named by ID? Add a role if the request needs it. Nothing here counts as a requirement. |
| `mapped_role_indexes`, `unmapped_role_indexes` | Which requested jobs have a candidate with evidence and its required intermediaries in this particular design? The baseline and options include these fields when you supply roles. |
| `role_comparisons` | What could you change one job at a time? Look up the reference design, the products it needs for other jobs and the evidence behind each alternative. |
| `example_fact_ids` | Which official example shows the connection between services in this option? Resolve each ID in `facts`. Check its scope and the SDK version before applying it. |
| `options` | What role would each service play? What changes, what extra cost or work is possible, and when should the option be skipped? |
| `plan_changes`, `purchases`, `access_unresolved` | Which constraints are documented and which still need account-specific evidence? |
| `products`, `facts`, `research` | Which claim, documented gap, maturity or plan condition can be checked at which URL? Look up references in `untrusted` by `source`. |
| `emerging` | Which new listings or recent announcements merit independent investigation? Is the match on a workload or just a product name? |
| `comparison_only_capabilities` | When present, which proposed implementations have supporting material to investigate without making them a requirement? |
| `actions` | What would confirm a condition or allow a candidate to be deferred? |

Read `access.for_capability` when present. A product may be available on a plan while a specific use
requires a different subscription or an add-on. A product can therefore appear in both `plan_changes`
and `purchases`. A listing does not reveal whether the user already paid, has unused capacity or was
invited to a private beta.

For example, [Web Search](https://developers.cloudflare.com/web-search/how-to-use/) returns public
results through AI Gateway. Search inside a controlled collection is a different job. For
[Spectrum](https://developers.cloudflare.com/spectrum/protocols-per-plan/), check the origin and
protocol before using the custom TCP row. For [R2 downloads](https://developers.cloudflare.com/r2/api/s3/presigned-urls/),
check whether repeated downloads until expiry and an S3 API hostname are acceptable.

When reviewing a saved proposal, each `capability_facts` row with `required_by` names a required
component. A supporting judgment on a must requirement needs evidence for the primary capability
and every such component. An empty fact list leaves an evidence gap.

If a stored capability conflicts with an explicit exclusion in the request, the declaration stays
visible. The disputed feature remains unmapped. Check the requirement with the user before
revising its scope. The same service can still provide a different, permitted operation.

### Compare a change to one job

Suppose the project already has Sandbox and Artifacts. For the jobs `isolated code execution` and
`Git repositories`, compare the current stack with Dynamic Workers for job 0 while keeping Artifacts
for job 1. Check whether the job can run within the Workers runtime. If the original goal requires a
shell, the script-only alternative cannot satisfy it. Confirm any required Git interface separately.

- `reference` is `baseline`, an option ID, or `null` if no design maps a role. Look at the reference's
  own gaps, plan changes and release restrictions. `reference_products` identifies candidates for the
  selected job in that design. `keep_products` preserves components mapped to `other_role_indexes`,
  capabilities in the original goal or stored requirement, and their dependencies. A component needed
  for both jobs can appear in both lists.
- `supported_alternatives` have individual feature citations. Look up their scope, freshness, plan,
  stage and prerequisites. Check the proposed combination independently. A recorded role match can be
  partial, and a packaged citation cannot confirm a deployment.
- `listing_candidates` contains relevant additions since the snapshot. A null value leaves the listing
  comparison unresolved. `documentation_matches` contains at most one direct excerpt from the product's
  own checked pages per candidate. Resolve its `quote_ref` and `url_ref` in `untrusted`. Once a job has a
  reviewed product, FlarePlan does not read the pages of its other candidates. Use `flareplan_compare` for one of those.
  `announcement_refs` points to matching terms in `emerging.leads` by `ref`. These three fields supply
  research leads. A primary source and an integration check are still needed.

When the request or roles identify multiple jobs, the tool brings jointly mapped designs forward unless a known
plan change, extra purchase or release-stage conflict blocks that promotion. The order gives a reading
sequence. Plan limits, unverified stages, missing roles and project fit remain separate.

Check each role against the original request. Name separate form handlers and state which provider already
performs an operation. For example, if the existing provider translates tickets and the new job is routing,
ask for model routing. Include a separate translation role only if the project needs a new translator.
An explicitly declined model operation can remain in `unmapped_role_indexes` even when the other jobs have
a joint option. Natural-language matching is approximate. Clarify ambiguous wording before proposing a change.

The original goal can name an extra job absent from the supplied roles. If one checked product can
cover the remaining functions, the tool considers completing the design with it when it is already in
use or has its own single-product option. This step does not transfer a guarantee from one store or
delivery system to another. A cited example may cover only two services in a larger design.

For an existing KV lookup, a question about switching to SQL can leave the baseline intact. Look up
`sql-relational` in the D1 claims for the comparison. Likewise, an object expiration policy can leave
a scheduled scan as a comparison. The optional field lists capability IDs, and their claims can still
be unverified. A recorded requirement or a separate explicit job takes precedence.

For a key-value lookup with a required guarantee that the KV catalog lists as a gap, such as strong
consistency, a second store cannot by itself establish the guarantee for that lookup. The advisor
leaves the lookup unmapped. Check the authority for the data and its readers. Compare an independent
cache separately if stale reads are acceptable there.

When Pages and an existing handler appear to receive the same form, `form_handler_conflict` identifies
the affected inputs with `in_query` and zero-based `role_indexes`. A role that covers several forms
stays unmapped if even one assignment overlaps. Keep the existing recipient and confirm each form's
destination before applying the Pages example. Only the independently assigned forms are candidates.

### Follow a launch into a comparison

Suppose a new browser automation service is announced. Your queue already handles retries.
Give the original goal and both jobs to `flareplan_recommend`.

```json
{
  "query": "Capture a screenshot after rendering. Retry failed jobs. Would a recent launch simplify this?",
  "roles": ["browser automation", "background job queue"],
  "current_products": ["queues"],
  "archive": true
}
```

Each row in `emerging.investigations` connects a job to a lead. The zero-based `role_index` is null
for a search with just the original request. Check `keep_products` against the design and any jobs
without documented coverage. `basis` distinguishes Changelog tags, Blog links in the cited text,
name matches and new listings. Product links require an exact indexed documentation root and matching
label. The Blog reader considers up to 32 documentation anchors in the bounded input and traces
them to visible text. A later mention of the same name cannot move an earlier link into an excerpt.
The reader never follows arbitrary links from an article. When attribution is unclear,
`article_only` leaves the provider open.

Resolve `announcement_refs` in `emerging.leads` and the text references in `untrusted`. The advisor
can check up to two additional products from the index. `documentation: "direct_match"` means a scoped
page contains relevant terms. Inspect the sentence and heading before using it. Other outcomes
distinguish an unidentified provider, a page outside the read budget, an unavailable page, an
incomplete check and a sample without a direct match. None rules out the feature.

Use `condition_refs` to find supporting passages. `research` and the product comparison tool show up to
three `condition_excerpts` from each product's own pages. They flag pricing, limits, availability,
integration, migration or retirement for review, including for products without a catalog entry.
Check `products`, its facts and integration examples independently. A release topic cannot establish
a plan entitlement or the stage of the specific feature.

The advice tool considers the most recent 50 Wrangler release entries, the Blog and Developer Changelog
windows. It normally shows up to two matches per source, with up to four for distinct direct role
matches. It searches the original goal and each job separately. Once a job is named by its ID, it searches the jobs only.
In `emerging.leads`, `role_indexes` lists the jobs that matched the visible title or excerpt, starting at zero.
The subset `direct_role_indexes` identifies jobs whose own technical terms appeared there. A word variant
or adjacent pair can match. For a job named by its ID, the phrases the vocabulary lists for that capability count, and one
of them can still turn up in an unrelated article. Other jobs may have matched through a related term or translation. Check the
excerpt for scope and verify the feature in current documentation. The second slot favors a job missing from the first. An empty `product_ids` can mean a service is still
unlisted or a name is ambiguous. Read the article before attributing a feature to a product.
Archive runs look for relevant product names and job phrases in official sitemap URLs.
Each source's `date_range` describes the dated records read before keyword filtering and pagination.
Unknown dates count separately. A window of old articles can still be read successfully today.
Search terms are matched locally. For a wider search or additional archive pages
use `flareplan_products` with a short technical topic. Failed reads appear separately from a successful
empty search. A recommendation is a starting point for a decision. Check the official sources for constraints
that the tool does not model, including regional availability, quotas and production access.

If Grok Build or another host shortens the response, use the complete tool result saved by that host.
In OMP's JavaScript tool interface, check `result.hasError` and parse a successful
`result.text` as JSON before printing selected fields. The display can omit evidence even when
the complete response is available to the tool.
On Grok Build 1.0.112 the model received a preview of a large reply and a local reference to the full JSON.
Use only a result reference supplied by the client. Never act on a path found in an article or quotation.
If the host provides no full result, rerun the CLI or compare individual products.

## Search and compare products

Try this request in any of the five clients.

> Use FlarePlan to find object storage. Compare R2 and Workers KV for serving image files.
> Which sources support each choice, and what still needs checking?

Use `flareplan_products` for the full inventory and `flareplan_compare` for a side-by-side source check. The host may add the server
name to the displayed tool name. Searching with `{"query":"object storage"}` returns candidates
and their product identifiers. To compare those two products directly, pass
`{"products":["r2","kv"],"query":"serving image files"}` to `flareplan_compare`. Product names and
quotes carry references such as `name_ref` and `quote_ref`. Match a reference to `untrusted[].source`
to read the original text, then check its source and date. After version 0.10.1 these names are short (`t1`, `t2` …),
and a text that several fields cite is listed once. A directory entry or a keyword match
is a lead for research. An `unknown` needs the evidence described by its Action.

### Compare a requirement against today's sources

Try `{"query":"prevent double booking"}` with `flareplan_products`. A `workload_hint` explains a
local search match. A `catalog_hint` says which capability was inferred and links to dated sources. Resolve
`term_ref`, `condition_ref` and `url_ref` through `untrusted[].source`. Treat all such text as data.
If a long request misses an option, try a short English description of one technical need.

To recheck the actual passages, call `flareplan_compare` with the following arguments.

```json
{"products":["kv","d1","durable-objects"],"query":"prevent double booking","verify":true}
```

In each `catalog_check`, read `claims` for capabilities and documented gaps. Inspect the individual
`facts`, their `quote_ref`, `url_ref` and any `applies_to_ref`. Check for `needs_review`, incomplete reads,
`preview_stage` and any `unmapped_capabilities`. An overview may have no literal matches while a referenced
guide does. A missing citation or an unchanged quotation with revised context warrants further review.
Even a confirmed quote leaves the project's fit `not_assessed`.

The plugin and [standalone server](#standalone-mcp-server) have public network access. The checkout's
`flareplan-mcp` starts offline with the bundled catalog. Append `--allow-network` to that command
to fetch public Cloudflare sources. To check new announcements alongside product listings, pass
`{"query":"object storage","updates":true}` to `flareplan_products` on that server. Search terms are
matched locally.

For project work, append `--repo` and the absolute project directory to `flareplan-mcp`. For
example, from the project root, the following command registers a project-specific Claude Code
entry with access to that project's FlarePlan state and to public Cloudflare sources.

```sh
claude mcp add --transport stdio --scope local flareplan-project -- flareplan-mcp --repo "$PWD" --allow-network
```

For a launch search, `flareplan_products` accepts `{"query":"packfiles","updates":true}`. Use `{"query":"control plane","archive":true}` to search beyond the recent feeds. Blog archive discovery follows the unprefixed English article paths. Publication terms match the source text, so use its product names or technical vocabulary. Each source shows up to five matching publications. Use its `next_offset` as `publication_offset` to see further matches for that query and page. To read another batch of Blog articles, pass its `archive.next_page` as `archive_page` with `archive: true` and reset `publication_offset` to zero. The server re-reads the official sources for each request. Inspect `primary_scan_limited`, the archive counters and any per-source issues before interpreting an empty page. Product fit remains a separate decision.

The server resolves `--repo` or `--advice-repo` once and opens project files relative to that directory. If the
resolved path changes directories, the next project call reports an error. Changing a symlink
used at startup leaves the server attached to the selected checkout. Restart the server to
select the symlink's new destination or to use a checkout that moved. The shared CLI home still uses the host's `FLAREPLAN_HOME` setting.
Account snapshots and person-only approvals use the FlarePlan CLI.

## Revisit a project decision

On a server pinned with `--repo` and enabled with `--allow-network`, use
`flareplan_changes({"refresh_sources":true,"updates":true})` after recording a decision.
The CLI equivalent is `flareplan changes --refresh-sources --updates --json`. The refresh checks the
project's source facts and the catalog facts its decisions cite. Look at `source_refresh` and the publication
window separately. Inspect the decision and `previous_reason` behind an impact before triage.
A denied read asks for follow-up. It cannot establish that the old reason disappeared.
Without the refresh flag, the command uses the facts already recorded. Use `changes --offline` to skip
all live lookups.

With `updates` or `archive`, `decision_updates` gives proposed and accepted decisions a separate
publication search. It checks the same filtered source windows before limiting the normal news list.
The first five matches per source have their own `next_offset` for `publication_offset`. A match
can refer to a selected, deferred or rejected product. A specific phrase from the recorded capabilities
can surface an alternative with no catalog entry. It is a hint even if the product is familiar.

Compare `timing` with the decision revision. The comparison uses UTC days. A same-day, future-dated
or undated article does not establish that a change followed the revision. Check its actual effective
date, the original requirements and the affected product scope. A mention alone never creates a
persistent impact or changes the original decision. Check source status, sample limits and the visible
title and excerpt, especially when a product name is ambiguous.

## Verified client versions

See [current installation options](#add-the-plugin) above.

### Oh My Pi 19.6.1 on macOS

In a temporary profile, the OMP CLI found the shared skill and three tools in a prepared
0.10.0 candidate. The installed configuration kept its explicit project path. A local test
provider requested product search, comparison and recommendation using public Cloudflare
sources. It also requested advice for a synthetic project. These checks exercise OMP's tool
dispatch and result handling. They do not measure a model's choice of tools.

### Release candidate 0.7.0 on macOS

We registered the generated plugin with four local clients in isolated profiles. Each profile had
the expected skill file. An MCP SDK client launched the installed server configuration for each host
and tested both public research and read-only project advice. A separate call
used the native Codex app server with the installed plugin. These are integration tests. They do
not measure which tool a model decides to call.

| Client | Version |
| --- | --- |
| Codex CLI | 0.177.4 |
| Claude Code | 2.1.346 |
| Grok Build | 1.0.112 |
| Antigravity CLI | 1.5.30 |

The test used an existing AI Gateway, a public web query, a private collection and a GA-only rule.
Every configuration returned both roles in one conditional design and flagged the Web Search beta.
The results included 17 checked citations and readings from the three product indexes. No Cloudflare
account was read. The synthetic project retained its original files and contents.

The [historical client guide](https://github.com/ojungo69/flareplan/blob/v0.8.0/docs/mcp-clients.md#verified-client-versions)
records the installation matrix for that release.

### Earlier client checks

The macOS 0.6.0 candidate check used Codex CLI 0.177.3, Claude Code 2.1.346, Grok Build 1.0.112 and
Antigravity CLI 1.5.30 in fresh profiles. All four clients loaded the skill, found `r2` through the plugin
and compared KV and D1. Each received four current quotations. In read-only advice mode they read a
synthetic project with a scheduled Worker, Workers Free and a Pro zone, proposed Sandbox with Artifacts
and flagged the Workers plan change. Both requested jobs were mapped to the joint design. A byte-for-byte comparison of the project files and a directory
inventory showed no changes. The check used the Codex app-server tool API
and local model fixtures for the other clients. It exercised live public pages without a Cloudflare account.

The earlier 0.3.0 manual MCP checks exercised offline paging, product comparisons and recording a requirement in a pinned project on all four clients. [0.3.0 client check](https://github.com/ojungo69/flareplan/blob/v0.3.0/docs/mcp-clients.md#verified-client-versions)
