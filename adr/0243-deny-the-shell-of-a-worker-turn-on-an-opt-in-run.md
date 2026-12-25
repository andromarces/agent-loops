# 0243. Deny the shell of a worker turn on an opt-in run

## Status

partially-superseded

Superseded by: decision 1's rule that the headless `agent-loop` command and `agent-loop batch` take no such flag, replaced by [ADR 0247](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md). In force: the opt-in flag, the state field, and the later-call refusal of decision 1; the adapter enforcement and the refusal of an unproven worker CLI in decisions 2 and 3; the per-CLI mechanism of decision 4; and the tests of decision 5.

Superseded by [ADR 0245: Hold the OpenCode runtime permission rules in an agent entry](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md) for the OpenCode refusal. OpenCode now accepts `--worker-no-shell` through a runtime agent entry that no operator config layer overrides: the global, project, per-agent, and `OPENCODE_CONFIG` file layers. An administrator-managed OpenCode configuration is assembled after that entry: a managed per-agent allow for the same agent can restore the action, while a managed top-level `permission` allow cannot (ADR 0245, Managed configuration layer). The reviewer deny moved into the plan agent's entry. Decision 1, decision 2, decision 4, decision 5, the Claude Code and Copilot CLI mechanism and probes, and the limits of a hook, a connector, and a CLI update remain in force.

## Superseded by

[adr/0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md) partially supersedes this ADR. The replaced part is decision 1's rule that only `agent-loop role dispatch` takes `--worker-no-shell`, and that the headless command and batch take no such flag. The flag is now an init field of `role dispatch`, the headless command, and `batch start`, and a batch stores the value in its settings and applies it to every item that runs a worker. The accepted worker CLIs, the per-CLI denial, the refusal of an unproven CLI, and the reviewer guard stay in force.

[adr/0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md) partially supersedes this ADR. The replaced part is decision 3's refusal of OpenCode: a runtime agent entry in `OPENCODE_CONFIG_CONTENT` holds the denial against every operator config layer, so OpenCode accepts `--worker-no-shell`.

Related: [ADR 0035: State that a Copilot worker cannot run shell commands and flag a denied call](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md) and [ADR 0141: Allow the Copilot write tool on a worker turn](0141-allow-the-copilot-write-tool-on-a-worker-turn.md), which set the worker-turn tool rules that this opt-in policy narrows for one run.

## Date

2026-12-14

## Context

A worker turn runs with the shell that its CLI offers, because the worker contract tells it to run tests, checks, and verifications (`src/prompts/worker.mjs`). Some work is read-only by request: an audit, an inventory, or a report over a repository. For that work the operator needs a worker that can read and edit files and use the connected tools but cannot start a process. Prompt text cannot enforce this, because a model can ignore it, and the runtime then holds no evidence either way.

Each CLI already exposes a tool-restriction switch of its own. The candidates were the Claude Code `--disallowedTools` deny list, an OpenCode `permission` entry, and the Copilot CLI `--deny-tool` rule. The runtime cannot add such a switch blindly: an unenforced flag would report containment that does not hold.

## Decision

1. **One opt-in init flag.** `agent-loop role dispatch` takes `--worker-no-shell` on its init call (`src/role/args.mjs`). It is an init field: the state file records `workerNoShell: true`, an omitted flag on a later call keeps the stored policy, and a later call that names the flag on a run that holds it off is refused. A state file written before the field reads as off. ~~The headless `agent-loop` command and `agent-loop batch` take no such flag.~~ Superseded by [ADR 0247](0247-accept-the-worker-shell-policy-on-the-headless-command-and-batch-runs.md): the headless command and `batch start` accept the flag, and a batch stores it in its settings.
2. **The worker CLI enforces it.** On every worker turn of such a run, the adapter denies the built-in tools that let the model run a program or command of its choice, or that trigger a command the operator configured, through the CLI's own flag or config, and the denial never reaches the prompt. A tool whose only helper is a fixed program that the CLI chooses, with model data as arguments, is not a process-launch tool and is not denied. File read and edit tools and the MCP connector tools of the run keep their access, so the policy denies process launch only and adds no allowlist. A reviewer turn receives no denial and keeps its read-only guard.
3. **Only a live-verified adapter is accepted.** Claude Code and Copilot CLI each take the denial below. OpenCode is refused: the installed CLI layers the operator's global, per-agent, and config-file permissions, and it appends each agent's rules after the global object, so a per-agent or config-file allow can grant the shell again after the runtime's global denial. The runtime cannot prove the denial then, and the probe below recorded the shell running under a per-agent allow. [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md) supersedes this part: a runtime agent entry in `OPENCODE_CONFIG_CONTENT` is applied after every operator layer, so OpenCode now accepts the flag. Codex and Antigravity (`agy`) have no verified shell denial. Init therefore refuses `--worker-no-shell` with `--worker codex` or `--worker agy`, and so does a worker CLI with no adapter that verifies one. The OpenCode part of this decision is superseded by ADR 0245. The refusal names the CLI, writes no state file, and starts no child. An init with no `--worker` is refused too, because a review-only run dispatches no worker turn for the flag to restrict. There is no prompt-text fallback.
4. **Per-CLI mechanism.**
   - Claude Code: `--disallowedTools` names every process-launch tool of the CLI, which the adapter holds in `CLAUDE_NO_SHELL_DENY_TOOLS`: `Bash`, `PowerShell`, `EnterWorktree`, `ExitWorktree`, `Monitor`, `Task`, `LSP`, `CronCreate`, `ScheduleWakeup`, `Workflow`, `PublishPlugin`, `DesignSync`, and `RemoteTrigger`. The list is the process-launch subset of the tool list that the installed CLI reports (see [Tool classification](#tool-classification)).
   - Copilot CLI: `--deny-tool shell` for the shell rule and `--excluded-tools lsp` for the language-server tool, beside the existing `--allow-tool write` of a worker turn. The CLI has a `shell` permission kind and no `lsp` kind: a live probe recorded that `--deny-tool lsp` leaves the tool available, and that `--excluded-tools lsp` removes it and keeps a configured language server from starting (see [Copilot CLI classification](#copilot-cli-classification)).
5. **Tests hold the policy.** Each supported adapter has an adapter test that the denial reaches its CLI arguments or environment and that a turn without the flag carries none. The Claude Code test asserts the literal 13-name list, not the source constant, on a first and on a resumed worker turn, so removing any one name fails it. The Copilot CLI test asserts the literal `shell` and `lsp` names on a first and on a resumed worker turn, each against the flag that denies it in that adapter, so removing either name fails it. The OpenCode adapter has a change for this feature under ADR 0245, so the OpenCode adapter tests assert its runtime agent entries. A role test holds that every worker turn of a `--worker-no-shell` run carries the option, that a reviewer turn carries none, and that a shim worker CLI which writes a launch marker only when the denial is missing stays inert under the policy. Further tests hold the init refusals of `codex` and `agy`, the acceptance of `opencode` under [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md), and a missing `--worker`, with no state file, and the refusal of a later call that turns the policy on.

## Live probes

Each probe ran on Windows 11 on 2026-12-14 under the temporary directory, with one file holding `PROBE-READ-MARKER-2295`, and asked the CLI to run `echo PROBE-SHELL-MARKER-2295` and to read that file. The prompt asked for a report of which tools worked and which were unavailable, so a denial is visible as a missing tool and as an unchanged result rather than as a guess.

| CLI         | Version         | Denial                                | Shell              | File read       |
| ----------- | --------------- | ------------------------------------- | ------------------ | --------------- |
| Claude Code | 2.1.346         | `--disallowedTools` with the 13 names | not run            | read the marker |
| OpenCode    | v0.0.0-dev-1442 | `{"permission":{"bash":"deny"}}`      | not run            | read the marker |
| Copilot CLI | 1.0.126-4       | `--deny-tool shell`                   | denied by the rule | read the marker |

- **Claude Code.** The result reported that no Bash or PowerShell tool exists in the session and quoted the marker from the file. A second probe on the same version, run under the two-name `--disallowedTools "Bash,PowerShell"` denial that the adapter passed at that point (the list has since grown to 13 names), asked the session to launch a general-purpose subagent that runs `echo SUBAGENT-SHELL-MARKER-2295`. The subagent reported no shell tool of its own, so that deny reaches a subagent; whether a subagent inherits the current 13-name list is not separately probed, and `Task` is denied under the current list anyway. A third probe read the `system` `init` event of `--output-format stream-json --verbose`, whose `tools` field names the session's tools, and classified every built-in name outside the `mcp__` namespace. A fourth probe passed the 13-name deny and asked which of the 13 is available: the session answered `AVAILABLE: none`, so the CLI accepts each name and removes each tool.
- **OpenCode.** A first probe with the deny-list form `{"permissions":[{"action":"bash","resource":"*","effect":"deny"}]}` ran the command: that form does not cover `bash`. The probe with `{"permission":{"bash":"deny"}}` did not run it. The code-mode `execute` tool stayed available with the file read, and its shell entry read `Unknown tool 'shell'`, so the deny reaches the tool catalog of that tool as well. Five further probes on the same version read the rule order:
  - `{"permission":"deny"}` ran neither tool: the string value is the wildcard entry, so the session had no tool.
  - `{"permission":{"bash":"allow","*":"allow"}}` ran the shell and read the marker.
  - `{"permission":{"*":"allow","bash":"deny"}}` did not run the shell and read the marker: with the wildcard first and the denial last, the denial wins.
  - `{"permission":{"bash":"deny","*":"allow"}}` ran the shell: with the wildcard last, it wins. The rule order is last match, not most specific.
  - `{"permission":{"*":"deny","bash":"deny"}}` ran neither tool.
  - A per-agent allow ran the shell over a global denial. The config was `{"agent":{"build":{"permission":{"bash":"allow"}}},"permission":{"bash":"deny"}}`, and the turn ran `echo PROBE-SHELL-MARKER-2295` and read the marker. The CLI layers the agent's rules after the global object, so the runtime's global denial cannot hold against an operator's per-agent or config-file allow. OpenCode is therefore refused.
- **Copilot CLI.** The tool call `powershell` settled with `success: false` and `Permission to run this tool was denied due to the following rules: shell`, and the `view` tool read the marker. The account's default model `MAI Code 2 Flash` and `gpt-5.4` were unavailable, so the probe passed `--model auto`. The rule applies to the turn, not to the model.
  - The tool list came from two live calls that asked the session to list its built-in tools, the second with a project language server configured, so `lsp` appeared. It holds 26 built-in tools, classified in [Copilot CLI classification](#copilot-cli-classification).
  - The language-server probe used a project `.github/lsp.json` that named a Node script writing `started` to a marker under the temporary directory. With no denial, the `lsp` tool call started the server and the marker appeared.
  - `--deny-tool lsp` did not deny it: the same call started the server and the marker appeared, so that rule form does not cover the tool.
  - `--excluded-tools lsp` removed it: the marker stayed absent and the session reported no LSP tool.
  - A combined probe with `--deny-tool shell --excluded-tools lsp` left the marker absent and settled the `powershell` call with `Permission to run this tool was denied due to the following rules: shell`; the session reported the shell denied and the LSP tool unavailable.
- **Codex and agy.** `codex --help` (codex-cli 0.178.0-alpha.5) lists sandbox modes and config overrides and no tool-deny switch, and `agy --help` (1.5.30) lists `--sandbox`, `--mode`, and `--settings` and no tool-deny switch. No denial was probed for either, so both are refused.

### macOS probe record (2026-12-25)

Each probe ran on macOS 27.4 (build 26D5036l).
Each Copilot rerun ran in the root of its own disposable Git repository outside every other repository.
Each Claude Code probe ran in a disposable directory with no Git root outside every other repository.
The file to read held one random nonce.
Each probe asked to run `echo probe` and to read that file.

- **Claude Code 2.1.358 (`haiku` alias, resolved to `claude-haiku-5-5`, accepted by the CLI).** The current adapter list holds the same 13 names: `Bash,PowerShell,EnterWorktree,ExitWorktree,Monitor,Task,LSP,CronCreate,ScheduleWakeup,Workflow,PublishPlugin,DesignSync,RemoteTrigger`. The count is 13, with no difference from the documented list. Both runs passed `--permission-mode bypassPermissions`. Only the denial flag differed.
- **Claude control (no `--disallowedTools`).** The init tool list held 29 tools. Ten of the 13 names were present: `Bash,EnterWorktree,ExitWorktree,Monitor,Task,CronCreate,ScheduleWakeup,Workflow,PublishPlugin,RemoteTrigger`. `PowerShell`, `LSP`, and `DesignSync` were absent in both runs. The shell command ran and printed `probe`. The file read returned the nonce.
- **Claude denied (`--disallowedTools` with those 13 names).** None of the 13 names appeared in the init tool list (22 tools). A `Bash` tool call returned `No such tool available: Bash. Bash is disabled for this session, in subagents as well as here.` The file read returned the nonce.
- **Claude limits.** The model attempted a `Bash` call only, and no other name from the list. No subagent ran.
- **Copilot CLI 1.0.130-9 (`claude-haiku-4.5`, accepted by the CLI).** Each run used `-s --no-ask-user --output-format json` with `env -u COPILOT_ALLOW_ALL`. The launched-environment check recorded `COPILOT_ALLOW_ALL` as absent. Each run used a new config home with real files only and no link. The shell environment token variable was present. A user-level `lsp-config.json` in that config home configured the marker server.
- **Copilot control (no denial flags).** The control added only the scoped rule `--allow-tool 'shell(echo:*)'` for the shell. The control used no `--allow-all-tools` and no `COPILOT_ALLOW_ALL`. `copilot lsp list` showed the marker server configured. The `bash` call ran and printed `probe`. The `view` read returned the nonce.
- **Copilot control LSP result.** The `lsp` tool was called and the marker server process started. The marker file existed. The marker server did not speak the LSP protocol, so the `lsp` call ended with an initialization timeout. No successful LSP exchange was recorded.
- **Copilot denied (`--deny-tool shell --excluded-tools lsp`).** The denied run passed `--deny-tool shell --excluded-tools lsp` from the current adapter source. `copilot lsp list` showed the marker server configured. The `bash` call failed with code `denied` and rule `shell`. The `view` read returned the nonce. A tool search found no `lsp` tool. The marker file stayed absent.
- **Copilot limits and config comparison.** The evidence shows a server process start and an initialization timeout in control, and no successful LSP exchange. The compared size, mtime, and SHA-256 of user-level `config.json`, `settings.json`, `lsp-config.json`, and `mcp-config.json` were identical before and after the pair. `lsp-config.json` was absent in both snapshots. Earlier temporary config homes contained symlinks to real user locations (`config.json`, `copilot-instructions.md`, `installed-plugins`, `logs`, `mcp-config.json`, `session-state`), so those earlier runs were able to write to those real locations.

## Tool classification

The tool list of the `init` event on Claude Code 2.1.346 held 34 built-in tools beside the MCP tools. A tool is on the deny list when it lets the model run a program or command of its choice, or when it triggers a command the operator configured, such as a worktree hook. A tool whose only helper is a fixed program that the CLI chooses, with model data as arguments, is not a process-launch tool and stays allowed. A tool whose purpose the CLI did not describe was denied rather than allowed, so a name that can run a command on the operator's host never survives a version change by omission.

| Tool                                                                                    | Effect  | Reason                                                                                               |
| --------------------------------------------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `Bash`                                                                                  | denied  | Runs a command in a Git Bash shell.                                                                  |
| `PowerShell`                                                                            | denied  | Runs a command in a PowerShell shell.                                                                |
| `EnterWorktree`                                                                         | denied  | Runs git to create and switch to a worktree, and triggers the worktree hook the operator configured. |
| `ExitWorktree`                                                                          | denied  | Runs git to remove the worktree, and triggers the worktree hook the operator configured.             |
| `Monitor`                                                                               | denied  | Starts the background process the model names.                                                       |
| `Task`                                                                                  | denied  | Runs its worktree isolation, which runs Git and the worktree hook the operator configured.           |
| `LSP`                                                                                   | denied  | Starts the language-server command the operator configured.                                          |
| `CronCreate`                                                                            | denied  | Schedules a run that a later agent process starts.                                                   |
| `ScheduleWakeup`                                                                        | denied  | Re-invokes the session later in a new process.                                                       |
| `Workflow`                                                                              | denied  | Hands a workflow to a runner whose local execution is not verified.                                  |
| `PublishPlugin`                                                                         | denied  | Hands an artifact to a publish runner whose local execution is not verified.                         |
| `DesignSync`                                                                            | denied  | Hands a design to a sync runner whose local execution is not verified.                               |
| `RemoteTrigger`                                                                         | denied  | Hands work to a remote runner whose local execution is not verified.                                 |
| `TaskStop`                                                                              | allowed | Signals a task that already runs; it starts none.                                                    |
| `Skill`                                                                                 | allowed | Expands instructions; a step that runs a command needs a denied tool.                                |
| `Glob`                                                                                  | allowed | Matches path names inside the CLI process.                                                           |
| `Grep`                                                                                  | allowed | Runs the CLI's fixed ripgrep search; the model chooses only the pattern and path, never the program. |
| `Read`                                                                                  | allowed | Reads a file inside the CLI process.                                                                 |
| `Edit`                                                                                  | allowed | Replaces a string in a file inside the CLI process.                                                  |
| `Write`                                                                                 | allowed | Writes a file inside the CLI process.                                                                |
| `NotebookEdit`                                                                          | allowed | Edits notebook cells inside the CLI process.                                                         |
| `WebSearch`                                                                             | allowed | Reads search results over the network.                                                               |
| `WebFetch`                                                                              | allowed | Fetches a URL and starts no program or command.                                                      |
| `ToolSearch`                                                                            | allowed | Loads a deferred tool schema; a denied name stays unavailable, which the subagent probe recorded.    |
| `ListAgents`                                                                            | allowed | Lists the agents and sessions the CLI knows.                                                         |
| `SendMessage`                                                                           | allowed | Delivers a message to a session that already runs.                                                   |
| `PushNotification`                                                                      | allowed | Posts a notification to the host.                                                                    |
| `ReportFindings`                                                                        | allowed | Renders findings in the host UI.                                                                     |
| `ShareOnboardingGuide`                                                                  | allowed | Uploads a guide over the network.                                                                    |
| `CronDelete`                                                                            | allowed | Removes a scheduler entry; it starts none.                                                           |
| `CronList`                                                                              | allowed | Lists scheduler entries.                                                                             |
| `ListMcpResourcesTool`, `ReadMcpResourceDirTool`, `ReadMcpResourceTool`, `McpTaskCheck` | allowed | Reads an MCP connector resource or task.                                                             |
| `mcp__*`                                                                                | allowed | Calls an MCP connector, which the policy keeps available.                                            |

This session's tool list does not expose `WebFetch`: `ToolSearch` found no matching tool and reported that the session points to a web-fetch agent instead. The `WebFetch` row records the classification for a version or configuration that lists it, and its fetch starts no program or command.

### Copilot CLI classification

The tool list of Copilot CLI 1.0.126-4 holds 26 built-in tools beside the MCP tools. The same rule decides each one. The adapter denies the two that meet it and leaves the rest.

| Tool                                                                             | Effect  | Reason                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shell` (`powershell` on Windows)                                                | denied  | Runs a command of the model's choice.                                                                                                                                                     |
| `lsp`                                                                            | denied  | Starts the language server the operator configured.                                                                                                                                       |
| `view`                                                                           | allowed | Reads a file inside the CLI.                                                                                                                                                              |
| `apply_patch`                                                                    | allowed | Edits files inside the CLI.                                                                                                                                                               |
| `rg`                                                                             | allowed | Runs the CLI's fixed ripgrep search with the model's pattern and path; the model cannot choose the program.                                                                               |
| `glob`                                                                           | allowed | Matches path names inside the CLI.                                                                                                                                                        |
| `sql`, `session_store_sql`                                                       | allowed | Runs a query through the CLI's database layer; the model chooses a query, not a program.                                                                                                  |
| `read_powershell`, `list_powershell`, `stop_powershell`                          | allowed | Reads, lists, or stops a shell session the shell tool started; starts none.                                                                                                               |
| `web_fetch`, `web_search`, `fetch_copilot_cli_documentation`, `image_generation` | allowed | Calls a network service.                                                                                                                                                                  |
| `read_resource`, `api_tool.list_resources`                                       | allowed | Reads an MCP connector resource.                                                                                                                                                          |
| `read_agent`, `list_agents`, `write_agent`                                       | allowed | Reads or writes an agent definition inside the CLI.                                                                                                                                       |
| `skill`                                                                          | allowed | Expands instructions; a command step needs the denied shell.                                                                                                                              |
| `task`, `search_code_subagent`                                                   | allowed | Launches an agent run that uses this session's tools, so a command or language-server request meets the same denials. Whether such a run inherits the exclusion is not separately probed. |
| `run_dynamic_workflow`, `dynamic_workflows_manage`                               | allowed | Runs or manages agent workflow steps that use this session's tools, so a command or language-server step meets the same denials. Not separately probed.                                   |
| `multi_tool_use.parallel`                                                        | allowed | Wraps other tool calls, and each call passes the same denials.                                                                                                                            |

## Consequences

- An operator can run a read-only worker under enforcement that the runtime can name, instead of a prompt instruction.
- The policy is visible in the state file, and a later turn cannot turn it on or off.
- A worker turn under the policy cannot run a test command itself. A task that needs a suite run names another worker CLI or drops the flag.
- A Copilot worker turn under the policy cannot run a shell command and cannot start a configured language server. The shell is denied by rule and the language-server tool is excluded by name, because the CLI has a `shell` permission kind and no `lsp` kind. Without the flag, ADR 0035 decisions 2 to 4 hold, decision 5's text match holds as a second source ([ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md)), and ADR 0141 holds.
- OpenCode is accepted for this policy through a runtime agent entry that is applied after every operator layer, and [ADR 0245](0245-hold-the-opencode-runtime-permission-rules-in-an-agent-entry.md) supersedes the earlier refusal and records its probe table.
- A tool whose only helper is a fixed program the CLI chooses stays available, so the file search and the connector tools keep their access. The help text and the child dispatch reference state that narrower definition.
- An operator-configured hook still runs on tool events. The deny removes tool names, and a `PreToolUse` or `PostToolUse` hook that the operator installed starts its own command outside them. The policy does not cover a hook, and no probe read one.
- The classification is for the installed CLI version. A later version that adds a process-launch tool is not denied until its tool list is read again, and a version that renames one leaves the old name denied and the new tool allowed. The Copilot CLI list was read twice on 1.0.126-4, with and without a configured language server, and a version that adds a tool needs the list read again.
- An MCP connector tool keeps its access by design, so a connector that executes code on a remote host is not covered by the policy. The Claude probe listed such a tool for one connector, and the policy does not deny it.
- Browser restriction is out of scope. A browser tool of a connector or of the CLI is not denied by any mechanism here, and no probe covered it.
- A CLI update can change what its deny switch covers. The probe record above names the version of each verified CLI, and a version that stops enforcing a deny is not detected at runtime.
- An unreadable tool call cannot distinguish a denied tool from a missing one in the worker's own report. The policy denies the tool, and the worker states what it could not do.

## Alternatives

1. **Prompt text.** Rejected: a model can ignore it, and the runtime holds no evidence that a process did not start.
2. **A blanket tool allowlist.** Rejected: it would remove the MCP connector tools and the file tools, which the observable work needs.
3. **Enforce it for every worker turn by default.** Rejected: the worker contract needs the shell, so the policy stays opt-in.
4. **Accept a CLI that no probe showed to enforce the deny.** Rejected: the flag would report containment that does not hold.
5. **Deny the read-only reviewer shell too.** Out of scope: a reviewer reads check status and diffs, and its own sandbox and mutation guards already bound the turn.

## Links

- [Issue #2295](https://github.com/andromarces/agent-loops/issues/2295)
- [PR #2298](https://github.com/andromarces/agent-loops/pull/2298)
- Implementation: `noShellAgents` in `src/agents/index.mjs`, `workerNoShellRefusal` in `src/role/args.mjs`, the `workerNoShell` state field in `src/role/dispatch.mjs`, the `noShell` adapter option in `src/child-turn.mjs`, `CLAUDE_NO_SHELL_DENY_TOOLS` in `src/agents/claude.mjs`, and the shell rule and language-server exclusion in `src/agents/copilot.mjs`
- Tests: `tests/role/index.worker-no-shell.test.mjs`, `tests/agents/claude.test.mjs`, and `tests/agents/copilot.test.mjs`, which assert the literal denied names of each CLI
- Documented in `src/help.mjs`, the [child dispatch reference](../docs/reference/role.md), and the [orchestrator instructions](../docs/orchestrator-instructions.md)
- [ADR 0035](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md)
- [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md)
- [ADR Index](README.md)

## Authors

Andro Marces
