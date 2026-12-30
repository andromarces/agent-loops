# 0036. Bound every snapshot-path read and end the evidence snapshot on a second cancel

## Status

accepted

Partially supersedes [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md): decision 8, which drops the snapshot of the turn on a second SIGINT, no longer holds for the evidence snapshot. Decision 3 gains the deferral of decision 4 below while that snapshot runs.

## Date

2026-10-11

## Context

Issue #729 found child-process reads with no time bound and no cancel. A stuck `git` or `ps` child hung the caller. The reads were the process-table readers, the snapshot `git` calls, the `--cwd` probe, and the local-files `git` calls.

A canceled turn needs one read that must still run. The after-turn and after-command snapshots record the changed paths, and the cancel outcome is exit 130. A cancel signal that aborts that read loses the evidence. A read with no cancel can hang the exit.

## Decision

1. One bounded runner, `execBounded` in `src/lib/exec.mjs`, runs `gh`, `git`, and the process-table reads. It sets a time bound, a cancel signal, and the process-tree kill. It returns the raw result and never throws for an exit code, so each caller keeps its own contract.
2. Each read has a bound. A snapshot `git` read and the `--cwd` probe end after 120 s. A local-files `git` read ends after 60 s. A process-table read ends after 30 s. The `wait-checks` probe ends at the command bound.
3. Every read honors the cancel signal of the run, except the evidence snapshots. The Git reads that unlock the work tree of a terminal run are also an exception. Their 60-second bound stays, so [ADR 0073](0073-lock-the-work-tree-of-an-active-run.md) decision 4 holds after a cancel (#2840). A canceled read rejects with `isCanceled` set, so the caller keeps exit 130. A canceled continuation gate rejects as a cancel and never reads as a missing gate.
4. The evidence snapshots ignore the first cancel and honor the second. `cancelOnSigInt` aborts `forceCancelSignal(signal)` on the second SIGINT. While an evidence snapshot runs, the exit with code 130 waits until the run removes its SIGINT listener, after the transcript and envelope writes. A hard exit after 5 s is the fallback. A third SIGINT exits at once.
5. A second cancel never reports the tree as unchanged. `withMutationCheck` throws a canceled `SnapshotError` that says the evidence was not captured. `runTestCmd` keeps the status of a command that finished before the cancel, and sets `workTreeChanged` and `changedCount` to `null`.
6. The headless run keeps the reason in the transcript and the error report as `Interrupted by SIGINT: <reason>`. The interactive path keeps it in the envelope.

## Consequences

- No snapshot-path read can hang a run, and a cancel ends each one except the evidence snapshot.
- A second SIGINT during an evidence snapshot delays the exit by the time the run needs to write its result, up to 5 s.
- A consumer reads `null` in `workTreeChanged` as not captured. It never reads it as no change.
- A process-table read now has a cancel path. `harness-check` exits 130 on a cancel.
- Verified by tests with a hung `git` and a hung `ps` shim, and with real SIGINT runs of the CLI on POSIX. On Windows, the [console probe](#windows-console-probe-2026-12-30) checked parts of decisions 2, 4, and 5.

## Windows live probe (2026-12-26)

The cost of the Windows process-table read of decision 2 was measured on a GitHub runner (issue #709, issue #2170). Source `68698f26`, [probe run](https://github.com/andromarces/agent-loops/actions/runs/51906915657): `windows-latest`, image `windows-2025-vs2026` 20261213.340.1, Windows Server 2025 10.0.26100, Windows PowerShell 5.1.26100.34029, Node v26.15.1, 4 CPUs. No agent CLI took part. Each sample was a new `powershell.exe` process with the product flags and query, split by timing marks, in five shards, idle and during the test run of the shard.

Times are in ms, as min / median / p95 / max.

| Condition        | Samples | PowerShell start      | `Get-CimInstance Win32_Process` query |
| ---------------- | ------- | --------------------- | ------------------------------------- |
| Idle, all shards | 60      | 111 / 146 / 176 / 190 | 93 / 120 / 141 / 148                  |
| Load, all shards | 108     | 138 / 253 / 372 / 433 | 124 / 227 / 402 / 449                 |
| Load, shard 5    | 24      | 159 / 203 / 293 / 318 | 134 / 196 / 243 / 253                 |

- The query time includes the load of the `CimCmdlets` module.
- The longest product-shaped read, split or whole `readProcessTable()`, took 950 ms.
- Controls, as differences between the medians of a condition and shard. A 500 ms delay in the query part raised the query time by 483 to 535 ms, and the start time changed by -3 to 0 ms idle and -16 to +12 ms under load. A 500 ms delay before the first mark raised the start time by 495 to 534 ms, and the query time changed by +12 to +23 ms idle and -36 to +35 ms under load. An empty command, which runs no query, showed a start time -7 to +14 ms from that of the full command.
- Limits: the runner image is not shown to equal the one of the failures in issue #2170. No sample reproduced a read of 4 s. No cause of those failures is shown.

## Windows console probe (2026-12-30)

Parts of decisions 2, 4, and 5 were checked on Windows (issue #709). Source `1ced4447`, [probe run](https://github.com/andromarces/agent-loops/actions/runs/52725397038): `windows-latest`, image `windows-2025-vs2026` 20261213.340.1, Windows Server 2025 10.0.26100.34034, Node v26.15.1, Git 2.56.1.windows.2.

- A script ran each case in a new console. It sent each Ctrl+C with `GenerateConsoleCtrlEvent`. No person pressed a key.
- In each cancel case, the first Ctrl+C came during the child turn or the test command.
- A fake `codex` ran the turns. No real agent CLI or login took part.
- A compiled stand-in on `PATH` served as `powershell.exe` in the hung and forwarding reads, and as `git.exe` in the snapshot cases.
- The held `git.exe` was not in the console process list of the CLI, so no Ctrl+C reached it.
- Control: a plain Node script with a `SIGINT` listener got the console event.

Results:

- With a process-table read that never returned, `harness-check claude` ended with exit 1 after 30.3 to 30.5 s, in 3 of 3 runs. It reported `process table read timed out after 30 seconds`. No stand-in process stayed alive.
- Controls, one run each: the real `powershell.exe` read ended in 723 ms, and a forwarding stand-in read ended in 408 ms. Both control runs then exited 1, because the CLI found no harness process.
- A second Ctrl+C during the after-turn snapshot of a reviewer turn gave exit 130, in 3 of 3 runs. The result said that the changed-path evidence was not captured. It never reported the tree as unchanged.
- A second Ctrl+C during the after-command snapshot of `--test-cmd` gave exit 130, in 3 of 3 runs. `workTreeChanged` and `changedCount` were `null`.
- Each of these exits came less than 0.1 s after the second Ctrl+C, before the 5 s fallback of decision 4.
- Control for `--test-cmd`: one Ctrl+C, then a released `git`, gave exit 130 in 3 of 3 runs. `changedPaths` held the changed file.
- Control for the reviewer turn: the same steps gave exit 1, in 3 of 3 runs. The result said `Mutation detected during reviewer turn` and named the file. That is the outcome of [ADR 0231](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md) decision 6.

Limits:

- Not checked: keyboard input, and a visible console window.
- In the snapshot cases, the CLI logged `no trusted MSYS ps` and used the tree kill. So the Git Bash step of [ADR 0352](0352-end-git-bash-commands-that-the-windows-tree-kill-misses.md) did not run.
- Not checked: decision 3, a third Ctrl+C, the 5 s fallback, and the headless command.
- Also not checked: the after-turn snapshot of a worker turn under two cancels, `batch audit`, a replacement-task turn, and a resolved-model probe turn.

## Alternatives

1. **Honor the first cancel in the evidence snapshot**: rejected. It loses the changed paths of a canceled turn.
2. **Exit at once on the second SIGINT**: rejected. The exit then cuts the not-captured result before the transcript and the envelope hold it.
3. **A bound only for the evidence snapshot**: rejected. A second cancel must be able to end a hung read before the bound.

## Authors

Andro Marces

## Links

- [Issue #729: Bound every process-table read and git call in the snapshot path](https://github.com/andromarces/agent-loops/issues/729)
- [Pull request #743](https://github.com/andromarces/agent-loops/pull/743)
- Partially supersedes [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md) (decision 8)
- [ADR 0017: Run a test command before each reviewer turn](0017-run-a-test-command-before-each-reviewer-turn.md)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0231: Carry the work tree state on a failed or canceled worker turn](0231-carry-the-work-tree-state-on-a-failed-or-canceled-worker-turn.md)
- Implementation: `execBounded` in `src/lib/exec.mjs`, `forceCancelSignal` and `beginEvidenceRead` in `src/lib/sigint.mjs`, `withMutationCheck` in `src/lib/snapshot.mjs`, and `runTestCmd` in `src/lib/test-cmd.mjs`.
- [ADR Index](README.md)
