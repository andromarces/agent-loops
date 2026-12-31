# 0367. End the Git Bash commands of a timed-out or canceled test or setup command on Windows

## Status

partially-superseded

- Superseded by [ADR 0423](0423-extend-the-windows-give-up-wait-for-the-force-kill-after-a-late-turn-end-step.md): decision 5, the settle of a live setup child at the 10 s give-up bound.
- In force: decisions 1 to 4, the rest of decision 5, and decision 6.

Partially supersedes [ADR 0017](0017-run-a-test-command-before-each-reviewer-turn.md): the Windows part of the approved limit of decision 4, for an orphan that the turn end step reaches.

Partially supersedes [ADR 0352](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md): decision 1, which limits the step to agent turns.

## Date

2026-12-26

## Context

`--test-cmd` and `--setup-cmd` run through `execBounded()`. At a timeout or a cancel, Windows ended their trees with `taskkill /T /F` alone. A nested Git Bash shell then ran its next step, for both commands and both triggers ([measured](#measured-2026-12-26), [issue #2666](https://github.com/andromarces/agent-loops/issues/2666)).

ADR 0017 approved the limit that a Windows orphan whose parent exited survives, because no installed mechanism reached it. The step of ADR 0352 reaches such an orphan when a chain of parent links through held processes ties it to the command.

## Decision

1. **Two commands.** `execBounded()` takes the option `windowsEndLabel`. Only `runTestCmd` and `runSetup` set it, so the trial merge and `batch audit` get the step through them. Every other bounded call keeps its present kill.
2. **Test command.** `runTestCmd` keeps its timer, its cancel listener, its `requested` record, and its SIGKILL. It sends that SIGKILL through `killAfterStep`, which first runs the step for a live child. `kill` itself has no step, so no step delays a forced end that calls it. The result comes from `runTestCmd` as before, so a cancel during the step of a timeout gives `canceled`.
3. **Setup command.** execa's own triggers kill the child before any step. So `execBounded()` holds the timeout and the cancel, and aborts the signal of execa after the step, as `exec` does. The first trigger disarms the other one. It names `timedOut` or `isCanceled` only when the step ran, or when execa reports the abort of this call. In every other case the shell ended first, and the flags of execa and `settleWithin` stay.
4. **Skips and forced cancel.** The present kill runs at once for an exited child and for an aborted forced signal. A call whose signal is aborted at its start gets no step. In `execBounded()`, an abort of the forced signal during the step ends the step, and the kill runs. A second Ctrl+C or Ctrl+Break of `batch`, or a console close, aborts that signal (ADR 0352 decision 13, ADR 0366). `exec` and `execBounded()` share the skip rule in one function.
5. **Bound.** The call settles only after the step ended or gave up. The give-up bound of 10 s from the trigger stays. The step has a 7 s deadline, and the force kill of a setup command follows its abort by 1 s.
6. **Warnings.** The step warnings carry the label `test command` or `setup command` and hold no command line (ADR 0352 decision 12). Where ADR 0352 says "turn", read the command.

The rest of ADR 0352 applies unchanged: the helper, the trusted `ps`, the links, the end order, the deadline, and the warnings. The `ps` lookup takes the work tree of the command. POSIX behavior and the result fields stay.

After the step, the kill is that of execa, for both commands. It starts no `taskkill` for a child whose exit Node has already reported. The check and the asynchronous `taskkill` are two operations. So a child that exits between them can leave a reassigned pid. This is the race that [ADR 0301](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md) decision 1 accepts, and the same kill had it before this change. The race was not measured.

## Measured (2026-12-26)

UTC date. GitHub `windows-latest`, Microsoft Windows NT 10.0.26100.0, Node v26.15.1, Git 2.56.1.windows.2, execa 10.2.1.

`cmd.exe` ran a batch file that ran `<root>\bin\bash.exe` on a script: `bash -c "...; echo x > next"; true`. The inner shell waited for a release file, which the test wrote after the call settled. An unrelated Git Bash command ran beside each case. Times run from the sight of the ready file, so a timeout row includes the rest of its 10 s bound.

| Command | Trigger | Next step before | Next step after | Settled before | Settled after |
| ------- | ------- | ---------------- | --------------- | -------------- | ------------- |
| test    | timeout | ran              | did not run     | 13184 ms       | 11516 ms      |
| test    | cancel  | ran              | did not run     | 3212 ms        | 3863 ms       |
| setup   | timeout | ran              | did not run     | 12971 ms       | 10690 ms      |
| setup   | cancel  | ran              | did not run     | 3059 ms        | 870 ms        |

- "Before" is commit `cdb85944` ([run 52015901772](https://github.com/andromarces/agent-loops/actions/runs/52015901772)). "After" is commit `5c39af3c` of this change ([run 52023565056](https://github.com/andromarces/agent-loops/actions/runs/52023565056)).
- Each result kept its status and its trigger fields, before and after. The unrelated command finished in all 8 cases.
- Before, the surviving shell held the output open, and each call ended its read 3000 ms after the child exit.
- After, the setup timeout logged one warning that named one pid that the step did not end by its link. Its next step did not run.
- After, the test cancel ended its read 3000 ms after the child exit, so a process held the output open. Its next step did not run. The cause was not determined.
- The same run passed the table test of the result flags, 17 event orders in `tests/lib/exec.windows-turn-end.test.mjs`.

## Loaded host (2026-12-29)

UTC date. The versions, the load processes, and the run are those of the [loaded host record of ADR 0352](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md#loaded-host-2026-12-29). The command cases ran in their own job, on a runner with its own load. A `role dispatch` of a reviewer turn ran `--test-cmd`, and `batch audit start` ran `--setup-cmd`. Each command held a nested Git Bash shell that waited before a marker write, and each ended at its timeout.

- **Fake CLI.** A fake Codex CLI was the configured agent. In each test case, it ran as the reviewer after the command timed out. In each setup case, the audit stopped on the setup failure before any agent turn, so the fake did not run.
- **Idle control.** The step ended the shell with no marker, in 809 ms (test) and 521 ms (setup).
- **Loaded test command, 6 runs.** 2 runs ended the shell in 6.2 and 6.6 s, with no marker. 4 runs passed the deadline after 7.0 to 7.1 s, logged the warning, and wrote the marker.
- **Loaded setup command, 6 runs.** 1 run ended the shell in 6.2 s, with no marker. 5 runs passed the deadline after 7.0 to 7.9 s, logged the warning, and wrote the marker.
- **Fallback.** In 4 of the 9 runs with the warning, the step had held the shell but had not ended it. The written marker is the known limit of a passed deadline.

## Windows host (2026-12-31)

UTC date. The host ran Windows 11 build 26320.10270, Node 27.0.0-alpha.0.6.0, Git for Windows 2.56.1.windows.2, and Claude Code 2.1.358, at product commit `ca74dd18`. Each operator command was a `.cmd` file that started Git Bash, where a nested Git Bash shell waited before a marker write. The wait was released after the CLI exited. [Pull request #2847](https://github.com/andromarces/agent-loops/pull/2847) holds the record.

- **Setup cancel.** During the setup command of `batch start`, one real Ctrl+Break went to the console of the CLI, which held only the CLI. The batch ended `interrupted` with exit 130, and no marker was written.
- **Test timeout.** A `role dispatch` of a real Claude reviewer turn ran `--test-cmd` with `--test-cmd-timeout 30`. The result was `timed-out`, and no marker was written. The step warned of one pid that it did not end by its link, and no process had that pid after the run.
- **Control.** Both runs were repeated with a Node preload that made the step find no MSYS install. Each run logged `no trusted MSYS ps for the turn end step`, and the marker was written.
- **Attempts.** 5: the 4 above, and 1 invalid setup attempt. That attempt wrote an `AGENT_LOOP_CANCEL_FILE`, which did not cancel `batch start`.

## Consequences

- The step of a canceled or timed-out test or setup command ends the Git Bash commands that ADR 0352 reaches. A trigger that runs the step pays its time, which ADR 0352 measured. A command whose exit Node reports before a trigger starts no helper and reads no process table.
- The known limits of ADR 0352 apply to both commands. So a group-only link, a `setsid` or `set -m` orphan, a late process, or a second MSYS install can keep its next step.
- known-limit: a step that passes its 7 s deadline leaves the orphans to the present kill, and their next step can run.
- known-limit: a command whose direct child exit Node reported before the trigger gets no step, also when a background process holds its output.
- A forced exit does not wait for the step.
- A command that completes during the read of the step can still run its next step, as ADR 0352 accepts for a turn.
- A command that ends by itself during the step keeps the status and cause of its trigger. A setup command then returns its own exit code and its late output. A test command still reports `exitCode: null`.
- A console close of `batch start` or `batch resume` runs both interrupt presses ([ADR 0366](0366-handle-ctrl-break-and-console-close-in-batch-commands.md) decision 4). So it also aborts the forced signal, and a running step ends with no wait. Windows can end the runtime before the kill completes.

Not measured, and held by the Windows verification checklist ([issue #709](https://github.com/andromarces/agent-loops/issues/709)):

- A real console event during the step of a test or setup command.

## Alternatives

1. **Keep the limit.** Not taken. The 7 s step deadline is inside the present 10 s give-up bound.
2. **Run the step for every bounded call.** Rejected. The issue covers operator commands. A timeout of a runtime read, such as `git` or `gh`, then pays the step time too.
3. **Replace `subprocess.kill` for the test command.** Rejected. `killTree` calls `kill` on Windows when neither `SystemRoot` nor `windir` is a drive-absolute path, also from the exit handler. A replaced `kill` delays that forced kill, and an exit handler does not wait for a step.

## Authors

Andro Marces

## Links

- [Issue #2666](https://github.com/andromarces/agent-loops/issues/2666)
- [Pull request #2674](https://github.com/andromarces/agent-loops/pull/2674)
- [ADR 0017: Run an operator test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0301: Keep the pid-targeted Windows tree end and record bounded process-end evidence](0301-keep-the-pid-targeted-windows-tree-end-and-record-process-end-evidence.md)
- [ADR 0339: End the Windows test command tree on Ctrl+Break and console close](0339-end-the-windows-test-command-tree-on-ctrl-break-and-console-close.md)
- [ADR 0352: End the Git Bash commands that the Windows tree kill of a turn misses](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md)
- [ADR 0366: Handle Ctrl+Break and console close in batch commands](0366-handle-ctrl-break-and-console-close-in-batch-commands.md)
- Partially superseded by [ADR 0423](0423-extend-the-windows-give-up-wait-for-the-force-kill-after-a-late-turn-end-step.md) (the give-up bound of decision 5)
- Implementation: `execBounded` and `windowsEnd` in `src/lib/exec.mjs`, `runTestCmd` in `src/lib/test-cmd.mjs`, `runSetup` in `src/batch/worker.mjs`, `endWindowsTurn` in `src/lib/windows-turn-end.mjs`, `ownForceCancel` in `src/lib/sigint.mjs`, and `runBatch` in `src/batch/supervisor.mjs`. Tests: `tests/lib/windows-turn-end.test.mjs`, `tests/lib/exec.windows-turn-end.test.mjs`, `tests/lib/test-cmd.kill-bound.test.mjs`, `tests/batch/worker.test.mjs`, and `tests/batch/supervisor.outcomes.test.mjs`
- [ADR Index](README.md)
