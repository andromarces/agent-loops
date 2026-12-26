# 0354. Keep the hook commands and name `cmd.exe` by its system path for user commands

## Status

accepted

## Date

2026-12-26

## Context

[ADR 0342](0342-leave-the-current-directory-out-of-windows-program-lookup.md) keeps a file of the current directory from running in place of a program that the runtime starts on Windows. Two starts by bare name stay outside it:

- The installed parent guard hook commands start `node` by name, and the agent CLI does the lookup.
- A user command (`--setup-cmd`, `--test-cmd`, `test-slot`, `body-lock`) gets the lookup of the caller back, which can include the current directory. With `ComSpec` unset or empty, its shell is `cmd.exe` by name. From code: the Node `shell` option reads `process.env.comspec || "cmd.exe"`, and execa reads the same to run a `.cmd` or `.bat` file of an argument vector.

## Decision

1. **Hook commands.** Claude Code, Codex, GitHub Copilot CLI, and Antigravity keep their hook command. In the measured setups, no harness ran a `node` file of the work tree for it (probe below). OpenCode is not affected.
2. **The shell of a user command.** `startUserCommand` in `src/lib/user-command.mjs` wraps each start of a user command around `withCallerLookup`. On Windows with `ComSpec` unset or empty, the environment of the runtime holds `ComSpec` = `<system root>\System32\cmd.exe` while the start runs, and then returns to its earlier state. The shell option and the arguments of the start do not change, so the quoting does not change.
3. **A set value.** A non-empty `ComSpec` keeps its use, of any content. macOS and Linux change nothing.
4. **No system root.** When `ComSpec` is unset or empty and neither `SystemRoot` nor `windir` names an absolute root, no user command starts, also an argument vector. The error names `ComSpec` and `SystemRoot`. `--test-cmd` returns a result with status `error`, `--setup-cmd` returns its failure with the message in the tail, and `test-slot` and `body-lock` log the message and exit 1. Each frees its slot or lock.

The sleep helper in `src/lib/sleep-assertion.mjs` is a start of the runtime, so ADR 0342 covers its `cmd.exe`.

## Hook probe (2026-12-26)

UTC date. Windows 11 10.0.26320. Node v27.0.0-alpha.0.5.0. The stand-in was a `node.exe` that the .NET Framework 4.0.30319 C# compiler built. It started no process and wrote a marker file. It was in the root of a disposable repository, the current directory of the harness. The registered command had the form that the product installs, with a probe script that wrote a marker. Each run created one file. `NoDefaultCurrentDirectoryInExePath` and `AGENT_LOOP_SET_NO_CWD` were cleared, except in the control that set the first one to `1`.

| Harness                      | Registration                                                              | Process that starts the hook                              | Stand-in, variable clear | Variable set | No stand-in |
| ---------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------ | ------------ | ----------- |
| Claude Code 2.1.358          | project `.claude/settings.json`                                           | Git Bash                                                  | did not run; hook ran    | hook ran     | hook ran    |
| Codex CLI 0.181.0-alpha.22   | project `.codex/hooks.json`, project and hook trust given for the one run | `pwsh` 7                                                  | did not run; hook ran    | hook ran     | hook ran    |
| GitHub Copilot CLI 1.0.130-9 | project `.github/hooks/parent-guard.json`, `--trust-folder`               | no shell                                                  | did not run; hook ran    | hook ran     | hook ran    |
| Antigravity CLI 1.6.4        | global `.gemini/config/hooks.json` of an isolated home                    | `cmd.exe`, current directory = the folder of `hooks.json` | did not run; hook ran    | hook ran     | hook ran    |

- Claude Code with `"shell": "powershell"` in the hook, variable clear: `pwsh` started the hook, and the stand-in did not run.
- Antigravity: a stand-in in the folder of `hooks.json` ran in place of Node. A `.agents/hooks.json` of a workspace ran its command in `.agents`. The product registers the global file only.
- Antigravity: the probe entry used the matcher `.*`. At the time of this probe, the matcher of the installed guard did not list `write_file`. This version reported that tool name for a file creation. That gap was outside this decision. [ADR 0105](0105-keep-probe-evidence-in-the-linked-issue-or-adr.md#parent-guard-hook-survey) records the later survey of the tool names.
- OpenCode (code check): `src/hook/opencode-plugin.mjs`, `src/hook/decision.mjs`, and the modules that they import start `ps`, `powershell.exe`, and `taskkill.exe`, and no `node` command. The plugin templates start no process.
- Shell check, direct calls with no harness, stand-in in the current directory, variable clear: `node "<script>"` ran the stand-in in `cmd.exe`, and ran Node in Windows PowerShell 5.1 and `pwsh` 7.

## `cmd.exe` check (2026-12-26)

UTC date, same machine. A stand-in `cmd.exe`, built the same way, was in the current directory of each command. It wrote a marker and exited 0. `ComSpec`, `NoDefaultCurrentDirectoryInExePath`, and `AGENT_LOOP_SET_NO_CWD` were cleared, and each check had its own slot, lock, and runs roots. Entry points: `runTestCmd` and `runSetup` called directly after `protectProgramLookup`, and `src/cli.mjs test-slot` and `body-lock` for the shell form and for an argument vector with a `.cmd` file.

| Source                                  | `ComSpec`       | `--test-cmd`                | `--setup-cmd`            | `test-slot`, `body-lock` | `.cmd` argument vector |
| --------------------------------------- | --------------- | --------------------------- | ------------------------ | ------------------------ | ---------------------- |
| commit `2ed5176d`, before this decision | unset           | stand-in ran, status `pass` | stand-in ran, `ok`       | stand-in ran, exit 0     | stand-in ran, exit 0   |
| commit `2ed5176d`, before this decision | empty           | stand-in ran, status `pass` | `TypeError`, nothing ran | stand-in ran, exit 0     | stand-in ran, exit 0   |
| with this decision                      | unset and empty | command ran                 | command ran              | command ran              | batch file ran         |

With this decision, the stand-in ran in no check.

## Consequences

- With `ComSpec` unset or empty, a `cmd.exe` in the current directory does not run for a user command. The command inherits the `ComSpec` that the runtime named.
- A new start of a user command goes through `startUserCommand`.
- known-limit: a non-empty `ComSpec` that is a bare name, such as `cmd.exe`, is still looked up by name.
- known-limit: the Claude Code and Copilot hook environments held the variable although each harness started without it, so those two results depend on the harness.
- known-limit: Copilot starts its command with no shell. A plain Node start of the bare name `node`, from a process without the variable and with the stand-in in its current directory, does run the stand-in (direct call, not Copilot).
- known-limit: the Antigravity result depends on the current directory of the hook, the folder of the global `hooks.json`. A `node` file in that folder runs.
- known-limit: a Codex hook that `cmd.exe` starts was not measured, and in `cmd.exe` the hook command runs a `node` file of the current directory (shell check above). From code at tag `rust-v0.181.0-alpha.22`: Codex runs a hook with the shell of its environment, with `%COMSPEC%` or `cmd.exe` when it has none, and picks `cmd.exe` as that shell when it finds no PowerShell ([`command_runner.rs`](https://github.com/openai/codex/blob/rust-v0.181.0-alpha.22/codex-rs/hooks/src/engine/command_runner.rs), [`shell_detect.rs`](https://github.com/openai/codex/blob/rust-v0.181.0-alpha.22/codex-rs/shell-command/src/shell_detect.rs)).
- From documentation: Claude Code runs a hook in PowerShell on Windows without Git Bash ([hooks](https://code.claude.com/docs/en/hooks)), Copilot runs `exec` with no shell ([hooks configuration](https://docs.github.com/en/copilot/reference/hooks-configuration)), and Antigravity runs a hook in `cmd.exe` on Windows ([hooks](https://antigravity.google/docs/hooks)).

## Alternatives

1. **An absolute Node path in the hook commands.** Rejected. The guard stops after a Node upgrade or a moved Node.
2. **`set "NoDefaultCurrentDirectoryInExePath=1"&& node ...` as the hook command.** Rejected. Windows PowerShell 5.1 rejects `&&`, so no hook runs there (shell check above).
3. **Name `cmd.exe` as the value of the Node `shell` option.** Rejected. It does not reach the `cmd.exe` that execa starts for a batch file of an argument vector.

## Authors

Andro Marces

## Links

- [Issue #2643: Do not start node or cmd.exe from the current directory for hook and shell commands on Windows](https://github.com/andromarces/agent-loops/issues/2643)
- [Pull request #2651](https://github.com/andromarces/agent-loops/pull/2651)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0104: Accept a test-slot command as an argument vector](0104-accept-a-test-slot-command-as-an-argument-vector.md)
- [ADR 0208: Hold a machine-wide lock for one issue or pull request body](0208-machine-wide-lock-for-one-issue-or-pull-request-body.md)
- [ADR 0342: Leave the current directory out of Windows program lookup](0342-leave-the-current-directory-out-of-windows-program-lookup.md)
- Implementation: `src/lib/user-command.mjs`. Tests: `tests/lib/user-command.test.mjs`
- [ADR Index](README.md)
