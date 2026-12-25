# 0141. Allow the Copilot write tool on a worker turn

## Status

partially-superseded

Partially supersedes [ADR 0035: State that a Copilot worker cannot run shell commands and flag a denied call](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md) decision 1 (the no-allow-flag part for a worker turn; keeps the `--allow-all-tools` rejection). Decisions 2 to 4 of ADR 0035 hold, and decision 5's text match holds as a second source. [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md) replaces the text-only part of decision 5. Both ADRs record the partial supersession.

Partially superseded by [ADR 0316: Give a Copilot worker full permissions by default](0316-give-a-copilot-worker-full-permissions-by-default.md). Replaced: decision 1 (`--allow-tool write` and no shell rule), the no-shell-rule part and the worker limitation (restatement of ADR 0035 decision 2) of decision 3, the `--allow-all-tools` rejection of decision 4, the Consequences and Alternatives path-limit claim (work tree and system temp directory), and the matching Consequences and Alternatives statements for `--allow-all-tools`, no shell rule, and ADR 0035 decision 2. In force: decision 2 (reviewer and orchestrator turns stay read-only and keep `--deny-tool write`), the surviving parts of decision 3 (ADR 0035 decisions 3 and 4, the text match of decision 5 as a second source with its advisory limit as amended by ADR 0303, and the probe observation that a shell call can run or be refused), and the surviving part of decision 4 (that ADR 0035 decision 1's no-allow-flag rule no longer holds for a worker turn).

## Date

2026-11-13

## Context

The Copilot adapter passes `--session-id <id> -s --no-ask-user --output-format json` and no allow rule (`src/agents/copilot.mjs`). Copilot asks before it writes a file. The runtime sends the prompt on standard input with no terminal. The CLI answers a permission request that no allow rule approves with a denial. ADR 0035 decision 1 accepted that gap, and decision 3 assumed that a turn still finishes useful edits.

(Historical context: [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md) replaces the no-allow-rule invocation on non-read-only Copilot turns with `--allow-all`.)

Issue #1916 asked whether the file edit tool can write under the runtime arguments. Three live worker turns on 2026-11-13 recorded the answer. The host was macOS 27.3 (build 26C5035r, arm64) with Node v27.0.0-alpha.0.1.0. Each turn ran through `role dispatch` in a fresh disposable Git repository with `--worker copilot`, a fresh `--parent-session`, and `--max-steps 2`. The task asked only for `note.txt` in the repository root with the line `hello`. The `session.start` and `assistant.message` events named the executed model `mai-code-1.1-flash`.

- Turn 1 used GitHub Copilot CLI 1.0.110-3 with no allow rule. The `create` tool was denied with `{path, file_text}` arguments, and a `bash` write command was denied. `permission.completed` held the result kind `denied-no-approval-rule-and-could-not-request-from-user` for both. `note.txt` did not exist after the turn. The envelope carried no `shellDenied`, because the final assistant text paraphrased the denial.
- Turn 2 used GitHub Copilot CLI 1.0.111-0 with `--allow-tool write`. The `create` tool succeeded with no `permission.requested` event, and `note.txt` held `hello`.
- Turn 3 used GitHub Copilot CLI 1.0.111-0 with no allow rule. The `create` tool was denied with the same result kind, and `note.txt` did not exist.

The CLI auto-updated from 1.0.110-3 to 1.0.111-0 between turns 1 and 2, so turn 3 repeated the no-rule case on the newer version. The only difference between turns 2 and 3 was the `--allow-tool write` argument.

## Decision

1. ~~A Copilot turn that is not read-only passes `--allow-tool write`. The adapter adds no shell rule.~~ Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a non-read-only Copilot turn passes `--allow-all`.
2. A reviewer turn and an orchestrator turn stay read-only and keep `--deny-tool write`.
3. ~~No shell allow rule is added.~~ ADR 0035 decisions 2 to 4 hold, and decision 5's text match holds as a second source ([ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md))~~, so a Copilot worker turn still cannot rely on a shell command~~. A shell call under the rule is not guaranteed: the live probe recorded one refused shell call and one that ran (Consequences). (Partially superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): the no-shell-rule clause and ADR 0035 decision 2 are replaced by `--allow-all`; ADR 0035 decisions 3 and 4, and decision 5's text match as amended by ADR 0303, stay in force.)
4. ADR 0035 decision 1 no longer holds for a worker turn. ~~Its `--allow-all-tools` rejection stands.~~ Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a Copilot worker turn passes `--allow-all`.

## Consequences

- A Copilot worker created `note.txt` with the `create` tool under the runtime arguments on CLI 1.0.111-0. A later live probe on CLI 1.0.130-1 modified a committed file with `apply_patch` and ran a shell write under the same rule (below).
- The rule is not scoped by path, so it matches a write anywhere that the CLI can access. ~~The default CLI access is the work tree and the system temp directory.~~ Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): `--allow-all` includes `--allow-all-paths`, lifting path checks on non-read-only Copilot turns.
- ~~The adapter adds no shell rule.~~ In the later probe, one shell write was refused and another ran, so a shell write under the flag is possible but not reliable. (The no-shell-rule clause is superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a Copilot worker turn passes `--allow-all`.)
- `shellDenied` covers a shell denial that the assistant text repeats, and [ADR 0303](0303-flag-a-refused-copilot-shell-call-from-its-denial-event.md) adds the denial event of the shell call as a source. Turn 1 recorded a write denial in `tool.execution_complete` that the text paraphrased, so the envelope carried no field then. That was the ADR 0035 decision 5 limit.
- ~~A worker that runs a validation command still needs the parent or another CLI, as ADR 0035 decision 2 states.~~ Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): an unattended Copilot worker runs with `--allow-all`.

### Live probe: file edit and shell write under `--allow-tool write` (issue #710)

On 2026-12-22, two live turns ran through `role dispatch` with `--worker copilot` in a disposable Git repository under the temporary directory. `AGENT_LOOP_RUNS_ROOT` was a folder below it, and `--parent-session probe-710-copilot` named the parent. The host was Windows 11, Microsoft Windows [Version 10.0.26320.10270], x64, with Node v27.0.0-alpha.0.4.0 and GitHub Copilot CLI 1.0.130-1. The adapter passed `--session-id <uuid> -s --no-ask-user --output-format json --allow-tool write`. The default model was unavailable (`Execution failed: Model "MAI Code 2 Flash" is not available.`), so `role set-model --worker-model auto` set the model, and the retry resumed the same session.

- Turn 1 asked for an edit of the committed `note.txt`. The `apply_patch` tool replaced `original line` with `turn one edit`, and `git diff` showed only that line. A `powershell` call was refused: `permission.completed` held `result.kind` `denied-no-approval-rule-and-could-not-request-from-user`, and `tool.execution_complete` held `error.code` `denied`.
- Turn 2 asked for a new `shell.txt` through a shell redirect only. The first `powershell` call, `cmd.exe /d /c "echo shell-write > shell.txt"`, was refused with the same result kind and code. The second `powershell` call, `echo shell-write > shell.txt`, ran with exit code 0, and `shell.txt` held `shell-write`.
- The dispatch envelope of turn 2 carried no `shellDenied`, because no assistant text repeated the denial.
- The file state after both turns was a modified `note.txt` and an untracked `shell.txt`.
- The tool names in the event stream were `apply_patch`, `powershell`, `glob`, and `view`.

## Alternatives

1. ~~**`--allow-all-tools`**: rejected.~~ It lifts every approval, including shell, network, and write, and the need is one tool. (Superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): a Copilot worker turn passes `--allow-all`.)
2. **`--allow-tool 'write(<path>)'`**: rejected. The adapter cannot know the paths that a task edits, and ~~the CLI already limits file access to the work tree and the temp directory.~~ (The path-limit clause is superseded by [ADR 0316](0316-give-a-copilot-worker-full-permissions-by-default.md): `--allow-all` includes `--allow-all-paths`.)
3. **Document only**: rejected. The worker contract needs file edits, and the acceptance asks for observed behavior or a flags change.
4. **Fail the turn on a denial**: rejected. It charges a failed step and hides the edits that a turn completed.

## Authors

Andro Marces

## Links

- [Issue #1916: Check whether a Copilot worker can write files under the runtime arguments](https://github.com/andromarces/agent-loops/issues/1916)
- [Pull request #1923](https://github.com/andromarces/agent-loops/pull/1923)
- [Issue #710: Verification checklist: live runs](https://github.com/andromarces/agent-loops/issues/710)
- [Pull request #1912](https://github.com/andromarces/agent-loops/pull/1912)
- [ADR 0035: State that a Copilot worker cannot run shell commands and flag a denied call](0035-state-that-a-copilot-worker-cannot-run-shell-commands-and-flag-a-denied-call.md)
- Implementation: `runCopilot` in `src/agents/copilot.mjs` and tests in `tests/agents/copilot.test.mjs`. Documented in [Supported agents](../docs/reference/architecture.md#supported-agents).
- [ADR Index](README.md)
