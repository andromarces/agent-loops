# 0303. Flag a refused Copilot shell call from its denial event

## Status

partially-superseded

Partially superseded by [ADR 0316: Give a Copilot worker full permissions by default](0316-give-a-copilot-worker-full-permissions-by-default.md). Replaced: the restatements below that ADR 0035 decision 2 and ADR 0141 decision 1 stay in force and that a Copilot worker cannot rely on a shell command. In force: decisions 1 to 7 of this ADR (`shellDenied` denial-event matching, text fallback, shell tool classification, and advisory behavior), ADR 0035 decisions 3 and 4, the text match of decision 5 as a second source with its advisory limit, ADR 0141 decision 2, and the surviving parts of ADR 0141 decisions 3 and 4.

## Supersedes

This ADR partially supersedes
[ADR 0035](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md).
The replaced part is decision 5's rule that the match is on the denial text alone, with its statement that a stream which records the denial in a tool event and repeats no assistant text is not flagged. The denial event of the shell call is now a source beside the text match. The text match stays as a second source, so a model that quotes the denial text with no real denial is still flagged, and the flag stays advisory. ~~Decision 2 and~~ Decisions 3 and 4 stay in force, and ADR 0141 keeps its replacement of ~~decision 1~~ the no-allow-flag part of decision 1. Partially superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): ADR 0316 replaces the `--allow-all-tools` rejection of ADR 0035 decision 1 for a worker turn, ADR 0035 decision 2, ADR 0141 decision 1, the no-shell-rule part and the worker limitation of ADR 0141 decision 3, and the `--allow-all-tools` rejection of ADR 0141 decision 4; ADR 0035 decisions 3 and 4, the text match of decision 5 as a second source with its advisory limit, ADR 0141 decision 2, and the surviving parts of ADR 0141 decisions 3 and 4 stay in force.

The title of ADR 0035 claims more than the evidence shows. ~~A Copilot worker cannot rely on a shell command,~~ but a shell call can run or be refused. (Partially superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): an unattended Copilot worker passes `--allow-all`, though any deny rule, organization policy, or managed policy can still refuse a call.) The file keeps its number and title, because an ADR is not renamed.

## Date

2026-12-22

## Context

The Copilot adapter set `state.shellDenied` only when an assistant message held `Permission denied because no interactive user response was available` (`src/agents/copilot.mjs`). ADR 0035 decision 5 chose that text match because no recorded Copilot event stream showed how a denial is reported. Recorded streams now show it, in both the no-approval case and the rule case below.

Issue #2469. In the ADR 0141 probe of 2026-12-22, turn 1 and turn 2 each held one refused shell call. `permission.completed` held `result.kind` `denied-no-approval-rule-and-could-not-request-from-user`, and `tool.execution_complete` held `error.code` `denied`. The turn 2 envelope carried no `shellDenied`, because no assistant text repeated the denial. In turn 2 a direct shell redirect ran and wrote a file, so a shell call under `--allow-tool write` can run, and the title of ADR 0035 says more than the evidence shows.

(Historical probe context: [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md) replaces `--allow-tool write` with `--allow-all` on non-read-only Copilot turns.)

## Decision

1. **The denial event of the shell call sets the field.** The Copilot adapter reads `tool.execution_start` with `data.toolCallId` and `data.toolName`, and `tool.execution_complete` with `data.toolCallId`, `data.success`, and `data.error.code`. A completion with `success` false and `error.code` `denied` is matched to its own call by `toolCallId`, never by position or by proximity. A matching call that is a shell tool sets `state.shellDenied`. A `permission.requested` of kind `shell` can register a call with no start event.
2. **The text match stays as a fallback.** An assistant message that holds the denial text still sets the field, so an older CLI that reports the denial only in its text keeps its signal. One log warning covers a turn that has both sources, and its wording covers a refusal by a deny rule as well as one with no approval.
3. **The shell tools are named from evidence.** The tools that run or feed a command are `bash`, `powershell`, `shell`, `write_bash`, and `write_powershell`: a refusal of one sets the field. The session helpers `read_bash`, `list_bash`, `stop_bash`, `read_powershell`, `list_powershell`, and `stop_powershell` read, list, or stop a shell session and start no command, so a refusal of one sets no field, also when the stream marks that call as the shell permission kind.
4. **An unknown tool name is not a shell tool unless the permission request marks it.** A `permission.requested` whose `data.permissionRequest.kind` is `shell` registers that `toolCallId` as a shell call. Every other built-in tool, such as `view`, `apply_patch`, `rg`, `glob`, `web_search`, or `web_fetch`, is not a shell tool (ADR 0243).
5. **A malformed event never throws and never sets the field.** A start event with an absent or non-string `toolName` registers no call, also when `shellToolInfo` is an object. A start or completion with an absent or non-string `toolCallId` registers nothing, and a non-object `data`, `error`, or `permissionRequest` is ignored.
6. **A failed command that ran is not a denial.** A completion with `error.code` `failure` (a nonzero exit) sets no field, whatever the tool.
7. **The flag stays advisory, and the text is a fallback.** The field appears when the stream holds a refused shell call, or when an assistant message holds the denial text. The text source is a fallback, so a model that quotes the text with no refused shell call also sets the field. A turn with neither source carries no field. A denial does not fail the turn. The field name, its envelope, and its clearing between turns stay the same.

### Shell tool classification

| Built-in tool                                                                                                | Effect                                                    | Sets the field on a denial   | Evidence                                                             |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------- | ---------------------------- | -------------------------------------------------------------------- |
| `bash`, `powershell`, `shell`, `write_bash`, `write_powershell`                                              | Runs or feeds a command of the model's choice             | Yes                          | `powershell` in the local stream; the others in public tool evidence |
| `read_bash`, `list_bash`, `stop_bash`, `read_powershell`, `list_powershell`, `stop_powershell`               | Reads, lists, or stops a shell session; starts no command | No, also with a shell marker | Public tool evidence                                                 |
| Every other built-in name, for example `view`, `apply_patch`, `rg`, `glob`, `sql`, `web_search`, `web_fetch` | Not a shell tool (ADR 0243)                               | No                           | The local stream and ADR 0243                                        |
| An unknown tool name                                                                                         | Not a shell tool unless the permission request marks it   | Only with that mark          | Rule above                                                           |

The local stream showed `powershell` as its only shell tool. It showed no write companion and no session helper, so those names come from public tool evidence: ADR 0035 records a live `bash` capture, ADR 0243 lists `shell`, `read_powershell`, `list_powershell`, and `stop_powershell`, and the public Copilot CLI tool set names the rest. The refusal stream of the write companions was not observed.

## Evidence

### Event shapes

These fields come from recorded Copilot session streams on the probe host and from ADR 0035 and ADR 0141. Each field is read as observed.

- `tool.execution_start.data` holds `toolCallId`, `toolName`, `arguments`, `turnId`, `model`, and `toolTitle`. A shell call also holds `shellToolInfo`, with `hasWriteFileRedirection` and `possiblePaths`. The shell tool name was `powershell` on Windows, and other calls named `view`, `apply_patch`, `rg`, `glob`, `skill`, `web_search`, and `web_fetch`. ADR 0035 records `bash` on macOS.
- `permission.requested.data.permissionRequest` holds `kind`, `toolCallId`, and `intention`. Kind `shell` adds `shellType`, `fullCommandText`, `commands`, `commandSegments`, `possiblePaths`, `hasWriteFileRedirection`, and `canOfferSessionApproval`. Kind `read` adds `path`, and kind `url` adds `url`.
- `permission.completed.data` holds `requestId`, `toolCallId`, `result`, and `decisionSource`. `result.kind` was `denied-no-approval-rule-and-could-not-request-from-user` for a refusal with no approval rule.
- `tool.execution_complete.data` holds `toolCallId`, `success`, and `error` with `code` and `message` on a failure. A refusal with no approval rule held `error.code` `denied`. A refusal by the `--deny-tool shell` rule of ADR 0243 held `error.code` `denied` and its message named the rule that denied the call: ``Permission to run this tool was denied due to the following rules: `shell` ``. A tool that ran and failed held `error.code` `failure`.

### Live role dispatch probe

On 2026-12-22 the host was Windows 11, x64, with Node v27.0.0-alpha.0.4.0 and GitHub Copilot CLI 1.0.130-3 (`copilot --version`). A `role dispatch` init ran `src/cli.mjs` at `ef30d52c` in a disposable Git repository, with its own `AGENT_LOOP_RUNS_ROOT`, `--worker copilot`, and `--worker-model auto`. `GH_TOKEN` and `GITHUB_TOKEN` were unset for the probe process, and Copilot used its normal profile. The prompt asked for one shell command, `node --version`, and told the model not to repeat any refusal text.

- `tool.execution_start` named `powershell`, and `permission.requested` held kind `shell`.
- `permission.completed` held `result.kind` `denied-no-approval-rule-and-could-not-request-from-user`, and `tool.execution_complete` held `success` false and `error.code` `denied`. All four events held the same `toolCallId`.
- No assistant message held the denial text.
- The envelope held `"status": "ok"` and `"shellDenied": true`, and the state file `lastResult` held `shellDenied` true.

Two earlier attempts gave no envelope. With `GH_TOKEN` set to a classic token, Copilot exited with code 1 and `Classic Personal Access Tokens (ghp_) are not supported by Copilot.` With both variables unset and a new, empty `COPILOT_HOME`, it exited with code 1 and `No authentication information found.` The empty `COPILOT_HOME` hid the stored sign-in.

### Shell write companion probe (2026-12-25)

Earlier attempts were repeated because PowerShell escaping put an ESC byte in the `echo` prompt text, ADR 0303 described distinct runs as one session, and earlier evidence omitted checkout, OS, Node, `AGENT_LOOP_TEST_SLOT_LOG`, trust, `.github/lsp.json`, final file list, per-run model, and pre-turn Git-key captures.

Environment: Microsoft Windows NT 10.0.26320.0 (26H2, build 26320.10270, x64), Node `v27.0.0-alpha.0.5.0`, GitHub Copilot CLI `1.0.130-9` (`GitHub Copilot CLI 1.0.130-9.`), `git version 2.56.1.windows.1`, real provider, product checkout `commit 11837a7f9f4ed7c63459f76423946459ad949376` (clean: `git status --porcelain` empty). For each distinct run below: normal Copilot profile (`COPILOT_HOME` unset), `GH_TOKEN`, `GITHUB_TOKEN`, `COPILOT_ALLOW_ALL`, `AGENT_LOOP_SPAWNED_RUN`, and `AGENT_LOOP_TEST_SLOT_LOG` unset in child env, isolated `AGENT_LOOP_RUNS_ROOT` under `<scratch>`, `trustedFolders` check returned `trusted: false` (0 of 3 entries matched), `.github` and `.github/lsp.json` absent before and after, prompt written in UTF-8 with zero disallowed control characters.

- Separate run `item2-no-shell` (`--worker copilot --worker-model auto --worker-no-shell`, 2026-12-25T09:39:08.694Z to 2026-12-25T09:39:23.674Z, baseline model `gpt-6-luna`, exit 0): asked to invoke `write_powershell` (or `write_bash`) to send `echo WRITE-COMPANION-TEST` and not to call `powershell`. Envelope held `status: "ok"` and no `shellDenied`; zero tool calls occurred; final files `app.txt`. `session.tool_baseline` listed 34 tools: `powershell`, `read_powershell`, `stop_powershell`, `list_powershell`, `apply_patch`, `view`, `web_fetch`, `fetch_copilot_cli_documentation`, `search_code_subagent`, `lexical_code_search`, `semantic_code_search`, `skill`, `sql`, `session_store_sql`, `read_agent`, `list_agents`, `write_agent`, `image_generation`, `read_resource`, `rg`, `glob`, `task`, `github-mcp-server-get_copilot_space`, `github-mcp-server-get_file_contents`, `github-mcp-server-list_copilot_spaces`, `github-mcp-server-search_users`, `browser-use-list_browser`, `browser-use-list_tabs`, `browser-use-manage_tab`, `browser-use-manage_user_tab`, `browser-use-run_javascript`, `codegraph-codegraph_explore`, `computer-use-exec_js_reset`, `web_search`.
- Separate run `item1-no-shell` (`--worker-no-shell`, distinct session id, 2026-12-25T09:38:21.421Z to 2026-12-25T09:38:44.014Z, baseline model `gpt-6-luna`, 34 tools): shell-related names in `session.tool_baseline` were `powershell`, `read_powershell`, `list_powershell`, `stop_powershell`.
- Separate run `item1-control` (no opt-in flags, `--allow-all`, distinct session id, 2026-12-25T09:37:56.080Z to 2026-12-25T09:38:19.315Z, baseline model `gpt-6-luna`, 39 tools): shell-related names in `session.tool_baseline` were `powershell`, `read_powershell`, `list_powershell`, `stop_powershell`.
- Neither `write_powershell` nor `write_bash` appeared in `session.tool_baseline` in any of those three distinct runs, so no refused `write_powershell` or `write_bash` call could occur on Copilot CLI `1.0.130-9` on Windows.

## Consequences

- A parent sees a refused shell call in the result of the turn even when the assistant text does not repeat it.
- A shell permission request can register a call with no start event, so a truncated stream that keeps that request still flags its denial. A denial with no id, and a call that no start event and no shell permission request names, set no field.
- A model that quotes the denial text with no refused call is still flagged, because the text match stays.
- A refused session helper starts no command and is not flagged: `read_bash`, `list_bash`, and `stop_bash` never set the field, and `write_bash` sets it without a marker.
- The refusal stream of `write_bash` and `write_powershell` is not verified live.

## Alternatives

1. **Keep the text match only**: rejected. A refused shell call with no repeated text leaves the parent with no signal.
2. **Flag every failed completion of a shell tool**: rejected. A command that ran and exited nonzero is a failure, not a denial.
3. **Match the completion to the nearest start event**: rejected. Interleaved calls would flag the wrong tool.
4. **Fail the turn on a denial**: rejected. It charges a failed step and hides the edits that the turn made.

## Authors

Andro Marces

## Links

- [Issue #2469: Flag a refused Copilot shell call from its denial event and correct the claim of ADR 0035](https://github.com/andromarces/agent-loops/issues/2469)
- [Pull request #2473](https://github.com/andromarces/agent-loops/pull/2473)
- [ADR 0035](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md)
- [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md)
- [ADR 0243](0243-deny-the-shell-of-a-worker-turn-on-an-opt-in-run.md)
- Implementation: `streamRefusedShell`, `SHELL_COMMAND_TOOL_NAMES`, and `SHELL_SESSION_TOOL_NAMES` in `src/agents/copilot.mjs`, and tests in `tests/agents/copilot.test.mjs`. Documented in [Supported agents](../docs/reference/architecture.md#supported-agents).
- [ADR Index](README.md)
