# 0301. Keep the pid-targeted Windows tree end and record bounded process-end evidence

## Status

accepted

## Date

2026-12-21

## Context

A Git read of the audit checkout failed on Windows shard 4 with `git status --porcelain` exit 1 and no output, so the audit paused as `checkout-read-failed` (issue #2419, #1544 section 25). The read is not a Git error: a corrupt index or a held index lock exits 128 with a message, and a dirty or changed checkout exits 0 with output.

The untested hypothesis is a late `taskkill /T /F` by pid that ends a Git process of another test after Windows reassigns the pid. `killTree` in `src/lib/exec-tree.mjs` skips a run whose Node child has an `exitCode` or `signalCode` (ADR 0028 decision 2), and then runs `taskkill`. The check and the kill are separate steps.

Two probes on one Windows host support the hypothesis's mechanism but not it as the cause of that failure.

- A child whose OS process had exited, while `child.exitCode` was still null, was already gone from the OS: `taskkill /pid <pid>` reported 128 (no such process) and `Get-Process -Id <pid>` reported nothing. The exit-state check therefore does not prove that the pid still names the child.
- 200 sequential short-lived Node children gave 32 repeated pids and 103 non-increasing pid transitions (delta -26556 to +27412). Windows reassigns pids quickly under ordinary churn.

No capture ties a kill to the failed Git process, so the cause stays unproven.

## Decision

1. **No identity re-check is added to the kill.** A check of the pid's start time immediately before `taskkill` would still race the kill, needs a PowerShell read per kill (ADR 0020, ADR 0272), and the child's own start time is not recorded for the runs that are killed. The settled-child check of ADR 0028 decision 2 stays as it is.
2. **A failed audit checkout read names the read.** For each failed Git command, the stop text keeps its exit code and timeout flag and adds the stderr byte count, the duration in whole ms, and the pid, when the read supplies them. The byte count is the stderr that execa returned, after its one final-newline strip, and the field name says so. A fractional duration is rounded to whole ms, never dropped. The stop text never prints stderr content.
3. **Process-end evidence is cross-process, opt-in, and bounded.** `src/lib/process-end-log.mjs` appends one line per pid-based `taskkill` attempt of `exec-tree`, with the wall-clock ms, the recording pid, the target pid, and the taskkill exit code or error code. It writes only when `AGENT_LOOP_KILL_LOG` names a file, which only the Windows CI test job sets, and every child inherits it, so the attempt of another test runtime or worker is recorded too. With the variable unset it writes nothing. A failed checkout read takes one bounded tail read (16 KiB and 64 lines at most), keeps the entries of its Git run's window plus 5 s on each side, and logs the newest 4, one line per entry, so the 300-character log cut drops no pid. The record holds no path or command text. A failed write or read never throws, delays, or changes a kill or the audit result.
   - The append and the tail read are synchronous file calls with no elapsed-time bound. A stalled file system can hold the caller, as any synchronous read can, and the bound is a size bound, not a time bound.
   - A test launcher that starts a runtime through `Win32_Process.Create` gives it the system environment, so `AGENT_LOOP_KILL_LOG` does not reach that runtime, and its kills are not recorded.
4. **A recurrence correlates; it does not prove.** The pid of the failed Git command and the pid of a recorded kill can be compared. A matching pid is evidence of a kill of a reassigned pid, not proof: a `taskkill` attempt can exit 128 and kill nothing (ADR 0028, ADR 0033). A missing match rules nothing out: the tail read keeps only the newest entries, a line can be lost or interleaved, and a kill by a path that does not record, such as execa's own `taskkill`, is not in the record.

## Consequences

- The audit still pauses on a failed read, and a real change still stops with `work-tree-changed`.
- A kill of a reassigned pid is still possible. It is not prevented, and the record only shows it after the fact, and only for a kill that `exec-tree` runs.
- The record is evidence for a correlation, not a proof of a kill. A reader compares the pid, the time, and the result, and states the finding as an inference.
- A proper prevention needs a Windows job object or a native handle, which ADR 0028 decision 4 and its alternatives already reject as a dependency.
- The stderr byte count separates a silent termination from a Git error message without printing the message.

## Alternatives

1. **Re-check the pid's start time before the kill**: rejected. The child's start time is not recorded, the read costs a PowerShell spawn per kill, and a check before `taskkill` still leaves the same window.
2. **Filter `taskkill` by image name**: rejected. The reassigned pid can hold the same image as the child, so the filter proves nothing.
3. **A job object with kill-on-close**: rejected as in ADR 0028, for the new dependency.
4. **Retry the failed read and continue when the retry succeeds**: rejected. It hides a real read failure and changes the pause contract of the open task.

## Authors

Andro Marces

## Links

- [Pull request #2463: Record process-end evidence with a failed audit checkout read](https://github.com/andromarces/agent-loops/pull/2463)
- [Issue #2419: the false audit result on Windows](https://github.com/andromarces/agent-loops/issues/2419)
- [Issue #1544: Windows and macOS CI failures](https://github.com/andromarces/agent-loops/issues/1544)
- [ADR 0020: Remove orphan claim files with a writer liveness check](0020-remove-orphan-claim-files-with-a-writer-liveness-check.md)
- [ADR 0028: End the Windows process tree of a child when the runtime exits](0028-end-the-windows-process-tree-when-the-runtime-exits.md)
- [ADR 0033: Cancel a run on SIGINT and escalate on a second SIGINT](0033-cancel-a-run-on-sigint-and-escalate-on-a-second-sigint.md)
- [ADR 0272: Fall back to CIM CreationDate for the Windows start time](0272-fall-back-to-cim-creation-date-for-windows-start-time.md)
- Implementation: `killTree` in `src/lib/exec-tree.mjs`, the record in `src/lib/process-end-log.mjs`, `git` in `src/batch/git.mjs`, `checkoutStopReason` in `src/batch/audit-store.mjs`, and the capture in `src/batch/audit.mjs`.
- [ADR Index](README.md)
