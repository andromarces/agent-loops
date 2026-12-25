# 0035. State that a Copilot worker cannot run shell commands and flag a denied call

## Status

partially-superseded

Decision 1 is replaced by [ADR 0141: Allow the Copilot write tool on a worker turn](0141-allow-the-copilot-write-tool-on-a-worker-turn.md), which passes `--allow-tool write` on a non-read-only Copilot turn. Decisions 2 to 4 hold. ADR 0141 records the live probe. (ADR 0141 replaced the no-allow-flag part of decision 1 for a worker turn and kept its `--allow-all-tools` rejection. Partially superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a non-read-only Copilot turn passes `--allow-all`, replacing the `--allow-all-tools` rejection of decision 1, ADR 0141's `--allow-tool write`, and decision 2 here; decisions 3 and 4 remain in force.)

Decision 5's text-only match is partially superseded by [ADR 0303: Flag a refused Copilot shell call from its denial event](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md). The denial event of the shell call is now a source, and the text match stays as a second source. Decision 5's text match and its advisory limit hold. ADR 0303 states that the title of this ADR claims more than the evidence shows: ~~a Copilot worker cannot rely on a shell command,~~ and a call can run or be refused. (Partially superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): an unattended Copilot worker passes `--allow-all`; any deny rule, organization policy, or managed policy can still refuse a call.)

The `--allow-all-tools` rejection of decision 1 for a worker turn, decision 2 (the rule that a Copilot worker cannot rely on a shell command and the parent must run validation or choose another worker CLI), and the matching Consequences and Alternatives statements are partially superseded by [ADR 0316: Give a Copilot worker full permissions by default](0316-give-a-copilot-worker-full-permissions-by-default.md), which passes `--allow-all` on every non-read-only Copilot turn. (ADR 0141 replaced only the no-allow-flag part of decision 1.) In force: decision 3 (flagging `shellDenied` without failing the turn and clearing it between turns), decision 4 (worker and reviewer coverage, orchestrator excluded), and the text match of decision 5 as a second source with its advisory limit as amended by ADR 0303.

## Date

2026-10-10

## Context

The worker contract tells a worker to run tests, checks, and verifications (`src/prompts/worker.mjs`). A Copilot worker turn passes `--session-id <id> -s --no-ask-user --output-format json` and no allow flag (`src/agents/copilot.mjs`). Under these flags Copilot can refuse a shell call with `Permission denied because no interactive user response was available.` Issue #713 ([Supported agents](../docs/reference/architecture.md#supported-agents)) recorded two live worker turns on GitHub Copilot CLI 1.0.96-2 (macOS 27.2) where `bash <script path> <args>` was refused and did not run. The first turn returned `status: ok` with `report: null` and the denial text in `raw`. [Closing block recovery](../docs/reference/architecture.md#closing-block-recovery) records the same refusal for the async shell under `--no-ask-user` alone. [Denial probe (issue #432)](../docs/reference/reviewer-safety.md#denial-probe-issue-432) records a mixed result (some commands ran, some refused) for the exact runtime arguments, which it calls a Copilot default.

(Historical context: [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md) replaces the no-allow-flag invocation on non-read-only Copilot turns with `--allow-all`.)

The issue left three options open: pass a scoped allow flag, document that a Copilot worker cannot run arbitrary shell commands, or fail the turn when a shell call is denied.

## Decision

1. ~~The adapter passes no allow flag.~~ ~~`--allow-all-tools` is rejected as broader than the issue needs.~~ The scoped `--allow-tool 'shell(<command>)'` form ran one command under the runtime arguments in the live check below. It needs one pattern per validation command, and the runtime cannot know the validation commands of each project. (ADR 0141 superseded the no-allow-flag part for a worker turn and kept the `--allow-all-tools` rejection. ADR 0316 supersedes the `--allow-all-tools` rejection for a worker turn and replaces ADR 0141's `--allow-tool write` with `--allow-all` on non-read-only Copilot turns.)
2. ~~The worker contract and the reference docs state that a Copilot worker turn cannot rely on a shell command: Copilot can refuse it, and the refusal is a Copilot default that the adapter does not change. The parent must run the validation itself, or choose another worker CLI, when the task needs a command run.~~ Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): an unattended Copilot worker runs with `--allow-all` and no approval; any deny rule, organization policy, or managed policy can still refuse a call.
3. A denied shell call does not fail the turn. A turn can finish useful edits and report the refusal, and a failed turn would charge a retry. Instead, the Copilot adapter sets `state.shellDenied` when the text of any assistant message of the turn holds `Permission denied because no interactive user response was available`. `runChild` moves the flag to the result and clears it from the role state. The `role dispatch` envelope of the turn carries `"shellDenied": true`, and so does the headless result prompt (`resultPrompt` in `src/prompts/orchestrator.mjs`), so a headless parent holds what an interactive parent reads. ~~A turn with no match carries no field.~~ Superseded by [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md): a turn with neither a refused shell call nor the denial text carries no field. Each turn clears the flag before its CLI call, so a later turn with neither source carries none ([ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md)).
4. The flag covers the worker and the reviewer, the two child turns that return a result. A reviewer is read-only, but a refused shell call hides a check it claims to have read, such as `gh pr checks`, so the parent needs the same signal. An orchestrator turn returns no result to carry the flag, so the runtime clears the flag from the orchestrator state after the turn and reports nothing for it.
5. ~~The match is on the denial text, not on an event type, because no recorded Copilot event stream shows how a denial is reported. A stream that records the denial in a tool event with no matching assistant text is not flagged, and~~ a model that quotes the text with no real denial is flagged. Superseded by [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md): the denial event of a shell call is matched by tool call id, and the text match stays as a second source. The flag is advisory, as `prChecks` is.

## Consequences

- A parent can see a denied shell call in the result of the turn without reading `raw`.
- A headless parent and an interactive parent see the same field on a worker or reviewer turn.
- ~~The flag misses a denial that the model does not repeat in its text (decision 5). Matching on a tool event needs a live capture of the denial stream.~~ Superseded by [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md): the denial event of a shell call is matched, so a denial that the text does not repeat is flagged.
- A worker prompt that asks for a validation command can still go unmet on Copilot. The parent decides what to do with the flag. (Partially superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a non-read-only Copilot turn passes `--allow-all`, so a call is no longer refused for lack of approval; any deny rule, organization policy, or managed policy can still refuse a call.)
- The orchestrator already treats `copilot` as unable to run `role wait-checks` for the same reason (`src/prompts/orchestrator.mjs`).

### Scoped allow flag check (issue #710)

The host was Windows 11 Pro (10.0.26220), Node v26.8.1, and GitHub Copilot CLI 1.0.100-1.
Each probe ran in a scratch directory under the temporary directory, with the prompt on standard input.
The arguments were the runtime arguments `-s --no-ask-user --output-format json` and a new `--session-id`.
The prompt asked for one shell command and for only its output.

- Without an allow flag, `node --version` was refused with `Permission denied because no interactive user response was available`.
- With `--allow-tool 'shell(node)'`, `node --version` ran and returned `v26.8.1`.
- With the same flag, `git --version` was refused with the same denial text. No other command or pattern was tried.

Exit code of every Copilot call was 0.
The flag form works for one named command. Decision 1 stays, because the adapter still cannot know the validation commands of a task. This check changes no decision, so no new ADR is needed.

### Shell denial event stream (issue #710)

The host was macOS 27.2 (arm64), Node v27.0.0-alpha.0.0.0, and GitHub Copilot CLI 1.0.106-2. The probe ran in a scratch directory under the temporary directory. The call passed the runtime arguments directly, because the adapter envelope holds no event stream. The arguments were the runtime arguments `--session-id <new uuid> -s --no-ask-user --output-format json`, with the prompt on standard input. The prompt asked for `node --version` and for only its output. The exit code was 0.

- `tool.execution_start` named the call: `data.toolName` was `bash` and `data.arguments.command` was `node --version`.
- `tool.execution_complete` reported the denial: `data.success` was `false`, `data.error.code` was `denied`, and `data.toolTelemetry.properties.shell_error_category` was `permission_denied`.
- `assistant.message` held the denial text whole in `data.content`, with `data.phase` equal to `final_answer`.
- `assistant.message_delta` streamed that text in 24 pieces, which join to the assistant text.

The `data.error.message` and the assistant text began with `Permission denied because no interactive user response was available.`
The message added one retry instruction after that sentence.
The runtime denial text is the prefix of that message.
~~Decision 5 stays.~~ Superseded by [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md): the `tool.execution_complete` with `data.error.code` equal to `denied` now sets the flag for a shell call. The adapter keeps the text match, because a model that quotes the text with no real denial is still flagged.

### Live adapter turn denial (issue #710)

The host was macOS 27.2 (build 26B123, arm64), Node v27.0.0-alpha.0.0.0, and GitHub Copilot CLI
1.0.106-2. The probe ran a live `role dispatch` init with `--worker copilot` in a disposable Git
repository. The worker prompt asked for one shell command, and no allow flag reached the CLI. The
dispatch cleared the inherited test-slot marker, and `COPILOT_ALLOW_ALL` was unset. The runtime was
`src/cli.mjs` at `55a8701b880f33f77cccbfb8638318075d7e430e`.

- The envelope carried `"status": "ok"` and `"shellDenied": true`.
- The Copilot event stream reported `"toolName":"bash"` with `"code":"denied"`.
- The state file held lifecycle `active` and `stepsUsed` 1 after the turn.
- The record saved `copilot --version`, `sw_vers`, `uname -a`, `node --version`, and the work tree head before and after the probe. Copilot CLI 1.0.106-2 was reported inside the turn.
- A saved copy of the envelope with `shellDenied` removed failed the check with exit 1.
- A saved copy with Copilot CLI 1.0.105-2 failed the version check with exit 1.

### File edit under the runtime arguments (issue #1916)

The host was macOS 27.3 (build 26C5035r, arm64), Node v27.0.0-alpha.0.1.0, and GitHub Copilot CLI 1.0.110-3 and 1.0.111-0. Each probe ran a live `role dispatch` init with `--worker copilot` in a disposable Git repository. The task asked for `note.txt` in the repository root with the line `hello`, and no allow rule was named.

- On 1.0.110-3 with no allow rule, the `create` tool was denied with `data.error.code` `denied`. A `bash` write command was denied with the same code. `permission.completed` held `result.kind` `denied-no-approval-rule-and-could-not-request-from-user` and `decisionSource` `unattended_fallback`. `note.txt` did not exist.
- On 1.0.111-0 with no allow rule, the `create` tool was denied with the same result kind, and `note.txt` did not exist.
- On 1.0.111-0 with `--allow-tool write`, the `create` tool succeeded, the stream held no `permission.requested` event, and `note.txt` held `hello`.
- The executed model in `session.start` and `assistant.message` was `mai-code-1.1-flash`.
- The turn 1 envelope carried no `shellDenied`, because the final assistant text paraphrased the denial. The turn 3 envelope carried `shellDenied: true`, because its text quoted the denial whole.

The saved allowed turn invoked only `create`. A later live probe under `--allow-tool write` modified a committed file with `apply_patch`, refused one shell call in turn 1, and in turn 2 refused one nested `cmd.exe` call while a direct redirect ran. [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md) records the result. The stream therefore shows how a denial is reported. Decision 5 keeps the text match, and [ADR 0141](0141-allow-the-copilot-write-tool-on-a-worker-turn.md) changes decision 1. [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md) adds the denial event as a source beside the text match.

## Alternatives

1. ~~**`--allow-all-tools`**: rejected.~~ It lifts every tool prompt, including write and network tools, and the issue asks for no broad flag. (Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a Copilot worker turn passes `--allow-all`.)
2. **A scoped `--allow-tool 'shell(<command>)'` flag**: rejected for now. The runtime cannot know the validation commands of a task. The live check ran one command with this flag under the runtime arguments, so a parent that knows the commands can pass the flag by hand.
3. **Fail the turn on a denial**: rejected. It discards edits the turn made, and the denial text alone is too weak a signal to charge a failed turn.
4. **Document only**: rejected. Acceptance requires that a denied call shows in the result.

## Authors

Andro Marces

## Links

- [Pull request #724](https://github.com/andromarces/agent-loops/pull/724)
- [Pull request #912](https://github.com/andromarces/agent-loops/pull/912)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Issue #713: A Copilot worker turn is denied shell commands that the worker contract requires](https://github.com/andromarces/agent-loops/issues/713)
- [ADR 0014: Extend the step budget of a live run](0014-extend-the-step-budget-of-a-live-run.md)
- Implementation: `runCopilot` in `src/agents/copilot.mjs`, `invoke` and `runChild` in `src/child-turn.mjs`, `dispatchPayload` in `src/role/dispatch.mjs`, `resultPrompt` in `src/prompts/orchestrator.mjs`, and the worker preamble in `src/prompts/worker.mjs`. The rule is also stated in `docs/orchestrator-instructions.md` and [Supported agents](../docs/reference/architecture.md#supported-agents).
- Live checks: the denial event stream is recorded under Consequences on macOS. The scoped allow flag is recorded there on a Windows host.
- [ADR Index](README.md)
