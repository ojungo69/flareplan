# Claude Code hook semantics that the FlarePlan hooks rely on

- Retrieved: 2026-12-07 (JST; 2026-12-06T18:17Z), Claude Code 2.1.337 installed locally.
- How: each page's Markdown copy (the page URL plus `.md`, which the docs site serves) was downloaded with `curl`,
  so the quotes below are the docs' own text, character for character. Every quote was then checked mechanically
  against those copies (`grep -F`). Four of them (plain stdout as context, the `timeout` row, the exit-2 rows for
  `PostToolUse` and `SessionStart`, the matcher row) were also read back through WebFetch from the HTML page and
  match.
- Pages:
  - hooks: https://code.claude.com/docs/en/hooks (Markdown: https://code.claude.com/docs/en/hooks.md)
  - plugins reference: https://code.claude.com/docs/en/plugins-reference redirects to
    https://code.claude.com/docs/en/plugins/manifest-reference (Markdown: …/plugins/manifest-reference.md)
  - plugin components: https://code.claude.com/docs/en/plugins/components (Markdown: …/plugins/components.md)
  - plugin CLI: https://code.claude.com/docs/en/plugins/cli-reference (Markdown: …/plugins/cli-reference.md)
- Only what is quoted here is relied on. Anything else about hooks is treated as unknown.

## 1. Where a plugin's hooks live, and their shape

> Save the plugin's hooks in `hooks/hooks.json` at the plugin root, under a top-level `"hooks"` key, in the same shape as the `hooks` object in `settings.json`.

Source: plugins/components.

> A hooks file wraps the event map in a top-level `"hooks"` key, the shape [`hooks/hooks.json`](https://code.claude.com/docs/en/plugins/components#hooks) uses. A file that contains only the event map, without that wrapper, fails to load.

Source: plugins/manifest-reference.

> 1. Choose a [hook event](#hook-events) to respond to, like `PreToolUse` or `Stop`
> 2. Add a [matcher group](#matcher-patterns) to filter when it fires, like "for the Bash tool"
> 3. Define one or more [hook handlers](#hook-handler-fields) to run when matched

Source: hooks.

> A plugin's hooks don't wait for one of the plugin's skills or commands to be used. Claude Code registers them when a session loads the plugin, and they fire on their events from then on.

Source: plugins/components. So the hooks fire in every repository while the plugin is enabled; FlarePlan's own
gate (`flareplan trust`) decides whether they do anything.

## 2. `${CLAUDE_PLUGIN_ROOT}` and running a script by path

> | `${CLAUDE_PLUGIN_ROOT}` | Absolute path of the plugin's installed version | Scripts, binaries, and config files bundled with the plugin |

> | Hook commands | Anywhere in `command` and `args` | `CLAUDE_PLUGIN_ROOT`, `CLAUDE_PLUGIN_DATA`, `CLAUDE_PROJECT_DIR`, and `CLAUDE_PLUGIN_OPTION_<KEY>` |

Source: plugins/manifest-reference.

> **Exec form** runs when `args` is present. Claude Code resolves `command` as an executable on `PATH` and spawns it directly with `args` as the argument vector. There is no shell, so each `args` element is one argument exactly as written, and path placeholders like `${CLAUDE_PLUGIN_ROOT}` are substituted into `command` and into each `args` element as plain strings.

> Prefer [exec form](#exec-form-and-shell-form) for any hook that references a path placeholder.

Source: hooks. The hooks page's plugin example uses exactly this form:

> "command": "${CLAUDE_PLUGIN_ROOT}/scripts/format.sh",

Source: hooks.

## 3. SessionStart: matchers, and how output becomes context

> | `SessionStart` | how the session started | `startup`, `resume`, `clear`, `compact`, `fork` |

> | `"*"`, `""`, or omitted | Match all | fires on every occurrence of the event |

> Only `type: "command"` and `type: "mcp_tool"` hooks are supported.

> After you start a terminal session or run `/clear` in one, Claude Code sends your prompt once the [synchronous](#run-hooks-in-the-background) SessionStart hooks finish, so Claude has their context.

Source: hooks. A slow SessionStart hook delays the first prompt, so it gets a short timeout and an internal deadline.

> * **`UserPromptSubmit`, `UserPromptExpansion`, `SessionStart`, and `PostModelSwitch`**: Claude Code adds plain-text stdout as context that Claude can see and act on. It doesn't add stdout it failed to parse.

> Return `additionalContext` inside `hookSpecificOutput` alongside the event name:

> | `additionalContext` | String added to Claude's context at the start of the conversation, before the first prompt. See [Add context for Claude](#add-context-for-claude) for how the text is delivered and what to put in it |

Source: hooks. `PostToolUse` is not in the list of events whose plain stdout becomes context, so both hooks print
one `hookSpecificOutput.additionalContext` JSON object.

> Print nothing but the JSON object to stdout.

> Write the text as factual statements rather than imperative system instructions.

> A hook's `additionalContext`, `systemMessage`, and `initialUserMessage` strings, and its plain stdout, are capped at 10,000 characters:

Source: hooks. The FlarePlan texts lead with the fact (which decision depends on the file) and stay far below the
cap.

## 4. PostToolUse: matcher syntax and the stdin fields

> | Only letters, digits, `_`, `-`, spaces, `,`, and `\|` | Exact string, or list of exact strings separated by `\|` or `,` with optional surrounding whitespace | `Bash` matches the Bash tool, and on `PreToolUse` and `PermissionRequest` also [Monitor commands](#match-monitor-commands); `Edit\|Write` and `Edit, Write` each match either tool exactly; `code-reviewer` matches only that agent type |

> | `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `PermissionDenied` | tool name | `Bash`, `Edit\|Write`, `mcp__.*` |

> Matches on tool name, same values as PreToolUse.

> | `cwd` | Current working directory when the hook is invoked |

> * **`cwd` follows Claude**: the `cwd` field in the hook's [input JSON](#common-input-fields) is the worktree root after Claude enters a worktree, and the new directory after Claude runs `cd`.

> The input includes both `tool_input`, the arguments sent to the tool, and `tool_response`, the result it returned.

> | `file_path` | string | `"/path/to/file.txt"` | Absolute path to the file to write |

> | `file_path` | string | `"/path/to/file.txt"` | Absolute path to the file to edit |

> | `additionalContext` | String added to Claude's context alongside the tool result. See [Add context for Claude](#add-context-for-claude) |

> Claude Code doesn't run a `PostToolUse` hook matching `Edit|Write` when a `Bash` command or a process outside Claude Code rewrites the same file.

Source: hooks. Because `cwd` can be a sub-directory, the hook looks upward from it for `.flareplan/flareplan.yaml`.
Because the stdin JSON carries Write's `content` and the tool's response, its size cap is in megabytes. An edit
made through Bash is not seen; `flareplan check` still finds it.

The hook reads no `tool_name` field: the `Edit|Write` matcher in the Claude hook configuration (now `plugin/hooks/claude.json`) (the matcher quotes above) already
selects the tools, so the hook reads only `hook_event_name`, `cwd` and `tool_input.file_path`.

`MultiEdit` does not occur in any of the four pages above (0 matches each). The spec named it; the hook uses the
documented matcher `Edit|Write` instead.

## 5. The `timeout` field and its default

> | `timeout` | no | Seconds before canceling. Claude Code doesn't enforce it on a command hook you run with [`async: true`](#run-hooks-in-the-background). Defaults: 600 for `command`, `http`, and `mcp_tool`; 30 for `prompt`; 60 for `agent`. Claude Code lowers the default to 30 on [`UserPromptSubmit`](#userpromptsubmit), [`PreModelSwitch`](#premodelswitch), and [`PostModelSwitch`](#postmodelswitch), and to 10 on [`MessageDisplay`](#messagedisplay). [`SessionEnd`](#sessionend) hooks share a 1.5-second budget; if your settings set a longer per-hook `timeout`, Claude Code raises the budget to match, up to 60 seconds |

> Apart from a command hook you run with [`async: true`](#run-hooks-in-the-background), Claude Code cancels a `command`, `http`, or `mcp_tool` hook that reaches its [`timeout`](#common-fields), discarding the hook's output, so on most events a timed-out hook renders no decision.

Source: hooks. The default for a command hook is 600 seconds, so both FlarePlan hooks set `"timeout": 10`, and the
hook gives up on its own 2 seconds earlier and exits 0 with no output. How Claude Code cancels a hook (which
signal, whether child processes are reached) is not documented; nothing relies on it.

> If you don't redirect them, a hook that isn't [async](#run-hooks-in-the-background) takes up to 10 seconds to finish after its own process exits.

Source: hooks. The code scanner's child processes read and write their own pipes and drop stderr; they never hold
the hook's stdout or stderr.

## 6. Exit codes: which ones block

> * **Success**: your hook exits 0. Claude Code applies any [JSON output](#json-output) fields your hook printed, and the action goes ahead unless those fields block or deny it.

> * **Blocking error**: your hook exits 2. On [events that can block](#exit-code-2-behavior-per-event), Claude Code stops the action.

> * **Non-blocking error**: your hook exits with any other code, or fails in some other way, such as failing to start or printing invalid JSON.

> | `PostToolUse` | No | Shows stderr to Claude; the tool already ran |

> | `SessionStart` | No | Shows stderr to user only |

> If a `SessionStart`, `SubagentStart`, or `PostModelSwitch` hook exits with code 2, the session or subagent proceeds.

> | [Plain text](#exit-code-0), or nothing | Success | Blocking error. Your stderr is the reason | Non-blocking error |

> Claude never sees stderr from a hook that exits 0.

> On most events, when a hook fails or times out, Claude Code still carries out the action.

Source: hooks. Neither event can be blocked, but a non-zero exit still shows a failure notice and exit 2 on
`PostToolUse` shows stderr to Claude. The hooks therefore always exit 0, drop stderr, and print either nothing or
one JSON object.

## 7. Turning hooks off

> To temporarily disable all hooks without removing them, set `"disableAllHooks": true` in your settings file.

> There is no way to disable an individual hook while keeping it in the configuration.

Source: hooks.

> Disable a plugin without uninstalling it.

> claude plugin disable [plugin] [options]

Source: plugins/cli-reference. FlarePlan's own off switch is trust: the hooks act only in a repository whose
`.flareplan/flareplan.yaml` still has the digest that `flareplan trust` recorded in `~/.flareplan/config.json`.

## 8. Other facts used

> Hooks from settings files, managed policy settings, and plugins also run inside [subagents](https://code.claude.com/docs/en/sub-agents.md).

> On macOS and Linux, command hooks run in their own session without a controlling terminal.

Source: hooks. A hook can therefore never pass `flareplan trust`, which requires a terminal.
